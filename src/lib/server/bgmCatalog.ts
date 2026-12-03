import { createHmac } from 'node:crypto';
import { env } from '$env/dynamic/private';
import {
	BGM_CUES,
	BGM_FORMATS,
	type BgmCatalog,
	type BgmCue,
	type BgmFormat,
	type BgmTrack
} from '$lib/bgm';

// つなぐポータル(tsunagibito-secretary)の BGM カタログを中継する。
//
// 2026-12-02〜03 川上決定: BGM / SE の AI 生成をやめ、ポータルのカタログ(全員無料)に置き換える。
// ポータルの公開 API はサーバー同士でだけ呼ぶ(アプリやブラウザから直接は呼ばせない)。
//   GET /api/public/bgm/catalog
//   GET /api/public/bgm/file?track=<id>&cue=intro|bed|sting|outro|mix&fmt=mp3|wav
// 署名: X-BGM-Timestamp(UNIX 秒)と X-BGM-Signature = hex(HMAC-SHA256(秘密, "<秒>.<パス+クエリ>"))。
// ポータルは new URL(req.url) の pathname + search をそのまま署名の対象にする(前後 10 分まで)。
// こちらは「実際に送る URL オブジェクト」の pathname + search から署名を作る。別々に組み立てると、
// 符号化の違い(空白の + と %20、日本語の %XX など)で一致しなくなるため。
//
// 環境変数:
//   BGM_PUBLIC_API_SECRET … 必須。無ければ「準備中」(BgmError 'unconfigured')。黙って空の一覧は返さない
//   BGM_PORTAL_BASE_URL   … 省略時 https://tsunagibito-secretary.vercel.app

export { BGM_CUES, BGM_FORMATS };
export type { BgmCatalog, BgmCue, BgmCueInfo, BgmFormat, BgmLicense, BgmTrack } from '$lib/bgm';

export const DEFAULT_PORTAL_BASE_URL = 'https://tsunagibito-secretary.vercel.app';

/** 曲の ID の形。ポータルの ID は trk_ + 英小文字・数字・_ だが、少し広めに受ける(記号や空白は入れない) */
export const TRACK_ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;

export function isBgmCue(v: unknown): v is BgmCue {
	return typeof v === 'string' && (BGM_CUES as readonly string[]).includes(v);
}
export function isBgmFormat(v: unknown): v is BgmFormat {
	return typeof v === 'string' && (BGM_FORMATS as readonly string[]).includes(v);
}

/** 一覧をサーバーで持つ時間。ポータルの承認から反映までの遅れの上限になる */
export const CATALOG_TTL_MS = 5 * 60 * 1000;
/** ポータルに届かない時に、古い一覧で代わりに答えてよい時間(一覧は URL を含まないので古くても害は小さい) */
export const CATALOG_STALE_MS = 60 * 60 * 1000;
/** ポータルへの呼び出しの待ち時間の上限 */
const CATALOG_TIMEOUT_MS = 10_000;
const FILE_TIMEOUT_MS = 10_000;

export interface BgmFileLink {
	url: string;
	expiresIn: number;
}

/**
 * 失敗の種類。呼び出し側(ルート)はこれで応答を決める。
 * - unconfigured: 秘密が未設定(準備中)
 * - bad_request: ポータルが 400(cue / fmt の不正)
 * - not_found: ポータルが 404(曲が無い・非公開・そのファイルが無い)
 * - upstream: ポータルが 401 / 5xx / 想定外の応答 / 通信の失敗
 * - timeout: ポータルが時間内に答えなかった
 */
export type BgmErrorKind = 'unconfigured' | 'bad_request' | 'not_found' | 'upstream' | 'timeout';

export class BgmError extends Error {
	constructor(
		public kind: BgmErrorKind,
		message: string,
		/** ポータルが返した HTTP の状態(通信の失敗・時間切れは undefined) */
		public portalStatus?: number
	) {
		super(message);
		this.name = 'BgmError';
	}
}

function config(): { secret: string; base: string } {
	const secret = env.BGM_PUBLIC_API_SECRET ?? '';
	if (!secret) throw new BgmError('unconfigured', 'BGM_PUBLIC_API_SECRET is not set');
	const base = (env.BGM_PORTAL_BASE_URL || DEFAULT_PORTAL_BASE_URL).replace(/\/+$/, '');
	return { secret, base };
}

/** 秘密が入っているか(公開ページの「準備中」の判定に使う。値は返さない) */
export function bgmConfigured(): boolean {
	return Boolean(env.BGM_PUBLIC_API_SECRET);
}

/** 署名の値。ポータルの lib/bgm/signature.ts の sign と同じ計算 */
export function signBgm(secret: string, timestamp: string, pathAndQuery: string): string {
	return createHmac('sha256', secret).update(`${timestamp}.${pathAndQuery}`).digest('hex');
}

/** 送る URL から署名のヘッダーを作る。対象は url.pathname + url.search(送る URL と同じ物) */
export function signedHeaders(secret: string, url: URL, nowSec = Math.floor(Date.now() / 1000)) {
	const timestamp = String(nowSec);
	return {
		'X-BGM-Timestamp': timestamp,
		'X-BGM-Signature': signBgm(secret, timestamp, url.pathname + url.search),
		Accept: 'application/json'
	};
}

/** ポータルの file の URL(クエリは URLSearchParams で符号化する) */
export function portalFileUrl(base: string, track: string, cue: BgmCue, fmt: BgmFormat): URL {
	const url = new URL('/api/public/bgm/file', base);
	url.search = new URLSearchParams({ track, cue, fmt }).toString();
	return url;
}

async function callPortal(url: URL, secret: string, timeoutMs: number): Promise<unknown> {
	let res: Response;
	try {
		res = await fetch(url, {
			method: 'GET',
			headers: signedHeaders(secret, url),
			signal: AbortSignal.timeout(timeoutMs),
			// 期限つき URL や一覧を、途中のキャッシュに持たせない
			cache: 'no-store'
		});
	} catch (e) {
		const name = (e as { name?: string })?.name;
		if (name === 'TimeoutError' || name === 'AbortError') {
			throw new BgmError('timeout', `portal timed out after ${timeoutMs}ms`);
		}
		throw new BgmError('upstream', `portal request failed: ${(e as Error)?.message ?? String(e)}`);
	}
	const text = await res.text().catch(() => '');
	if (!res.ok) {
		// 本文はログ用に短く切る(ポータルの本文は { ok:false, error } で、秘密は入らない)
		const detail = text.slice(0, 200);
		if (res.status === 400) throw new BgmError('bad_request', `portal 400: ${detail}`, 400);
		if (res.status === 404) throw new BgmError('not_found', `portal 404: ${detail}`, 404);
		throw new BgmError('upstream', `portal ${res.status}: ${detail}`, res.status);
	}
	try {
		return JSON.parse(text);
	} catch {
		throw new BgmError('upstream', 'portal returned non-JSON', res.status);
	}
}

// --- 一覧 ---

function str(v: unknown): string | null {
	return typeof v === 'string' ? v : null;
}
function num(v: unknown): number | null {
	return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** ポータルの一覧(snake_case)を Humming Studio の形(camelCase)に直す。形の崩れた曲は落とす */
export function normalizeCatalog(raw: unknown): BgmCatalog {
	const obj = raw as Record<string, unknown> | null;
	if (!obj || obj.ok !== true || !Array.isArray(obj.tracks)) {
		throw new BgmError('upstream', 'portal catalog has unexpected shape');
	}
	const lic = (obj.license ?? {}) as Record<string, unknown>;
	const common = Array.isArray(lic.common) ? lic.common.filter((s): s is string => typeof s === 'string') : [];
	const engine = str(lic.engine);
	const ai = str(lic.ai);
	// 利用条件が欠けた一覧は配らない(条件を出さずに配ることになるため)
	if (common.length === 0 || !engine || !ai) {
		throw new BgmError('upstream', 'portal catalog has no license text');
	}
	const tracks: BgmTrack[] = [];
	// 同じ id の曲は最初の 1 曲だけにする(/bgm の一覧は id を鍵に並べるので、重複すると描画が落ちる)
	const seen = new Set<string>();
	for (const t of obj.tracks as unknown[]) {
		const r = t as Record<string, unknown> | null;
		const id = str(r?.id);
		const title = str(r?.title);
		if (!r || !id || !TRACK_ID_PATTERN.test(id) || !title || seen.has(id)) continue;
		seen.add(id);
		const tags = Array.isArray(r.tags)
			? (r.tags as unknown[])
					.map((g) => g as Record<string, unknown> | null)
					.filter((g): g is Record<string, unknown> => !!g && typeof g.key === 'string' && typeof g.value === 'string')
					.map((g) => ({ key: g.key as string, value: g.value as string }))
			: [];
		const cues: BgmTrack['cues'] = {};
		const rawCues = (r.cues ?? {}) as Record<string, unknown>;
		for (const cue of BGM_CUES) {
			const c = rawCues[cue] as Record<string, unknown> | undefined;
			if (!c || typeof c !== 'object') continue;
			cues[cue] = { sec: num(c.sec), loopSec: num(c.loop_sec) };
		}
		tracks.push({
			id,
			title,
			tags,
			tempo: num(r.tempo),
			key: str(r.key),
			mode: str(r.mode),
			aiGenerated: r.ai_generated === true,
			cues
		});
	}
	return { license: { common, engine, ai }, tracks };
}

let cached: { at: number; value: BgmCatalog } | null = null;
let inflight: Promise<BgmCatalog> | null = null;

/**
 * カタログの一覧。5 分はサーバー(この関数のインスタンス)で持つ。
 * 取り直しに失敗した時は、1 時間以内の古い一覧があればそれで答える(未設定の時は除く)。
 */
export async function getBgmCatalog(now = Date.now()): Promise<BgmCatalog> {
	const { secret, base } = config();
	if (cached && now - cached.at < CATALOG_TTL_MS) return cached.value;
	if (!inflight) {
		inflight = (async () => {
			const url = new URL('/api/public/bgm/catalog', base);
			const value = normalizeCatalog(await callPortal(url, secret, CATALOG_TIMEOUT_MS));
			cached = { at: now, value };
			return value;
		})().finally(() => {
			inflight = null;
		});
	}
	try {
		return await inflight;
	} catch (e) {
		if (cached && now - cached.at < CATALOG_STALE_MS) {
			console.warn('bgm catalog: portal failed, serving stale list', (e as Error).message);
			return cached.value;
		}
		throw e;
	}
}

/** テスト用: 持っている一覧を捨てる */
export function resetBgmCatalogCache(): void {
	cached = null;
	inflight = null;
}

// --- ファイル ---

/**
 * 期限つき URL(15 分)を毎回ポータルに発行させる。持たない・使い回さない。
 * 返ってきた URL は https の S3 のものだけを通す(開発用の http のポータルにつないだ時だけ、そのポータル自身も通す)。
 * 注意: 期限内の URL は誰でも何度でも取れる(回数制限は発行回数しか数えていない。bgmRateLimit.ts の BGM_DOWNLOAD_LIMITS)。
 */
export async function getBgmFileLink(track: string, cue: BgmCue, fmt: BgmFormat): Promise<BgmFileLink> {
	const { secret, base } = config();
	const raw = (await callPortal(portalFileUrl(base, track, cue, fmt), secret, FILE_TIMEOUT_MS)) as Record<
		string,
		unknown
	> | null;
	const link = str(raw?.url);
	if (!raw || raw.ok !== true || !link) throw new BgmError('upstream', 'portal file has unexpected shape');
	let parsed: URL;
	try {
		parsed = new URL(link);
	} catch {
		throw new BgmError('upstream', 'portal file url is not a URL');
	}
	if (!isAllowedFileUrl(parsed, new URL(base))) {
		throw new BgmError('upstream', `portal file url points to an unexpected place (${parsed.protocol}//${parsed.host})`);
	}
	const expiresIn = num(raw.expires_in) ?? 900;
	// 確かめた後の URL(parsed.href)を返す。生の文字列は改行などを含みうるので、ヘッダーに入れない
	return { url: parsed.href, expiresIn };
}

/** S3 の期限つき URL のホスト(仮想ホスト形式 bucket.s3.<region>.amazonaws.com とパス形式 s3.<region>.amazonaws.com) */
const S3_HOST_PATTERN = /^(?:[a-z0-9][a-z0-9.-]*\.)?s3(?:[.-](?:[a-z0-9-]+))*\.amazonaws\.com$/;

/**
 * 302 で飛ばしてよい行き先か。ポータルを全面的には信用しない(不具合や設定の誤りがオープンリダイレクトにならないように)。
 * - 本番: https の S3 のホストだけ
 * - 開発: ポータルを http で指している時(dev-bgm-mock-portal.mjs)だけ、そのポータルと同じホストも通す
 * - 利用者名・パスワードの入った URL は通さない
 */
export function isAllowedFileUrl(target: URL, portalBase: URL): boolean {
	if (target.username || target.password) return false;
	if (target.protocol === 'https:' && S3_HOST_PATTERN.test(target.hostname)) return true;
	const devPortal = portalBase.protocol === 'http:';
	return devPortal && (target.protocol === 'http:' || target.protocol === 'https:') && target.host === portalBase.host;
}
