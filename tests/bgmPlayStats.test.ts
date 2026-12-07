// BGM広場の再生の計測: 受け口(POST /bgm/stats)・記録(src/lib/server/bgmPlayStats.ts)・管理 API・ページの「よく聴かれている順」。
// ポータルは fetch の差し替え、DB は PGlite、秘密はダミーの値。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { env } from '$env/dynamic/private';
import { Pool } from '@neondatabase/serverless';
import { resetBgmCatalogCache } from '$lib/server/bgmCatalog';
import { BGM_STATS_LIMITS, resetBgmRateLimitDb, resetBgmRateLimitMemory } from '$lib/server/bgmRateLimit';
import { resetBgmStars } from '$lib/server/bgmStars';
import {
	PLAY_COUNTS_TTL_MS,
	getBgmPlayCounts,
	getBgmPlayStats,
	jstDay,
	recordBgmPlayStats,
	resetBgmPlayStats
} from '$lib/server/bgmPlayStats';
import { STATS_VERSION } from '$lib/bgmStats';
import * as stats from '../src/routes/bgm/stats/+server';
import * as adminStats from '../src/routes/api/v1/admin/bgm-stats/+server';
import { load as pageLoad } from '../src/routes/bgm/+page.server';
import { resetTestDb, testDb } from './shims/neon';
import { PORTAL_CATALOG, SECRET, jsonRes, stubPortal } from './bgmFixtures';

vi.setConfig({ testTimeout: 30_000 });

const ORIGIN = 'https://humming-studio.com';
const LOFI = 'trk_cat_lofi_003';
const ACE = 'trk_cat_ace_010';

beforeEach(async () => {
	await resetTestDb();
	resetBgmRateLimitDb();
	resetBgmRateLimitMemory();
	resetBgmCatalogCache();
	resetBgmStars();
	resetBgmPlayStats();
	env.BGM_PUBLIC_API_SECRET = SECRET;
	env.DATABASE_URL = 'pglite://test';
});
afterEach(() => {
	env.BGM_PUBLIC_API_SECRET = undefined;
	env.DATABASE_URL = 'pglite://test';
	env.ADMIN_TOKEN = undefined;
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

const catalog = () => stubPortal(() => jsonRes(200, PORTAL_CATALOG));
const item = (track: string, over: Record<string, unknown> = {}) => ({ track, cue: 'mix', plays: 1, completes: 0, drops: [1, 0, 0, 0], ...over });

type Opts = { ip?: string; headers?: Record<string, string>; raw?: string };
function post(body: unknown, { ip = '203.0.113.7', headers, raw }: Opts = {}) {
	const url = new URL('/bgm/stats', ORIGIN);
	const request = new Request(url, {
		method: 'POST',
		// sendBeacon は Blob の型(text/plain)で送る。Sec-Fetch-Site は同じサイトの時 same-origin
		headers: headers ?? { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'text/plain;charset=UTF-8' },
		body: raw ?? JSON.stringify(body)
	});
	return stats.POST({ request, url, getClientAddress: () => ip } as never);
}
const beacon = (items: unknown[], opts?: Opts) => post({ v: STATS_VERSION, items }, opts);
const rows = async () =>
	(await testDb().query('SELECT track_id, cue, plays, completes, drop_0_25, drop_25_50, drop_50_75, drop_75_100 FROM bgm_play_stats ORDER BY track_id, cue')).rows;

describe('POST /bgm/stats', () => {
	test('受け取った分を、日付・曲・場面ごとの 1 行に足し込む。応答は 204 で本文なし', async () => {
		catalog();
		const res = await beacon([item(LOFI, { plays: 3, completes: 1, drops: [1, 0, 1, 0] }), item(LOFI, { cue: 'bed', completes: 1, drops: [0, 0, 0, 0] })]);
		expect(res.status).toBe(204);
		expect(await res.text()).toBe('');
		expect(res.headers.get('cache-control')).toBe('no-store');
		await beacon([item(LOFI, { plays: 2, completes: 0, drops: [0, 0, 0, 2] })], { ip: '198.51.100.1' });
		expect(await rows()).toEqual([
			{ track_id: LOFI, cue: 'bed', plays: 1, completes: 1, drop_0_25: 0, drop_25_50: 0, drop_50_75: 0, drop_75_100: 0 },
			{ track_id: LOFI, cue: 'mix', plays: 5, completes: 1, drop_0_25: 1, drop_25_50: 0, drop_50_75: 1, drop_75_100: 2 }
		]);
		const day = await testDb().query<{ d: string }>('SELECT day::text AS d FROM bgm_play_stats LIMIT 1');
		expect(day.rows[0].d).toBe(jstDay(new Date()));
	});

	test('1 回の送信は 1 回の INSERT(同じ曲・場面が 2 行あっても先にまとめる)。IP や端末の ID は保存しない', async () => {
		catalog();
		const spy = vi.spyOn(Pool.prototype, 'query');
		await beacon([item(LOFI), item(LOFI), item(ACE, { cue: 'sting' })]);
		const inserts = spy.mock.calls.filter(([sql]) => /INSERT INTO bgm_play_stats/.test(String(sql)));
		expect(inserts).toHaveLength(1);
		expect(await rows()).toHaveLength(2);
		const cols = (await testDb().query<{ c: string }>(`SELECT column_name AS c FROM information_schema.columns WHERE table_name = 'bgm_play_stats'`)).rows.map((r) => r.c);
		expect(cols.sort()).toEqual(['completes', 'cue', 'day', 'drop_0_25', 'drop_25_50', 'drop_50_75', 'drop_75_100', 'plays', 'track_id']);
		const allParams = JSON.stringify(spy.mock.calls.map(([, p]) => p));
		expect(allParams).not.toContain('203.0.113.7');
	});

	test('application/json でも受ける', async () => {
		catalog();
		const res = await beacon([item(LOFI)], { headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' } });
		expect(res.status).toBe(204);
		expect(await rows()).toHaveLength(1);
	});

	test('カタログに無い曲・形の違う行は黙って捨てる。受け取る物が無ければ DB を起こさない', async () => {
		catalog();
		const spy = vi.spyOn(Pool.prototype, 'query');
		const res = await beacon([item('trk_not_in_catalog'), item(LOFI, { cue: 'loop' }), item(LOFI, { plays: 0, drops: [0, 0, 0, 0] })]);
		expect(res.status).toBe(204);
		expect(spy).not.toHaveBeenCalled();
		await beacon([item('trk_not_in_catalog'), item(ACE, { cue: 'sting' })]);
		expect(await rows()).toEqual([expect.objectContaining({ track_id: ACE, cue: 'sting', plays: 1 })]);
	});

	test('他のサイトからの送信は 403', async () => {
		catalog();
		const cross = await beacon([item(LOFI)], { headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', 'content-type': 'text/plain' } });
		expect(cross.status).toBe(403);
		const noOrigin = await beacon([item(LOFI)], { headers: { 'content-type': 'text/plain' } });
		expect(noOrigin.status).toBe(403);
		expect(await rows().catch(() => [])).toEqual([]);
	});

	test('形が違う送信は 400(版・行の数・再生数の合計・本文の大きさ・型)', async () => {
		catalog();
		expect((await post({ v: 2, items: [item(LOFI)] })).status).toBe(400);
		expect((await post({ items: [item(LOFI)] })).status).toBe(400);
		expect((await post(null, { raw: 'not json' })).status).toBe(400);
		expect((await beacon(Array.from({ length: 101 }, () => item(LOFI)))).status).toBe(400);
		expect((await beacon(Array.from({ length: 3 }, () => item(LOFI, { plays: 20, completes: 20, drops: [0, 0, 0, 0] })))).status).toBe(400); // 合計 60 > 40
		expect((await post(null, { raw: JSON.stringify({ v: 1, items: [], pad: 'x'.repeat(17_000) }) })).status).toBe(400);
		expect((await beacon([item(LOFI, { plays: 21, completes: 21, drops: [0, 0, 0, 0] })])).status).toBe(204); // 1 行の上限を超えた行は捨てる
		expect(await rows().catch(() => [])).toEqual([]);
		expect(
			(await beacon([item(LOFI)], { headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded' } }))
				.status
		).toBe(400);
	});

	test('IP ごとに受け付ける回数を絞る(1 時間の上限を超えたら 429)', async () => {
		catalog();
		for (let i = 0; i < BGM_STATS_LIMITS.perHour; i++) expect((await beacon([item(LOFI)])).status).toBe(204);
		const over = await beacon([item(LOFI)]);
		expect(over.status).toBe(429);
		expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
		expect((await beacon([item(LOFI)], { ip: '198.51.100.9' })).status).toBe(204); // 別の IP は受ける
		const total = (await rows()).reduce((n, r) => n + Number(r.plays), 0);
		expect(total).toBe(BGM_STATS_LIMITS.perHour + 1);
	});

	test('上限は、1 人が普通に聴いて送る回数より多い(10 分ごと + 離れる時 ≒ 1 時間に数回〜10 回)', () => {
		expect(BGM_STATS_LIMITS.perHour).toBeGreaterThanOrEqual(20);
	});

	test('DB が使えない時は 503(ブラウザ側は送ったものとして捨てる。数えそこないは許す)', async () => {
		catalog();
		vi.spyOn(Pool.prototype, 'query').mockRejectedValue(new Error('db down'));
		const res = await beacon([item(LOFI)]);
		expect(res.status).toBe(503);
	});
});

describe('「よく聴かれている順」の数(/bgm のページの読み込み)', () => {
	type LoadEvent = Parameters<typeof pageLoad>[0];
	const load = async () =>
		(await pageLoad({ setHeaders: () => {} } as unknown as LoadEvent)) as unknown as {
			plays: { counts: Record<string, number>; at: number } | null;
		};

	test('直近 30 日の曲ごとの再生数を配る。カタログに無い曲と 31 日より前の分は載せない', async () => {
		catalog();
		await beacon([item(LOFI, { plays: 3, completes: 3, drops: [0, 0, 0, 0] }), item(ACE, { cue: 'sting' })]);
		const old = new Date(Date.now() - 31 * 86_400_000);
		await testDb().query(
			`INSERT INTO bgm_play_stats (day, track_id, cue, plays) VALUES ($1::date, $2, 'mix', 50), (CURRENT_DATE, 'trk_gone', 'mix', 9)`,
			[jstDay(old), ACE]
		);
		resetBgmPlayStats();
		expect((await load()).plays?.counts).toEqual({ [LOFI]: 3, [ACE]: 1 });
	});

	test('表示ごとに DB を引かない(30 分持つ)。受け取った分は持っている数にすぐ足す', async () => {
		catalog();
		const spy = vi.spyOn(Pool.prototype, 'query');
		const reads = () => spy.mock.calls.filter(([sql]) => /FROM bgm_play_stats WHERE day >=/.test(String(sql))).length;
		await load();
		await load();
		await load();
		expect(reads()).toBe(1);
		await beacon([item(LOFI, { plays: 2, drops: [2, 0, 0, 0] })]);
		expect((await load()).plays?.counts).toEqual({ [LOFI]: 2 });
		expect(reads()).toBe(1);
		expect(PLAY_COUNTS_TTL_MS).toBeGreaterThanOrEqual(30 * 60 * 1000);
	});

	test('数が読めない時は「よく聴かれている順」を出さない(一覧は出す)', async () => {
		catalog();
		vi.spyOn(Pool.prototype, 'query').mockRejectedValue(new Error('db down'));
		const out = (await load()) as unknown as { tracks: unknown[]; plays: unknown };
		expect(out.tracks.length).toBeGreaterThan(0);
		expect(out.plays).toBeNull();
		expect(await getBgmPlayCounts()).toBeNull();
	});
});

describe('GET /api/v1/admin/bgm-stats', () => {
	const get = (qs = '', token: string | null = 'admin-secret') =>
		adminStats.GET({
			request: new Request(`${ORIGIN}/api/v1/admin/bgm-stats${qs}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }),
			url: new URL(`${ORIGIN}/api/v1/admin/bgm-stats${qs}`)
		} as never);
	const status = async (f: () => Promise<Response>) => {
		try {
			return (await f()).status;
		} catch (e) {
			return (e as { status: number }).status;
		}
	};

	test('管理トークンが無い・違う時は 401', async () => {
		env.ADMIN_TOKEN = 'admin-secret';
		expect(await status(() => get('', null))).toBe(401);
		expect(await status(() => get('', 'wrong'))).toBe(401);
		env.ADMIN_TOKEN = undefined;
		expect(await status(() => get('', 'admin-secret'))).toBe(401);
	});

	test('期間の曲ごと・場面ごとの数に曲名を付けて返す。日付の形が違えば 400', async () => {
		env.ADMIN_TOKEN = 'admin-secret';
		catalog();
		await recordBgmPlayStats([
			{ track: LOFI, cue: 'mix', plays: 3, completes: 1, drops: [1, 1, 0, 0] },
			{ track: LOFI, cue: 'bed', plays: 1, completes: 1, drops: [0, 0, 0, 0] }
		]);
		await testDb().query(`INSERT INTO bgm_play_stats (day, track_id, cue, plays, drop_0_25) VALUES (CURRENT_DATE, 'trk_gone', 'mix', 2, 2)`);
		const byTrack = await (await get()).json();
		expect(byTrack.rows).toEqual([
			{ track: LOFI, cue: null, plays: 4, completes: 2, drops: [1, 1, 0, 0], title: 'ローファイの朝', inCatalog: true },
			{ track: 'trk_gone', cue: null, plays: 2, completes: 0, drops: [2, 0, 0, 0], title: null, inCatalog: false }
		]);
		const byCue = await (await get('?by=cue')).json();
		expect(byCue.rows.filter((r: { track: string }) => r.track === LOFI).map((r: { cue: string }) => r.cue)).toEqual(['mix', 'bed']);
		const past = await (await get('?from=2026-01-01&to=2026-01-31')).json();
		expect(past.rows).toEqual([]);
		expect(await status(() => get('?from=2026-1-1'))).toBe(400);
		expect(await status(() => get('?from=2026-02-01&to=2026-01-01'))).toBe(400);
		expect(await status(() => get('?from=2026-02-31'))).toBe(400); // 形は合っていても実在しない日
	});

	test('表がまだ無い時は空で返す', async () => {
		env.ADMIN_TOKEN = 'admin-secret';
		catalog();
		expect(await getBgmPlayStats('2026-01-01', '2026-12-31', false)).toEqual([]);
		expect((await (await get()).json()).rows).toEqual([]);
	});
});
