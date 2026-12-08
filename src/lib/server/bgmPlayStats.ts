import { Pool } from '@neondatabase/serverless';
import { env } from '$env/dynamic/private';
import type { Queryable } from './unlockCodes';
import type { StatsItem } from '$lib/bgmStats';

// BGM広場の再生の計測(自前の集計)。送り方・数え方の決まりは $lib/bgmStats.ts、受け口は POST /bgm/stats。
//
// - 記録は Neon の bgm_play_stats。1 行 = 日付(日本時間)・曲 ID・場面。列は再生数・完全視聴・離脱位置 4 つ。
//   受け取った分を 1 回の INSERT ... ON CONFLICT DO UPDATE で足し込む。表は初めて書く時に作る(bgm_stars と同じ)
// - 日付はサーバーが受け取った日(ブラウザの時計は使わない)。日付をまたいで送られた分は、受け取った日に入る
// - 個人を特定する物(IP・利用者・端末の ID)は持たない
// - 「よく聴かれている順」の数(直近 PLAY_COUNTS_DAYS 日の再生数)は、スターの数と同じく、このインスタンスで
//   PLAY_COUNTS_TTL_MS(30 分)持つ。公開ページの表示ごとに DB を引かない(Neon を起こさない)。
//   DB が別の用事(計測の受け取り・スター・試聴の回数制限)で起きている時は、5 分より古ければ相乗りで読み直す
// - 開発時(vite dev)に DATABASE_URL が無い時だけ、メモリで数える

/** 「よく聴かれている順」に使う日数 */
export const PLAY_COUNTS_DAYS = 30;
export const PLAY_COUNTS_TTL_MS = 30 * 60 * 1000;
export const PLAY_COUNTS_PIGGYBACK_MS = 5 * 60 * 1000;
export const PLAY_COUNTS_STALE_MS = 2 * 60 * 60 * 1000;
export const PLAY_COUNTS_READ_TIMEOUT_MS = 1500;
export const PLAY_COUNTS_FAIL_BACKOFF_MS = 60 * 1000;

export const BGM_PLAY_STATS_SCHEMA: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS bgm_play_stats (
	day         date NOT NULL,
	track_id    text NOT NULL,
	cue         text NOT NULL,
	plays       integer NOT NULL DEFAULT 0,
	completes   integer NOT NULL DEFAULT 0,
	drop_0_25   integer NOT NULL DEFAULT 0,
	drop_25_50  integer NOT NULL DEFAULT 0,
	drop_50_75  integer NOT NULL DEFAULT 0,
	drop_75_100 integer NOT NULL DEFAULT 0,
	PRIMARY KEY (day, track_id, cue)
)`
];

export async function ensureBgmPlayStatsSchema(db: Queryable): Promise<void> {
	for (const sql of BGM_PLAY_STATS_SCHEMA) await db.query(sql);
}

/** 計測を記録できない(本番で DB が無い・DB の失敗) */
export class BgmPlayStatsUnavailable extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'BgmPlayStatsUnavailable';
	}
}

const DAY_MS = 24 * 60 * 60 * 1000;
const JST_MS = 9 * 60 * 60 * 1000;

/** 日本時間の日付(YYYY-MM-DD) */
export function jstDay(now: Date): string {
	return new Date(now.getTime() + JST_MS).toISOString().slice(0, 10);
}

/** 受け取った分を 1 回で足し込む。同じ曲・場面が 2 行あっても、先に 1 行へまとめてから入れる */
export async function addBgmPlayStats(db: Queryable, day: string, items: readonly StatsItem[]): Promise<void> {
	const merged = new Map<string, StatsItem>();
	for (const it of items) {
		const key = `${it.track}\0${it.cue}`;
		const cur = merged.get(key);
		if (!cur) merged.set(key, { ...it, drops: [...it.drops] });
		else {
			cur.plays += it.plays;
			cur.completes += it.completes;
			for (let i = 0; i < 4; i++) cur.drops[i] += it.drops[i];
		}
	}
	const rows = [...merged.values()];
	if (!rows.length) return;
	await db.query(
		`INSERT INTO bgm_play_stats (day, track_id, cue, plays, completes, drop_0_25, drop_25_50, drop_50_75, drop_75_100)
		 SELECT $1::date, t, c, p, k, d0, d1, d2, d3
		 FROM unnest($2::text[], $3::text[], $4::int[], $5::int[], $6::int[], $7::int[], $8::int[], $9::int[])
		   AS x(t, c, p, k, d0, d1, d2, d3)
		 ON CONFLICT (day, track_id, cue) DO UPDATE SET
		   plays       = bgm_play_stats.plays + EXCLUDED.plays,
		   completes   = bgm_play_stats.completes + EXCLUDED.completes,
		   drop_0_25   = bgm_play_stats.drop_0_25 + EXCLUDED.drop_0_25,
		   drop_25_50  = bgm_play_stats.drop_25_50 + EXCLUDED.drop_25_50,
		   drop_50_75  = bgm_play_stats.drop_50_75 + EXCLUDED.drop_50_75,
		   drop_75_100 = bgm_play_stats.drop_75_100 + EXCLUDED.drop_75_100`,
		[
			day,
			rows.map((r) => r.track),
			rows.map((r) => r.cue),
			rows.map((r) => r.plays),
			rows.map((r) => r.completes),
			rows.map((r) => r.drops[0]),
			rows.map((r) => r.drops[1]),
			rows.map((r) => r.drops[2]),
			rows.map((r) => r.drops[3])
		]
	);
}

/** 直近 days 日(今日を含む)の曲ごとの再生数。表がまだ無ければ空 */
export async function readBgmPlayCounts(db: Queryable, now: Date, days = PLAY_COUNTS_DAYS): Promise<Record<string, number>> {
	const from = jstDay(new Date(now.getTime() - (days - 1) * DAY_MS));
	try {
		const { rows } = await db.query(
			'SELECT track_id, sum(plays)::int AS n FROM bgm_play_stats WHERE day >= $1::date GROUP BY track_id',
			[from]
		);
		const out: Record<string, number> = {};
		for (const r of rows) if (Number(r.n) > 0) out[String(r.track_id)] = Number(r.n);
		return out;
	} catch (e) {
		if (isMissingTable(e)) return {};
		throw e;
	}
}

/** 管理画面の表の 1 行(曲、または曲・場面ごと) */
export interface PlayStatsRow {
	track: string;
	cue: string | null;
	plays: number;
	completes: number;
	drops: [number, number, number, number];
}

/** 期間(日本時間の日付。両端を含む)の合計。byCue なら曲・場面ごと、でなければ曲ごと */
export async function readBgmPlayStats(db: Queryable, from: string, to: string, byCue: boolean): Promise<PlayStatsRow[]> {
	const cueCol = byCue ? 'cue' : 'NULL::text';
	try {
		const { rows } = await db.query(
			`SELECT track_id, ${cueCol} AS cue, sum(plays)::int AS plays, sum(completes)::int AS completes,
			        sum(drop_0_25)::int AS d0, sum(drop_25_50)::int AS d1, sum(drop_50_75)::int AS d2, sum(drop_75_100)::int AS d3
			 FROM bgm_play_stats WHERE day BETWEEN $1::date AND $2::date
			 GROUP BY track_id${byCue ? ', cue' : ''}
			 ORDER BY plays DESC, track_id${byCue ? ', cue' : ''}`,
			[from, to]
		);
		return rows.map((r) => ({
			track: String(r.track_id),
			cue: r.cue == null ? null : String(r.cue),
			plays: Number(r.plays),
			completes: Number(r.completes),
			drops: [Number(r.d0), Number(r.d1), Number(r.d2), Number(r.d3)]
		}));
	} catch (e) {
		if (isMissingTable(e)) return [];
		throw e;
	}
}

function isMissingTable(e: unknown): boolean {
	const err = e as { code?: string; message?: string };
	return err?.code === '42P01' || /bgm_play_stats.*does not exist/.test(err?.message ?? '');
}

// --- 開発時だけのメモリの記録 ---

const memory = new Map<string, { day: string } & StatsItem>();

function addInMemory(day: string, items: readonly StatsItem[]) {
	for (const it of items) {
		const key = `${day}\0${it.track}\0${it.cue}`;
		const cur = memory.get(key);
		if (!cur) memory.set(key, { day, ...it, drops: [...it.drops] });
		else {
			cur.plays += it.plays;
			cur.completes += it.completes;
			for (let i = 0; i < 4; i++) cur.drops[i] += it.drops[i];
		}
	}
}

function readInMemory(from: string, to: string, byCue: boolean): PlayStatsRow[] {
	const out = new Map<string, PlayStatsRow>();
	for (const r of memory.values()) {
		if (r.day < from || r.day > to) continue;
		const key = byCue ? `${r.track}\0${r.cue}` : r.track;
		const cur = out.get(key) ?? { track: r.track, cue: byCue ? r.cue : null, plays: 0, completes: 0, drops: [0, 0, 0, 0] };
		cur.plays += r.plays;
		cur.completes += r.completes;
		for (let i = 0; i < 4; i++) cur.drops[i] += r.drops[i];
		out.set(key, cur);
	}
	return [...out.values()].sort((a, b) => b.plays - a.plays || a.track.localeCompare(b.track));
}

function useMemory(): boolean {
	return !env.DATABASE_URL && Boolean(import.meta.env.DEV);
}

// --- DB の接続 ---

let _pool: Pool | null = null;
let _ready: Promise<void> | null = null;

function statsDb(): Queryable {
	if (!_pool) _pool = new Pool({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 10_000 });
	return {
		query: async (text, params = []) => {
			const result = await _pool!.query(text, params);
			return { rows: result.rows as Record<string, unknown>[] };
		}
	};
}

async function statsDbReady(): Promise<Queryable> {
	const db = statsDb();
	if (!_ready) {
		_ready = ensureBgmPlayStatsSchema(db).catch((e) => {
			_ready = null;
			throw e;
		});
	}
	await _ready;
	return db;
}

/** 受け取った分を記録する(受け口から呼ぶ)。記録できない時は BgmPlayStatsUnavailable を投げる */
export async function recordBgmPlayStats(items: readonly StatsItem[], now = new Date()): Promise<void> {
	const day = jstDay(now);
	if (useMemory()) {
		addInMemory(day, items);
	} else if (!env.DATABASE_URL) {
		throw new BgmPlayStatsUnavailable('DATABASE_URL is not set');
	} else {
		try {
			await addBgmPlayStats(await statsDbReady(), day, items);
		} catch (e) {
			throw new BgmPlayStatsUnavailable(`play stats store failed: ${(e as Error)?.message ?? String(e)}`);
		}
	}
	// 自分の分を、持っている数(よく聴かれている順)にも足す
	if (cache) {
		const value = { ...cache.value };
		for (const it of items) value[it.track] = (value[it.track] ?? 0) + it.plays;
		cache = { at: cache.at, value };
	}
	await refreshBgmPlayCountsIfStale(now.getTime());
}

/** 管理画面の表。読めない時は BgmPlayStatsUnavailable を投げる */
export async function getBgmPlayStats(from: string, to: string, byCue: boolean): Promise<PlayStatsRow[]> {
	if (useMemory()) return readInMemory(from, to, byCue);
	if (!env.DATABASE_URL) throw new BgmPlayStatsUnavailable('DATABASE_URL is not set');
	try {
		return await readBgmPlayStats(statsDb(), from, to, byCue);
	} catch (e) {
		throw new BgmPlayStatsUnavailable(`play stats read failed: ${(e as Error)?.message ?? String(e)}`);
	}
}

// --- 「よく聴かれている順」の数の持ち方(bgmStars.ts のスターの数と同じ作り) ---

type Counts = Record<string, number>;
let cache: { at: number; value: Counts } | null = null;
let inflight: Promise<Counts> | null = null;
let failedAt: number | null = null;

function memoryCounts(now: number): Counts {
	const from = jstDay(new Date(now - (PLAY_COUNTS_DAYS - 1) * DAY_MS));
	const out: Counts = {};
	for (const r of readInMemory(from, '9999-12-31', false)) out[r.track] = r.plays;
	return out;
}

function readThrough(now: number): Promise<Counts> {
	if (!inflight) {
		inflight = readBgmPlayCounts(statsDb(), new Date(now))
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
	cache && now - cache.at < PLAY_COUNTS_STALE_MS ? { counts: cache.value, at: cache.at } : null;

/**
 * 公開ページに配る、直近 PLAY_COUNTS_DAYS 日の曲ごとの再生数。PLAY_COUNTS_TTL_MS のあいだは DB を引かない。
 * 数えられない時は、古い数(PLAY_COUNTS_STALE_MS まで)か null(ページは「よく聴かれている順」を出さない)
 */
export async function getBgmPlayCounts(
	now = Date.now(),
	timeoutMs = PLAY_COUNTS_READ_TIMEOUT_MS
): Promise<{ counts: Counts; at: number } | null> {
	if (useMemory()) return { counts: memoryCounts(now), at: now };
	if (!env.DATABASE_URL) return null;
	if (cache && now - cache.at < PLAY_COUNTS_TTL_MS) return { counts: cache.value, at: cache.at };
	if (failedAt != null && Date.now() - failedAt < PLAY_COUNTS_FAIL_BACKOFF_MS) return fallback(now);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const read = readThrough(now);
	read.catch(() => {});
	try {
		const counts = await Promise.race([
			read,
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), timeoutMs);
			})
		]);
		if (counts === null) {
			console.warn('bgm play counts: read timed out', timeoutMs);
			return fallback(now);
		}
		return { counts, at: cache?.at ?? now };
	} catch (e) {
		console.warn('bgm play counts: read failed', (e as Error)?.message ?? String(e));
		return fallback(now);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** DB が別の用事で起きている時に呼ぶ。持っている数が PLAY_COUNTS_PIGGYBACK_MS より古ければ読み直す */
export async function refreshBgmPlayCountsIfStale(now = Date.now()): Promise<void> {
	if (useMemory() || !env.DATABASE_URL) return;
	if (cache && now - cache.at < PLAY_COUNTS_PIGGYBACK_MS) return;
	try {
		await readThrough(now);
	} catch (e) {
		console.warn('bgm play counts: piggyback refresh failed', (e as Error)?.message ?? String(e));
	}
}

/** テスト用 */
export function resetBgmPlayStats(): void {
	_pool = null;
	_ready = null;
	cache = null;
	inflight = null;
	failedAt = null;
	memory.clear();
}
