// BGM広場のスター(POST /bgm/star と src/lib/server/bgmStars.ts)の確認。
// ポータルは fetch の差し替え、DB は PGlite、秘密はダミーの値。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { env } from '$env/dynamic/private';
import { Pool } from '@neondatabase/serverless';
import { resetBgmCatalogCache } from '$lib/server/bgmCatalog';
import { BGM_STAR_LIMITS, resetBgmRateLimitDb, resetBgmRateLimitMemory } from '$lib/server/bgmRateLimit';
import {
	STAR_COUNTS_FAIL_BACKOFF_MS,
	STAR_CLEANUP_MAX_TRACKS,
	STAR_COUNTS_TTL_MS,
	STAR_DEVICE_COOKIE,
	STAR_PER_NET48_PER_TRACK,
	getBgmStarCounts,
	resetBgmStars,
	setBgmStar,
	starVoterHash
} from '$lib/server/bgmStars';
import { STAR_MESSAGES } from '$lib/server/bgmHttp';
import { resetBgmPlayStats } from '$lib/server/bgmPlayStats';
import * as star from '../src/routes/bgm/star/+server';
import { load as pageLoad } from '../src/routes/bgm/+page.server';
import { resetTestDb, testDb } from './shims/neon';
import { PORTAL_CATALOG, SECRET, jsonRes, stubPortal } from './bgmFixtures';

// PGlite の立ち上げ(WASM)は、機械が混んでいると 1 回で数秒かかることがあるので、待ち時間を長めにする
vi.setConfig({ testTimeout: 30_000 });

const ORIGIN = 'https://humming-studio.com';
const LOFI = 'trk_cat_lofi_003';
const ACE = 'trk_cat_ace_010';

beforeEach(async () => {
	jars.clear();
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
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

// ブラウザごとの Cookie(STAR_DEVICE_COOKIE)。名前を変えると別のブラウザ
const jars = new Map<string, Map<string, string>>();
function jar(name: string) {
	const j = jars.get(name) ?? new Map<string, string>();
	jars.set(name, j);
	return {
		get: (k: string) => j.get(k),
		set: (k: string, v: string) => void j.set(k, v)
	};
}
type Opts = { ip?: string; browser?: string; headers?: Record<string, string>; raw?: string };
function post(body: unknown, { ip = '203.0.113.7', browser, headers, raw }: Opts = {}) {
	const url = new URL('/bgm/star', ORIGIN);
	const request = new Request(url, {
		method: 'POST',
		headers: headers ?? { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
		body: raw ?? JSON.stringify(body)
	});
	// 既定では IP ごとに別のブラウザ(= 別の人)
	return star.POST({ request, url, cookies: jar(browser ?? ip), getClientAddress: () => ip } as never);
}
async function body(res: Response) {
	return JSON.parse(await res.text());
}
const catalog = () => stubPortal(() => jsonRes(200, PORTAL_CATALOG));
const tableExists = async (name: string) =>
	(await testDb().query<{ t: string | null }>('SELECT to_regclass($1) AS t', [name])).rows[0].t !== null;

describe('POST /bgm/star', () => {
	test('付ける・外すと、曲ごとの数が返る', async () => {
		catalog();
		const on = await post({ track: LOFI, on: true });
		expect(on.status).toBe(200);
		expect(on.headers.get('cache-control')).toBe('no-store');
		expect(await body(on)).toMatchObject({ track: LOFI, starred: true, changed: true, count: 1 });
		expect(typeof (await body(await post({ track: LOFI, on: true }))).at).toBe('number');
		const off = await post({ track: LOFI, on: false });
		expect(await body(off)).toMatchObject({ track: LOFI, starred: false, changed: true, count: 0 });
		// ブラウザの印は HttpOnly の乱数(/bgm だけ)
		expect(jar('203.0.113.7').get(STAR_DEVICE_COOKIE)).toMatch(/^[0-9a-f]{32}$/);
	});

	test('同じ人が二度付けても増えない。外すのを二度しても減りすぎない', async () => {
		catalog();
		await post({ track: LOFI, on: true });
		expect((await body(await post({ track: LOFI, on: true }))).count).toBe(1);
		await post({ track: LOFI, on: false });
		expect((await body(await post({ track: LOFI, on: false }))).count).toBe(0);
	});

	test('別の人(別の IP)なら増える。IPv6 は同じ /56 なら同じ回線', async () => {
		catalog();
		await post({ track: LOFI, on: true }, { ip: '203.0.113.7' });
		expect((await body(await post({ track: LOFI, on: true }, { ip: '198.51.100.1' }))).count).toBe(2);
		expect((await body(await post({ track: LOFI, on: true }, { ip: '2001:db8:1:2::1' }))).count).toBe(3);
		// 同じ /64・同じ /56 の別の /64 は、同じ回線(別のブラウザでも増えない)
		expect((await body(await post({ track: LOFI, on: true }, { ip: '2001:db8:1:2::ffff' }))).count).toBe(3);
		expect((await body(await post({ track: LOFI, on: true }, { ip: '2001:db8:1:2f::1' }))).count).toBe(3);
		// /56 が違えば別の回線
		expect((await body(await post({ track: LOFI, on: true }, { ip: '2001:db8:1:100::1' }))).count).toBe(4);
		// 曲が違えば別に数える
		expect((await body(await post({ track: ACE, on: true }, { ip: '203.0.113.7' }))).count).toBe(1);
	});

	test('同じ回線の別のブラウザ: 付けても増えず「この回線から付いている」と返す。外しても相手のスターは消えない', async () => {
		catalog();
		await post({ track: LOFI, on: true }, { ip: '203.0.113.7', browser: 'A' });
		const b = await body(await post({ track: LOFI, on: true }, { ip: '203.0.113.7', browser: 'B' }));
		expect(b).toMatchObject({ starred: false, changed: false, count: 1, reason: 'line' });
		const bOff = await body(await post({ track: LOFI, on: false }, { ip: '203.0.113.7', browser: 'B' }));
		expect(bOff).toMatchObject({ starred: false, changed: false, count: 1 });
		// A は自分の分を外せる
		expect(await body(await post({ track: LOFI, on: false }, { ip: '203.0.113.7', browser: 'A' }))).toMatchObject({
			starred: false,
			changed: true,
			count: 0
		});
	});

	test('同じブラウザで回線が替わっても(Wi-Fi ⇄ モバイル)、2 つにならず、外せる', async () => {
		catalog();
		await post({ track: LOFI, on: true }, { ip: '203.0.113.7', browser: 'A' });
		expect(await body(await post({ track: LOFI, on: true }, { ip: '198.51.100.1', browser: 'A' }))).toMatchObject({
			starred: true,
			changed: false,
			count: 1
		});
		expect(await body(await post({ track: LOFI, on: false }, { ip: '198.51.100.1', browser: 'A' }))).toMatchObject({
			starred: false,
			changed: true,
			count: 0
		});
	});

	test('IPv6: 1 曲につき 1 つの /48 から付けられるのは STAR_PER_NET48_PER_TRACK まで', async () => {
		catalog();
		for (let i = 0; i < STAR_PER_NET48_PER_TRACK; i++) {
			const r = await body(await post({ track: LOFI, on: true }, { ip: `2001:db8:1:${(i + 1).toString(16)}00::1` }));
			expect(r).toMatchObject({ starred: true, count: i + 1 });
		}
		const over = await body(await post({ track: LOFI, on: true }, { ip: '2001:db8:1:ff00::1' }));
		expect(over).toMatchObject({ starred: false, changed: false, count: STAR_PER_NET48_PER_TRACK, reason: 'net' });
		// 別の曲・別の /48 は数える
		expect((await body(await post({ track: ACE, on: true }, { ip: '2001:db8:1:ff00::1' }))).starred).toBe(true);
		expect((await body(await post({ track: LOFI, on: true }, { ip: '2001:db8:2:100::1' }))).starred).toBe(true);
	});

	test('カタログに無い曲は 404(数えない・書かない)', async () => {
		catalog();
		const res = await post({ track: 'trk_not_in_catalog', on: true });
		expect(res.status).toBe(404);
		expect(await body(res)).toEqual({ code: 'not_found', message: STAR_MESSAGES.notFound });
		expect(await tableExists('bgm_stars')).toBe(false);
		expect(await tableExists('bgm_download_counts')).toBe(false);
	});

	test('他のサイトからの要求は 403(Origin が違う・無い、Sec-Fetch-Site が same-origin でない)。ポータルも DB も引かない', async () => {
		const calls = catalog();
		const json = { 'content-type': 'application/json' };
		for (const headers of [
			{ ...json, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
			{ ...json, origin: 'https://evil.example' },
			{ ...json, origin: ORIGIN, 'sec-fetch-site': 'cross-site' },
			{ ...json, origin: ORIGIN, 'sec-fetch-site': 'same-site' },
			{ ...json } // Origin の無い要求(ブラウザは POST に必ず付ける)
		]) {
			const res = await post({ track: LOFI, on: true }, { headers });
			expect(res.status).toBe(403);
			expect((await body(res)).code).toBe('forbidden');
		}
		expect(calls).toHaveLength(0);
		expect(await tableExists('bgm_stars')).toBe(false);
	});

	test('形の違う本文は 400', async () => {
		const calls = catalog();
		const ok = { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
		for (const raw of ['', 'not json', '{"track":"trk_cat_lofi_003"}', '{"track":"a b","on":true}', '{"track":1,"on":true}', `{"track":"${'x'.repeat(2000)}","on":true}`]) {
			expect((await post(null, { raw, headers: ok })).status).toBe(400);
		}
		// フォームの送信(Content-Type が JSON でない)も断る。media type は完全一致
		for (const ct of ['text/plain', 'text/plain; x=application/json', 'application/jsonx']) {
			expect((await post({ track: LOFI, on: true }, { headers: { ...ok, 'content-type': ct } })).status).toBe(400);
		}
		expect(calls).toHaveLength(0);
		expect((await post({ track: LOFI, on: true }, { headers: { ...ok, 'content-type': 'Application/JSON; charset=utf-8' } })).status).toBe(200);
	});

	test('操作の回数に上限がある(IP ごと)。超えたら 429 と Retry-After', async () => {
		catalog();
		await post({ track: LOFI, on: true }); // 表を作る
		await testDb().query(`UPDATE bgm_download_counts SET count = $1 WHERE bucket LIKE 'star:h:%'`, [
			BGM_STAR_LIMITS.perHour
		]);
		const res = await post({ track: LOFI, on: false });
		expect(res.status).toBe(429);
		expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
		// 文はスターの物(試聴・ダウンロードの上限の文ではない)
		expect(await body(res)).toEqual({ code: 'rate_limited', message: STAR_MESSAGES.limitedHour });
		// 止まっている間は書かない(外れていない)
		const { rows } = await testDb().query('SELECT * FROM bgm_stars');
		expect(rows).toHaveLength(1);
		// 別の人は通る
		expect((await post({ track: LOFI, on: true }, { ip: '198.51.100.1' })).status).toBe(200);
		// ファイルの回数(mp3 / wav)とは別に数える
		const { rows: buckets } = await testDb().query<{ bucket: string }>('SELECT bucket FROM bgm_download_counts');
		expect(buckets.every((r) => r.bucket.startsWith('star:'))).toBe(true);
	});

	test('生の IP は保存しない(秘密つきのハッシュだけ。回数制限の鍵とも別)', async () => {
		catalog();
		await post({ track: LOFI, on: true }, { ip: '203.0.113.7' });
		const { rows } = await testDb().query<Record<string, unknown>>('SELECT * FROM bgm_stars');
		expect(rows).toHaveLength(1);
		expect(JSON.stringify(rows)).not.toContain('203.0.113');
		expect(String(rows[0].voter_hash)).toMatch(/^[0-9a-f]{32}$/);
		expect(rows[0].voter_hash).toBe(starVoterHash(SECRET, '203.0.113.7'));
		expect(Object.keys(rows[0]).sort()).toEqual(['created_at', 'device_hash', 'net_hash', 'track_id', 'voter_hash']);
		expect(JSON.stringify(rows)).not.toContain(jar('203.0.113.7').get(STAR_DEVICE_COOKIE)!);
		const { rows: limits } = await testDb().query<{ key_hash: string }>('SELECT key_hash FROM bgm_download_counts');
		expect(limits.some((r) => r.key_hash === rows[0].voter_hash)).toBe(false);
	});

	test('本番(開発モードでない)で DATABASE_URL が無ければ、受け付けない(503。制限なし・重複ありで動かさない)', async () => {
		vi.stubEnv('DEV', false);
		env.DATABASE_URL = undefined;
		catalog();
		const res = await post({ track: LOFI, on: true });
		expect(res.status).toBe(503);
		expect((await body(res)).code).toBe('bgm_unavailable');
		await expect(setBgmStar('203.0.113.7', 'dev1', LOFI, true)).rejects.toThrow();
		expect(await getBgmStarCounts()).toBeNull();
	});

	test('開発モードで DATABASE_URL が無い時だけ、メモリで数える(重複は増えない)', async () => {
		vi.stubEnv('DEV', true);
		env.DATABASE_URL = undefined;
		catalog();
		await post({ track: LOFI, on: true });
		expect((await body(await post({ track: LOFI, on: true }))).count).toBe(1);
		expect((await body(await post({ track: LOFI, on: true }, { ip: '198.51.100.1' }))).count).toBe(2);
		expect((await getBgmStarCounts())?.counts).toEqual({ [LOFI]: 2 });
	});

	test('ときどき、カタログに無い曲の行を消す(カタログが空なら消さない)', async () => {
		catalog();
		await post({ track: LOFI, on: true });
		await testDb().query(`INSERT INTO bgm_stars (track_id, voter_hash, device_hash) VALUES ('trk_gone', 'x', 'y')`);
		await setBgmStar('198.51.100.1', 'dev1', LOFI, true, { catalogIds: [], random: () => 0 });
		expect((await testDb().query('SELECT * FROM bgm_stars')).rows).toHaveLength(3);
		await setBgmStar('198.51.100.2', 'dev2', LOFI, true, { catalogIds: [LOFI, ACE], random: () => 0 });
		const { rows } = await testDb().query<{ track_id: string }>('SELECT track_id FROM bgm_stars');
		expect(rows.map((r) => r.track_id)).toEqual([LOFI, LOFI, LOFI]);
	});

	test('カタログに無い曲が多すぎる時は、掃除しない(一覧の取り違えでスターをまとめて消さない)', async () => {
		catalog();
		await post({ track: LOFI, on: true });
		for (let i = 0; i <= STAR_CLEANUP_MAX_TRACKS; i++) {
			await testDb().query(`INSERT INTO bgm_stars (track_id, voter_hash, device_hash) VALUES ($1, 'x', 'y')`, [`trk_other_${i}`]);
		}
		// 一覧が LOFI だけに縮んだ(= 11 曲が「無い」)→ 消さない
		await setBgmStar('198.51.100.1', 'dev1', LOFI, true, { catalogIds: [LOFI], random: () => 0 });
		expect((await testDb().query('SELECT * FROM bgm_stars')).rows).toHaveLength(STAR_CLEANUP_MAX_TRACKS + 3);
		// 無い曲が上限以内(10 曲)なら消す
		await testDb().query(`DELETE FROM bgm_stars WHERE track_id = 'trk_other_0'`);
		await setBgmStar('198.51.100.2', 'dev2', LOFI, true, { catalogIds: [LOFI], random: () => 0 });
		const { rows } = await testDb().query<{ track_id: string }>('SELECT track_id FROM bgm_stars');
		expect(rows.map((r) => r.track_id)).toEqual([LOFI, LOFI, LOFI]);
	});

	test('DB の失敗は 503(黙って通さない)', async () => {
		catalog();
		await post({ track: LOFI, on: true });
		await testDb().query('DROP TABLE bgm_stars');
		const res = await post({ track: LOFI, on: false });
		expect(res.status).toBe(503);
		expect(await body(res)).toEqual({ code: 'bgm_unavailable', message: STAR_MESSAGES.unavailable });
	});
});

describe('曲ごとの数の配り方(/bgm のページの読み込み)', () => {
	type LoadEvent = Parameters<typeof pageLoad>[0];
	const load = async () =>
		(await pageLoad({ setHeaders: () => {} } as unknown as LoadEvent)) as {
			stars: { counts: Record<string, number>; at: number } | null;
		};

	test('数は一覧と一緒に配る。0 の曲とカタログに無い曲は載せない', async () => {
		catalog();
		await post({ track: LOFI, on: true });
		await post({ track: LOFI, on: true }, { ip: '198.51.100.1' });
		await testDb().query(`INSERT INTO bgm_stars (track_id, voter_hash, device_hash) VALUES ('trk_gone', 'x', 'x')`);
		resetBgmStars(); // 持っている数を捨てて、DB から読ませる
		const out = await load();
		expect(out.stars?.counts).toEqual({ [LOFI]: 2 });
	});

	test('表示ごとに DB を引かない(数は STAR_COUNTS_TTL_MS のあいだ持つ)。自分の操作は持っている数にすぐ反映する', async () => {
		catalog();
		const spy = vi.spyOn(Pool.prototype, 'query');
		const countReads = () => spy.mock.calls.filter(([sql]) => /FROM bgm_stars GROUP BY track_id/.test(String(sql))).length;
		await load();
		await load();
		await load();
		expect(countReads()).toBe(1);
		expect(spy.mock.calls.every(([sql]) => !/^\s*(INSERT|CREATE)/i.test(String(sql)))).toBe(true); // 読むだけ。表も作らない
		await post({ track: ACE, on: true });
		const after = await load();
		expect(after.stars?.counts).toEqual({ [ACE]: 1 });
		expect(countReads()).toBe(1); // 書いた数を持っている数へ反映したので、読み直していない
	});

	test('自分の操作は、持っている数へ ±1 で反映する(数え直した数で上書きしない)', async () => {
		catalog();
		await post({ track: LOFI, on: true });
		await getBgmStarCounts(); // 持つ
		// 他のインスタンスが書いた分(このインスタンスは知らない)
		await testDb().query(`INSERT INTO bgm_stars (track_id, voter_hash, device_hash) VALUES ($1, 'other', 'other')`, [LOFI]);
		await post({ track: LOFI, on: true }, { ip: '198.51.100.1' });
		expect((await getBgmStarCounts())?.counts[LOFI]).toBe(2); // 1 + 1(DB は 3。次に読み直した時に合う)
		// 変わらなかった操作(二度付け)は足さない
		await post({ track: LOFI, on: true }, { ip: '198.51.100.1' });
		expect((await getBgmStarCounts())?.counts[LOFI]).toBe(2);
	});

	test('持つ時間(30 分)が過ぎたら 1 回だけ読み直す', async () => {
		catalog();
		const spy = vi.spyOn(Pool.prototype, 'query');
		const countReads = () => spy.mock.calls.filter(([sql]) => /FROM bgm_stars GROUP BY track_id/.test(String(sql))).length;
		const t0 = Date.now();
		await getBgmStarCounts(t0);
		await getBgmStarCounts(t0 + STAR_COUNTS_TTL_MS - 1);
		expect(countReads()).toBe(1);
		await getBgmStarCounts(t0 + STAR_COUNTS_TTL_MS + 1);
		await getBgmStarCounts(t0 + STAR_COUNTS_TTL_MS + 2);
		expect(countReads()).toBe(2);
	});

	test('持つ時間は 30 分以上(見るだけの訪問で、Neon が止まる前に DB を起こし続けない)', () => {
		expect(STAR_COUNTS_TTL_MS).toBeGreaterThanOrEqual(30 * 60 * 1000);
	});

	test('数が読めない時も、一覧は表示する(スターの数を出さない)。失敗した後しばらくは DB を試さない', async () => {
		catalog();
		const spy = vi.spyOn(Pool.prototype, 'query').mockRejectedValue(new Error('db down'));
		const out = (await load()) as unknown as { tracks: unknown[]; stars: unknown };
		expect(out.tracks.length).toBeGreaterThan(0);
		expect(out.stars).toBeNull();
		expect((out as unknown as { plays: unknown }).plays).toBeNull(); // 再生数も出さない(よく聴かれている順を隠す)
		for (let i = 0; i < 4; i++) expect(await getBgmStarCounts()).toBeNull();
		expect(spy.mock.calls.filter(([sql]) => /bgm_stars/.test(String(sql)))).toHaveLength(1);
		expect(STAR_COUNTS_FAIL_BACKOFF_MS).toBeGreaterThan(0);
	});

	test('DB の応答が遅い時は打ち切って一覧を出す。読み出しは裏で続け、次の表示で使う', async () => {
		catalog();
		await post({ track: LOFI, on: true });
		resetBgmStars();
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => (release = r));
		const real = Pool.prototype.query;
		vi.spyOn(Pool.prototype, 'query').mockImplementation(async function (this: Pool, ...args: Parameters<Pool['query']>) {
			await gate;
			return real.apply(this, args);
		});
		const t0 = Date.now();
		expect(await getBgmStarCounts(Date.now(), 50)).toBeNull();
		expect(Date.now() - t0).toBeLessThan(5000);
		release();
		await new Promise((r) => setTimeout(r, 50));
		vi.restoreAllMocks();
		expect((await getBgmStarCounts())?.counts).toEqual({ [LOFI]: 1 });
	});
});
