import { json, type Cookies } from '@sveltejs/kit';
import { randomBytes } from 'node:crypto';
import { TRACK_ID_PATTERN, bgmConfigured, getBgmCatalog } from '$lib/server/bgmCatalog';
import { limitBgmAction } from '$lib/server/bgmRateLimit';
import { BgmStarsUnavailable, STAR_DEVICE_COOKIE, setBgmStar } from '$lib/server/bgmStars';
import {
	BGM_MESSAGES,
	STAR_MESSAGES,
	UNCONFIGURED,
	bgmErrorJson,
	failureFromError,
	starRateLimited
} from '$lib/server/bgmHttp';

export const prerender = false;

/**
 * BGM広場のスター(サインイン不要)。
 *
 *   POST /bgm/star  Content-Type: application/json  { "track": "<id>", "on": true | false }
 *   → 200 { track, starred, changed, count, at, reason? }
 *     starred = このブラウザの分が付いているか / changed = 数が変わったか / count = その曲の今の数 /
 *     at = サーバーの時刻(画面が手元に覚えた数と、ページの数のどちらが新しいかを比べるのに使う) /
 *     reason = 付けようとして付かなかった理由('line' 同じ回線から既に付いている・'net' 同じ /48 からの上限)
 *   → 400 bad_request(形が違う) / 403 forbidden(他のサイトから) / 404 not_found(カタログに無い曲)
 *   → 429 rate_limited(Retry-After 付き) / 503 bgm_unavailable(DB が使えない・準備中)
 *
 * - 同じサイトのページからの要求だけを受ける。ブラウザは POST に必ず Origin を付けるので、
 *   Origin がこのサイトと同じで、Sec-Fetch-Site があれば same-origin であることを求める
 *   (他のサイトに置いたスクリプトから、見ている人の IP でスターを付けさせない)
 * - 曲 ID はカタログ(サーバーで 5 分持っている一覧。DB は引かない)にある物だけ
 * - 操作の回数は IP ごとに数える(bgmRateLimit.ts の BGM_STAR_LIMITS)。数えるのは、カタログにある曲への操作だけ
 * - 1 人 1 曲 1 つは bgm_stars の主キー(曲 ID + 回線のハッシュ)で守る。外す時は、付けた時と同じブラウザ
 *   (Cookie の乱数 STAR_DEVICE_COOKIE)の分だけを消す(同じ回線の他人のスターは消さない。bgmStars.ts)
 * - Origin・Sec-Fetch-Site の確かめは、ブラウザに他のサイトから押させない(CSRF)ためのもの。
 *   ブラウザ以外(curl 等)は Origin を自由に書けるので通る。その相手は回数制限(IP ごと・IPv6 は /48 ごとも)で抑える前提
 */
export async function POST({
	request,
	url,
	cookies,
	getClientAddress
}: {
	request: Request;
	url: URL;
	cookies: Pick<Cookies, 'get' | 'set'>;
	getClientAddress: () => string;
}) {
	const site = request.headers.get('sec-fetch-site');
	if ((site && site !== 'same-origin') || request.headers.get('origin') !== url.origin) {
		return reply(403, { code: 'forbidden', message: STAR_MESSAGES.forbidden });
	}
	// media type は完全一致(「text/plain; x=application/json」のような物を通さない)
	const mediaType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
	if (mediaType !== 'application/json') {
		return reply(400, { code: 'bad_request', message: BGM_MESSAGES.badRequest });
	}
	const body = await readBody(request);
	if (!body) return reply(400, { code: 'bad_request', message: BGM_MESSAGES.badRequest });
	if (!bgmConfigured()) return bgmErrorJson(UNCONFIGURED);

	try {
		const { tracks } = await getBgmCatalog();
		if (!tracks.some((t) => t.id === body.track)) {
			return reply(404, { code: 'not_found', message: STAR_MESSAGES.notFound });
		}
		const ip = clientAddress(getClientAddress);
		const limit = await limitBgmAction({ ip }, 'star');
		if (!limit.allowed) return bgmErrorJson(starRateLimited(limit));
		const r = await setBgmStar(ip, deviceId(cookies, url), body.track, body.on, { catalogIds: tracks.map((t) => t.id) });
		return reply(200, {
			track: body.track,
			starred: r.starred,
			changed: r.changed,
			count: r.count,
			at: Date.now(),
			...(r.reason ? { reason: r.reason } : {})
		});
	} catch (e) {
		if (e instanceof BgmStarsUnavailable) {
			console.error('bgm stars unavailable', e.message);
			return reply(503, { code: 'bgm_unavailable', message: STAR_MESSAGES.unavailable });
		}
		const f = failureFromError(e);
		if (!f) throw e;
		// 回数制限の DB が使えない時も、スターの案内にそろえる
		return f.code === 'bgm_unavailable'
			? reply(503, { code: 'bgm_unavailable', message: f.message === BGM_MESSAGES.unconfigured ? f.message : STAR_MESSAGES.unavailable })
			: bgmErrorJson(f);
	}
}

function reply(status: number, body: Record<string, unknown>) {
	return json(body, { status, headers: { 'cache-control': 'no-store' } });
}

/** { track, on } だけを受ける。本文は小さい物だけ読む */
async function readBody(request: Request): Promise<{ track: string; on: boolean } | null> {
	const text = await request.text().catch(() => '');
	if (!text || text.length > 1024) return null;
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return null;
	}
	const r = raw as Record<string, unknown> | null;
	if (!r || typeof r.track !== 'string' || !TRACK_ID_PATTERN.test(r.track) || typeof r.on !== 'boolean') return null;
	return { track: r.track, on: r.on };
}

function clientAddress(get: () => string): string {
	try {
		const ip = get();
		return typeof ip === 'string' ? ip : '';
	} catch {
		return '';
	}
}

/** このブラウザの印。無ければ作って Cookie に入れる(HttpOnly・/bgm だけ・1 年)。中身は乱数で、保存するのはハッシュだけ */
function deviceId(cookies: Pick<Cookies, 'get' | 'set'>, url: URL): string {
	const cur = cookies.get(STAR_DEVICE_COOKIE);
	if (cur && /^[0-9a-f]{32}$/.test(cur)) return cur;
	const id = randomBytes(16).toString('hex');
	cookies.set(STAR_DEVICE_COOKIE, id, {
		path: '/bgm',
		httpOnly: true,
		sameSite: 'lax',
		secure: url.protocol === 'https:',
		maxAge: 60 * 60 * 24 * 365
	});
	return id;
}
