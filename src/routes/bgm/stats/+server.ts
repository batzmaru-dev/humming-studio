import { TRACK_ID_PATTERN, bgmConfigured, getBgmCatalog } from '$lib/server/bgmCatalog';
import { BgmRateLimitUnavailable, limitBgmAction } from '$lib/server/bgmRateLimit';
import { BgmPlayStatsUnavailable, recordBgmPlayStats } from '$lib/server/bgmPlayStats';
import { refreshBgmStarCountsIfStale } from '$lib/server/bgmStars';
import { STATS_MAX_ITEMS, STATS_MAX_PLAYS_PER_BEACON, STATS_VERSION, parseItem, type StatsItem } from '$lib/bgmStats';

export const prerender = false;

/**
 * BGM広場の再生の計測を受け取る(サインイン不要)。ブラウザがためた分を、ページを離れる時などに sendBeacon でまとめて送る。
 *
 *   POST /bgm/stats  Content-Type: text/plain または application/json
 *   { "v": 1, "items": [{ "track": "<id>", "cue": "mix", "plays": 2, "completes": 1, "drops": [1, 0, 0, 0] }] }
 *   → 204(受け取った。カタログに無い曲・形の違う行は黙って捨てる)
 *   → 400(形が違う) / 403(他のサイトから) / 429(回数の上限) / 503(DB が使えない・準備中)
 *   sendBeacon は応答を読まないので、本文は返さない
 *
 * - text/plain も受けるのは、sendBeacon が CORS の許す型(text/plain)でないと送れないブラウザがあるため
 * - 同じサイトのページからの要求だけを受ける(Origin と Sec-Fetch-Site。スターの口 /bgm/star と同じ確かめ方)
 * - 曲 ID はカタログ(サーバーで 5 分持っている一覧。DB は引かない)にある物だけ。場面は intro|bed|sting|outro|mix だけ
 * - 受け付ける回数は IP ごとに数える(bgmRateLimit.ts の BGM_STATS_LIMITS)。IP は数えるためだけに使い、保存しない
 *   (回数制限の表に入るのは秘密つきのハッシュだけ)
 * - 記録は 1 回の INSERT ... ON CONFLICT DO UPDATE(bgmPlayStats.ts)。受け取る物が無ければ DB を起こさない
 */
export async function POST({ request, url, getClientAddress }: { request: Request; url: URL; getClientAddress: () => string }) {
	const site = request.headers.get('sec-fetch-site');
	if ((site && site !== 'same-origin') || request.headers.get('origin') !== url.origin) return empty(403);
	const mediaType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
	if (mediaType !== 'text/plain' && mediaType !== 'application/json') return empty(400);
	const items = await readItems(request);
	if (!items) return empty(400);
	if (!bgmConfigured()) return empty(503);

	try {
		const { tracks } = await getBgmCatalog();
		const ids = new Set(tracks.map((t) => t.id));
		const known = items.filter((it) => ids.has(it.track));
		if (!known.length) return empty(204);
		const limit = await limitBgmAction({ ip: clientAddress(getClientAddress) }, 'stats');
		if (!limit.allowed) return empty(429, { 'retry-after': String(limit.retryAfterSec) });
		await recordBgmPlayStats(known);
		// DB が起きている間に、スターの数も古ければ読み直しておく(ページの次の表示で使う)
		await refreshBgmStarCountsIfStale();
		return empty(204);
	} catch (e) {
		if (e instanceof BgmPlayStatsUnavailable || e instanceof BgmRateLimitUnavailable) {
			console.error('bgm stats unavailable', e.message);
			return empty(503);
		}
		console.error('bgm stats failed', (e as Error)?.message ?? String(e));
		return empty(503);
	}
}

function empty(status: number, headers: Record<string, string> = {}) {
	return new Response(null, { status, headers: { 'cache-control': 'no-store', ...headers } });
}

/** 本文を読む(16KB まで)。形の違う行は捨てる。全体の形が違う・再生数の合計が上限を超える時は null */
async function readItems(request: Request): Promise<StatsItem[] | null> {
	const text = await request.text().catch(() => '');
	if (!text || text.length > 16_384) return null;
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return null;
	}
	const r = raw as { v?: unknown; items?: unknown } | null;
	if (!r || r.v !== STATS_VERSION || !Array.isArray(r.items) || r.items.length > STATS_MAX_ITEMS) return null;
	const items = r.items.map((x) => parseItem(x, TRACK_ID_PATTERN)).filter((x): x is StatsItem => x != null);
	if (items.reduce((n, it) => n + it.plays, 0) > STATS_MAX_PLAYS_PER_BEACON) return null;
	return items;
}

function clientAddress(get: () => string): string {
	try {
		const ip = get();
		return typeof ip === 'string' ? ip : '';
	} catch {
		return '';
	}
}
