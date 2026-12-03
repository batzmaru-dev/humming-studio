import { createHmac } from 'node:crypto';
import { Pool } from '@neondatabase/serverless';
import { env } from '$env/dynamic/private';
import type { Queryable } from './unlockCodes';
import { ipv6Prefix48, normalizeIpForStar } from './bgmRateLimit';

// BGM広場のスター(誰でも・サインイン不要)。
//
// - 1 人が 1 曲に付けられるのは 1 つ。「1 人」は回線(IPv4 はそのまま、IPv6 は /56)で見分ける(voter_hash)。
//   加えて、付けたブラウザの印(Cookie の乱数。device_hash)を一緒に持つ。
//   - 付ける: 同じ回線か、同じブラウザで既に付いていれば増やさない(回線を替えても同じブラウザなら 1 つ)
//   - 外す: 付けた時と同じブラウザの分だけを消す。同じ回線(家族・職場・携帯の CGNAT)の他人のスターは消さない
//   - IPv6 は、1 曲につき 1 つの /48 から付けられる数にも上限を置く(STAR_PER_NET48_PER_TRACK)
//   保存するのは HMAC-SHA256(BGM_PUBLIC_API_SECRET, 用途の印 + 値)の先頭 32 桁だけで、生の IP・Cookie は持たない
//   (回数制限 bgmRateLimit.ts と同じ作り。用途の印を変えてあるので、回数制限の鍵とは突き合わせられない)
// - 記録は Neon の bgm_stars。表は初めて書く時に作る(bgm_download_counts と同じやり方)
// - 曲ごとの数は、このインスタンスで STAR_COUNTS_TTL_MS(30 分)持つ。公開ページの表示ごとに DB を引かない。
//   見るだけの訪問で DB を起こす(Neon の停止を妨げる)回数を、インスタンスごとに 30 分に 1 回までにするため。
//   DB が別の用事(スター・試聴の回数制限)で起きている時は、5 分より古ければ相乗りで読み直す
//   (refreshBgmStarCountsIfStale)。自分の操作の結果は、書いた時に持っている数へ足し引きする
// - DB が無い・使えない時: 本番ではスターを受け付けない(503。制限なし・重複ありで動かさない)。
//   数の読み出しが遅い・失敗した時は、ページはスターの数を出さずに表示する(一覧は止めない。STAR_COUNTS_READ_TIMEOUT_MS で打ち切る)。
//   例外は開発時(vite dev)に DATABASE_URL が無い時だけで、その時はメモリで数える
// - BGM_PUBLIC_API_SECRET を差し替えると voter_hash / device_hash が全部変わる(今までの人は外せず、付け直すと 2 つになる)。
//   差し替える時は bgm_stars を作り直すか、数を引き継ぐ手順を一緒に行う

/** 曲ごとの数を持つ時間(見るだけの訪問で DB を読みに行く間隔)。ページに出る数は、これと CDN の持ち時間を足した分まで古くなりうる */
export const STAR_COUNTS_TTL_MS = 30 * 60 * 1000;
/** DB が別の用事で起きている時に、相乗りで読み直す古さ */
export const STAR_COUNTS_PIGGYBACK_MS = 5 * 60 * 1000;
/** DB に届かない時に、古い数で代わりに答えてよい時間 */
export const STAR_COUNTS_STALE_MS = 2 * 60 * 60 * 1000;
/** ページの読み込みで数を待つ上限。過ぎたら数を出さずに表示する(読み出しは裏で続け、次の表示で使う) */
export const STAR_COUNTS_READ_TIMEOUT_MS = 1500;
/** 読み出しが失敗した後、DB を試さない時間(失敗し続ける DB を表示のたびに叩かない) */
export const STAR_COUNTS_FAIL_BACKOFF_MS = 60 * 1000;
/** 1 曲につき、1 つの IPv6 /48 から付けられるスターの数 */
export const STAR_PER_NET48_PER_TRACK = 8;
/** カタログから外れた曲の行を消す確率(1 回の書き込みあたり) */
export const STAR_CLEANUP_PROBABILITY = 0.02;
/**
 * 掃除で一度に消してよい曲の数。スターの付いた曲がこれより多く「カタログに無い」時は、配布の終了ではなく
 * 一覧の取り違え(ポータルの応答が途中で切れた・一時的に少ない)とみなして何も消さない(消したスターは戻せないため)
 */
export const STAR_CLEANUP_MAX_TRACKS = 10;
/** ブラウザの印の Cookie */
export const STAR_DEVICE_COOKIE = 'bgm_star_device';

export const BGM_STARS_SCHEMA: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS bgm_stars (
	track_id    text NOT NULL,
	voter_hash  text NOT NULL,
	device_hash text NOT NULL,
	net_hash    text,
	created_at  timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (track_id, voter_hash)
)`,
	'CREATE INDEX IF NOT EXISTS bgm_stars_device ON bgm_stars (track_id, device_hash)'
];

export async function ensureBgmStarsSchema(db: Queryable): Promise<void> {
	for (const sql of BGM_STARS_SCHEMA) await db.query(sql);
}

/** スターを数えられない(本番で DB が無い・秘密が無い・DB の失敗) */
export class BgmStarsUnavailable extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'BgmStarsUnavailable';
	}
}

const hmac = (secret: string, label: string) => createHmac('sha256', secret).update(label).digest('hex').slice(0, 32);

/** スターを付けた人(回線)の鍵。秘密つきの HMAC なので、表から IP を戻せない */
export function starVoterHash(secret: string, ip: string): string {
	return hmac(secret, `bgm-star\0ip\0${normalizeIpForStar(ip)}`);
}
/** 付けたブラウザの鍵(Cookie の乱数から) */
export function starDeviceHash(secret: string, deviceId: string): string {
	return hmac(secret, `bgm-star\0device\0${deviceId}`);
}
/** IPv6 の /48 の鍵(IPv4 は null) */
export function starNetHash(secret: string, ip: string): string | null {
	const p = ipv6Prefix48(ip);
	return p ? hmac(secret, `bgm-star\0net48\0${p}`) : null;
}

export type StarCounts = Record<string, number>;

export interface StarVoter {
	voter: string;
	device: string;
	net: string | null;
}

/**
 * 付け外しの結果。
 * - changed: 数が変わったか
 * - starred: このブラウザの分が付いているか(画面の ★ はこれに合わせる)
 * - reason: 付けようとして付かなかった理由。'line' = 同じ回線から既に付いている、'net' = 同じ /48 からの上限
 */
export interface StarWriteResult {
	changed: boolean;
	starred: boolean;
	count: number;
	reason?: 'line' | 'net';
}

/** 付ける(on=true)・外す(on=false)。返すのはその曲の今の数と、このブラウザの分が付いているか */
export async function writeBgmStar(db: Queryable, trackId: string, v: StarVoter, on: boolean): Promise<StarWriteResult> {
	const { rows } = on
		? await db.query(
				`INSERT INTO bgm_stars (track_id, voter_hash, device_hash, net_hash)
				 SELECT $1, $2, $3, $4::text
				 WHERE NOT EXISTS (SELECT 1 FROM bgm_stars WHERE track_id = $1 AND device_hash = $3)
				   AND ($4::text IS NULL OR (SELECT count(*) FROM bgm_stars WHERE track_id = $1 AND net_hash = $4::text) < $5)
				 ON CONFLICT (track_id, voter_hash) DO NOTHING RETURNING 1 AS x`,
				[trackId, v.voter, v.device, v.net, STAR_PER_NET48_PER_TRACK]
			)
		: await db.query('DELETE FROM bgm_stars WHERE track_id = $1 AND device_hash = $2 RETURNING 1 AS x', [trackId, v.device]);
	const s = await db.query(
		`SELECT count(*)::int AS n,
		        coalesce(bool_or(device_hash = $2), false) AS mine,
		        coalesce(bool_or(voter_hash = $3), false) AS line
		 FROM bgm_stars WHERE track_id = $1`,
		[trackId, v.device, v.voter]
	);
	const r = s.rows[0] ?? {};
	const changed = rows.length > 0;
	const starred = Boolean(r.mine);
	const out: StarWriteResult = { changed, starred, count: Number(r.n ?? 0) };
	if (on && !starred) out.reason = r.line ? 'line' : 'net';
	return out;
}

/** 全曲の数(0 の曲は含めない)。表がまだ無ければ空(読むだけの時に表を作らない) */
export async function readBgmStarCounts(db: Queryable): Promise<StarCounts> {
	try {
		const { rows } = await db.query('SELECT track_id, count(*)::int AS n FROM bgm_stars GROUP BY track_id');
		const out: StarCounts = {};
		for (const r of rows) out[String(r.track_id)] = Number(r.n);
		return out;
	} catch (e) {
		const err = e as { code?: string; message?: string };
		if (err?.code === '42P01' || /bgm_stars.*does not exist/.test(err?.message ?? '')) return {};
		throw e;
	}
}

/**
 * カタログに無い曲の行を消す(配布を終えた曲)。カタログが空の時と、消える曲が STAR_CLEANUP_MAX_TRACKS より
 * 多い時は何もしない(一覧の取り違えで、付いているスターをまとめて消さない)
 */
export async function deleteStarsNotIn(db: Queryable, trackIds: readonly string[]): Promise<void> {
	if (!trackIds.length) return;
	await db.query(
		`DELETE FROM bgm_stars
		 WHERE NOT (track_id = ANY($1::text[]))
		   AND (SELECT count(DISTINCT track_id) FROM bgm_stars WHERE NOT (track_id = ANY($1::text[]))) <= $2`,
		[trackIds, STAR_CLEANUP_MAX_TRACKS]
	);
}

// --- 開発時だけのメモリの記録 ---

type MemRow = { voter: string; device: string; net: string | null };
const memory = new Map<string, MemRow[]>();

function writeInMemory(trackId: string, v: StarVoter, on: boolean): StarWriteResult {
	const list = memory.get(trackId) ?? [];
	let changed = false;
	if (on) {
		const blocked =
			list.some((r) => r.device === v.device || r.voter === v.voter) ||
			(v.net != null && list.filter((r) => r.net === v.net).length >= STAR_PER_NET48_PER_TRACK);
		if (!blocked) {
			list.push({ ...v });
			changed = true;
		}
	} else {
		const i = list.findIndex((r) => r.device === v.device);
		if (i >= 0) {
			list.splice(i, 1);
			changed = true;
		}
	}
	memory.set(trackId, list);
	const starred = list.some((r) => r.device === v.device);
	const out: StarWriteResult = { changed, starred, count: list.length };
	if (on && !starred) out.reason = list.some((r) => r.voter === v.voter) ? 'line' : 'net';
	return out;
}
function countsInMemory(): StarCounts {
	const out: StarCounts = {};
	for (const [id, list] of memory) if (list.length) out[id] = list.length;
	return out;
}

/** 開発時(vite dev)に DATABASE_URL が無い時だけ true。本番のビルドでは import.meta.env.DEV が false */
function useMemory(): boolean {
	return !env.DATABASE_URL && Boolean(import.meta.env.DEV);
}

// --- DB の接続 ---

let _pool: Pool | null = null;
let _ready: Promise<void> | null = null;

function starsDb(): Queryable {
	// 接続を待ち続けない(既定の 0 は「無期限」)。ページの読み込みは別に STAR_COUNTS_READ_TIMEOUT_MS で打ち切る
	if (!_pool) _pool = new Pool({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 10_000 });
	return {
		query: async (text, params = []) => {
			const result = await _pool!.query(text, params);
			return { rows: result.rows as Record<string, unknown>[] };
		}
	};
}

async function starsDbReady(): Promise<Queryable> {
	const db = starsDb();
	if (!_ready) {
		_ready = ensureBgmStarsSchema(db).catch((e) => {
			_ready = null;
			throw e;
		});
	}
	await _ready;
	return db;
}

// --- 数の持ち方 ---

let cache: { at: number; value: StarCounts } | null = null;
let inflight: Promise<StarCounts> | null = null;
let failedAt: number | null = null;

/** DB から読み直す(同時に来た呼び出しは 1 本にまとめる)。成功したら持っている数を差し替える */
function readThrough(now: number): Promise<StarCounts> {
	if (!inflight) {
		inflight = readBgmStarCounts(starsDb())
			.then((value) => {
				cache = { at: now, value };
				failedAt = null;
				return value;
			})
			.catch((e) => {
				failedAt = Date.now();
				throw e;
			})
			.finally(() => {
				inflight = null;
			});
	}
	return inflight;
}

const fallback = (now: number) =>
	cache && now - cache.at < STAR_COUNTS_STALE_MS ? { counts: cache.value, at: cache.at } : null;

/**
 * 公開ページに配る、曲ごとの数。STAR_COUNTS_TTL_MS のあいだは DB を引かない。
 * 数えられない時(本番で DB が無い・読めない・STAR_COUNTS_READ_TIMEOUT_MS で間に合わない)は、
 * 古い数(STAR_COUNTS_STALE_MS まで)か null(ページはスターの数を出さない)。
 */
export async function getBgmStarCounts(
	now = Date.now(),
	timeoutMs = STAR_COUNTS_READ_TIMEOUT_MS
): Promise<{ counts: StarCounts; at: number } | null> {
	if (useMemory()) return { counts: countsInMemory(), at: now };
	if (!env.DATABASE_URL) return null;
	if (cache && now - cache.at < STAR_COUNTS_TTL_MS) return { counts: cache.value, at: cache.at };
	// 直前に失敗した時は、しばらく DB を試さない
	if (failedAt != null && Date.now() - failedAt < STAR_COUNTS_FAIL_BACKOFF_MS) return fallback(now);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const read = readThrough(now);
	read.catch(() => {}); // 打ち切った後に失敗しても、未処理の拒否にしない
	try {
		const counts = await Promise.race([
			read,
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), timeoutMs);
			})
		]);
		if (counts === null) {
			console.warn('bgm stars: count read timed out', timeoutMs);
			return fallback(now);
		}
		return { counts, at: cache?.at ?? now };
	} catch (e) {
		console.warn('bgm stars: count read failed', (e as Error)?.message ?? String(e));
		return fallback(now);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * DB が別の用事(試聴・ダウンロードの回数制限、スターの書き込み)で起きている時に呼ぶ。
 * 持っている数が STAR_COUNTS_PIGGYBACK_MS より古ければ読み直す(見るだけの訪問で DB を起こさずに、数を新しく保つ)。
 * 失敗しても呼び出し元には知らせない。
 */
export async function refreshBgmStarCountsIfStale(now = Date.now()): Promise<void> {
	if (useMemory() || !env.DATABASE_URL) return;
	if (cache && now - cache.at < STAR_COUNTS_PIGGYBACK_MS) return;
	try {
		await readThrough(now);
	} catch (e) {
		console.warn('bgm stars: piggyback refresh failed', (e as Error)?.message ?? String(e));
	}
}

/**
 * 付ける・外す。数えられない時は BgmStarsUnavailable を投げる。
 * 数が変わった時は、持っている数にも ±1 する(次の表示で自分の操作がすぐ見えるように。
 * 書いた後に数え直した数で上書きすると、同時に書いた人の古い数で上書きしてしまうことがあるため)。
 * catalogIds を渡すと、ときどき(STAR_CLEANUP_PROBABILITY)カタログに無い曲の行を消す。
 */
export async function setBgmStar(
	ip: string,
	deviceId: string,
	trackId: string,
	on: boolean,
	opts: { catalogIds?: readonly string[]; random?: () => number } = {}
): Promise<StarWriteResult> {
	const secret = env.BGM_PUBLIC_API_SECRET;
	if (!secret) throw new BgmStarsUnavailable('BGM_PUBLIC_API_SECRET is not set');
	if (typeof ip !== 'string' || ip.trim() === '') throw new BgmStarsUnavailable('client address is not available');
	if (typeof deviceId !== 'string' || deviceId === '') throw new BgmStarsUnavailable('device id is not available');
	const v: StarVoter = { voter: starVoterHash(secret, ip), device: starDeviceHash(secret, deviceId), net: starNetHash(secret, ip) };
	let result: StarWriteResult;
	if (useMemory()) {
		result = writeInMemory(trackId, v, on);
	} else if (!env.DATABASE_URL) {
		throw new BgmStarsUnavailable('DATABASE_URL is not set');
	} else {
		let db: Queryable;
		try {
			db = await starsDbReady();
			result = await writeBgmStar(db, trackId, v, on);
		} catch (e) {
			throw new BgmStarsUnavailable(`star store failed: ${(e as Error)?.message ?? String(e)}`);
		}
		if (opts.catalogIds && (opts.random ?? Math.random)() < STAR_CLEANUP_PROBABILITY) {
			await deleteStarsNotIn(db, opts.catalogIds).catch((e) =>
				console.warn('bgm stars cleanup failed', (e as Error)?.message ?? String(e))
			);
		}
	}
	if (cache && result.changed) {
		const value = { ...cache.value };
		const n = Math.max(0, (value[trackId] ?? 0) + (on ? 1 : -1));
		if (n > 0) value[trackId] = n;
		else delete value[trackId];
		cache = { at: cache.at, value };
	}
	// DB が起きている間に、古い数を読み直しておく(ページの次の表示で使う)
	await refreshBgmStarCountsIfStale();
	return result;
}

/** テスト用: 接続・表を作った記録・持っている数・メモリの記録を捨てる */
export function resetBgmStars(): void {
	_pool = null;
	_ready = null;
	cache = null;
	inflight = null;
	failedAt = null;
	memory.clear();
}
