// BGM のファイルの口の回数制限(src/lib/server/bgmRateLimit.ts)の確認。
// DB はテストの中だけで動く使い捨ての Postgres(PGlite。vitest.config.ts の差し替え)。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { env } from '$env/dynamic/private';
import {
	BGM_DOWNLOAD_LIMITS,
	BGM_IPV6_PREFIX48_FACTOR,
	BGM_IPV6_PREFIX48_FACTOR_BY_KIND,
	BgmRateLimitUnavailable,
	normalizeIpForStar,
	ipv6Prefix48,
	rateKeysFor,
	consumeBgmDownload,
	hashIdentity,
	limitBgmDownload,
	normalizeIp,
	resetBgmRateLimitDb,
	resetBgmRateLimitMemory,
	windowsFor
} from '$lib/server/bgmRateLimit';
import { resetTestDb, testDb } from './shims/neon';
import { SECRET } from './bgmFixtures';

const NOW = new Date('2026-12-03T05:20:00Z'); // 日本時間 14:20

beforeEach(async () => {
	await resetTestDb();
	resetBgmRateLimitDb();
	resetBgmRateLimitMemory();
	env.BGM_PUBLIC_API_SECRET = SECRET;
	env.DATABASE_URL = 'pglite://test';
});
afterEach(() => {
	env.BGM_PUBLIC_API_SECRET = undefined;
	env.DATABASE_URL = 'pglite://test';
	vi.unstubAllEnvs();
});

async function useUp(identity: { ip: string } | { sub: string }, fmt: 'mp3' | 'wav', n: number, now = NOW) {
	let last;
	for (let i = 0; i < n; i++) last = await limitBgmDownload(identity, fmt, now);
	return last!;
}

describe('上限', () => {
	test('1 時間の上限ちょうどまでは通り、超えた 1 回目で止まる(Retry-After は次の正時まで)', async () => {
		const limit = BGM_DOWNLOAD_LIMITS.wav.perHour;
		const atLimit = await useUp({ ip: '203.0.113.7' }, 'wav', limit);
		expect(atLimit).toEqual({ allowed: true, scope: null, retryAfterSec: 0 });
		const over = await limitBgmDownload({ ip: '203.0.113.7' }, 'wav', NOW);
		expect(over.allowed).toBe(false);
		expect(over.scope).toBe('hour');
		expect(over.retryAfterSec).toBe(40 * 60); // 05:20 → 06:00
	});

	test('次の時間の窓に移れば、また通る', async () => {
		await useUp({ ip: '203.0.113.7' }, 'wav', BGM_DOWNLOAD_LIMITS.wav.perHour + 1);
		const next = await limitBgmDownload({ ip: '203.0.113.7' }, 'wav', new Date('2026-12-03T06:00:01Z'));
		expect(next.allowed).toBe(true);
	});

	test('1 日の上限は日本時間の 0 時まで止める', async () => {
		const db = testDb();
		await limitBgmDownload({ ip: '198.51.100.1' }, 'mp3', NOW); // 表を作る
		await db.query(`UPDATE bgm_download_counts SET count = $1 WHERE bucket LIKE 'mp3:d:%'`, [
			BGM_DOWNLOAD_LIMITS.mp3.perDay
		]);
		const r = await limitBgmDownload({ ip: '198.51.100.1' }, 'mp3', NOW);
		expect(r).toMatchObject({ allowed: false, scope: 'day' });
		expect(r.retryAfterSec).toBe((24 - 14) * 3600 - 20 * 60); // 14:20 JST → 翌 0:00 JST
	});

	test('mp3 と wav は別に数える', async () => {
		await useUp({ ip: '203.0.113.7' }, 'wav', BGM_DOWNLOAD_LIMITS.wav.perHour + 1);
		expect((await limitBgmDownload({ ip: '203.0.113.7' }, 'mp3', NOW)).allowed).toBe(true);
	});

	test('IP が違えば別に数える。サインインした利用者(sub)も IP とは別に数える', async () => {
		await useUp({ ip: '203.0.113.7' }, 'wav', BGM_DOWNLOAD_LIMITS.wav.perHour + 1);
		expect((await limitBgmDownload({ ip: '203.0.113.8' }, 'wav', NOW)).allowed).toBe(true);
		expect((await limitBgmDownload({ sub: '203.0.113.7' }, 'wav', NOW)).allowed).toBe(true);
	});

	test('IPv6 は /64 でまとめて数える(末尾を変えても同じ人)', async () => {
		await useUp({ ip: '2001:db8:1:2::1' }, 'wav', BGM_DOWNLOAD_LIMITS.wav.perHour);
		expect((await limitBgmDownload({ ip: '2001:db8:1:2:ffff::9' }, 'wav', NOW)).allowed).toBe(false);
		expect((await limitBgmDownload({ ip: '2001:db8:1:3::1' }, 'wav', NOW)).allowed).toBe(true);
	});
});

describe('IPv6 の /48', () => {
	test('/64 を変えながら叩いても、/48 の枠(/64 の上限 × 倍数)で止まる', async () => {
		const perHour = BGM_DOWNLOAD_LIMITS.wav.perHour;
		const total = perHour * BGM_IPV6_PREFIX48_FACTOR;
		// /64 ごとの上限には当たらないように、/64 を変えながら /48 の上限ちょうどまで使う
		for (let i = 0; i < total; i++) {
			const r = await limitBgmDownload({ ip: `2001:db8:1:${(Math.floor(i / perHour) + 0x10).toString(16)}::1` }, 'wav', NOW);
			expect(r.allowed).toBe(true);
		}
		const over = await limitBgmDownload({ ip: '2001:db8:1:ff::1' }, 'wav', NOW);
		expect(over).toMatchObject({ allowed: false, scope: 'hour' });
		// 別の /48 は止まらない
		expect((await limitBgmDownload({ ip: '2001:db8:2:ff::1' }, 'wav', NOW)).allowed).toBe(true);
	});

	test('IPv4 と sub は 1 本だけ数える。IPv6 は /64 と /48 の 2 本', () => {
		expect(rateKeysFor(SECRET, { ip: '203.0.113.7' })).toHaveLength(1);
		expect(rateKeysFor(SECRET, { ip: '::ffff:203.0.113.7' })).toHaveLength(1);
		expect(rateKeysFor(SECRET, { sub: 'alice' })).toHaveLength(1);
		const v6 = rateKeysFor(SECRET, { ip: '2001:db8:1:2::1' });
		expect(v6.map((k) => k.factor)).toEqual([1, BGM_IPV6_PREFIX48_FACTOR]);
		expect(ipv6Prefix48('2001:DB8:1:2::1')).toBe('2001:db8:1::/48');
		expect(ipv6Prefix48('203.0.113.7')).toBeNull();
	});
});

describe('IPv6 の /48(種類ごとの倍数)と、スターの回線の単位', () => {
	test('mp3 の /48 は /64 の 2 倍まで(全 1,495 本を 1 時間あまりで取れないように)。wav・スターは 4 倍のまま', async () => {
		expect(BGM_IPV6_PREFIX48_FACTOR_BY_KIND).toEqual({ mp3: 2, wav: 4, star: 4, stats: 4 });
		expect(rateKeysFor(SECRET, { ip: '2001:db8:1:2::1' }, 'mp3').map((k) => k.factor)).toEqual([1, 2]);
		const perHour = BGM_DOWNLOAD_LIMITS.mp3.perHour;
		const total = perHour * 2;
		for (let i = 0; i < total; i++) {
			const r = await limitBgmDownload({ ip: `2001:db8:1:${(Math.floor(i / perHour) + 0x10).toString(16)}::1` }, 'mp3', NOW);
			expect(r.allowed).toBe(true);
		}
		expect((await limitBgmDownload({ ip: '2001:db8:1:ff::1' }, 'mp3', NOW)).allowed).toBe(false);
	});

	test('スターの「1 人」は IPv4 はそのまま、IPv6 は /56', () => {
		expect(normalizeIpForStar('203.0.113.7')).toBe('203.0.113.7');
		expect(normalizeIpForStar('::ffff:203.0.113.7')).toBe('203.0.113.7');
		expect(normalizeIpForStar('2001:db8:1:2::1')).toBe(normalizeIpForStar('2001:db8:1:ff:abcd::9'));
		expect(normalizeIpForStar('2001:db8:1:2::1')).not.toBe(normalizeIpForStar('2001:db8:1:100::1'));
	});
});

describe('保存するもの', () => {
	test('生の IP も sub も保存しない(秘密つきのハッシュだけ)', async () => {
		await limitBgmDownload({ ip: '203.0.113.7' }, 'mp3', NOW);
		await limitBgmDownload({ sub: 'apple-sub-001' }, 'mp3', NOW);
		const { rows } = await testDb().query<Record<string, unknown>>('SELECT * FROM bgm_download_counts');
		expect(rows.length).toBe(4); // 2 人 × (時・日)
		const dump = JSON.stringify(rows);
		expect(dump).not.toContain('203.0.113');
		expect(dump).not.toContain('apple-sub-001');
		expect(rows.every((r) => /^[0-9a-f]{32}$/.test(String(r.key_hash)))).toBe(true);
		expect(Object.keys(rows[0]).sort()).toEqual(['bucket', 'count', 'expires_at', 'key_hash']);
	});

	test('ハッシュは秘密が違えば変わる(表だけからは IP を総当たりで戻せない)', () => {
		expect(hashIdentity('a', { ip: '203.0.113.7' })).not.toBe(hashIdentity('b', { ip: '203.0.113.7' }));
		expect(hashIdentity('a', { ip: '203.0.113.7' })).toBe(hashIdentity('a', { ip: '::ffff:203.0.113.7' }));
	});

	test('IP のそろえ方', () => {
		expect(normalizeIp('203.0.113.7')).toBe('203.0.113.7');
		expect(normalizeIp('::ffff:203.0.113.7')).toBe('203.0.113.7');
		expect(normalizeIp('2001:DB8:0001:0002:0:0:0:1')).toBe('2001:db8:1:2::/64');
		expect(normalizeIp('2001:db8:1:2::abcd')).toBe('2001:db8:1:2::/64');
		expect(normalizeIp('::1')).toBe('0:0:0:0::/64');
		expect(normalizeIp('fe80::1%en0')).toBe('fe80:0:0:0::/64');
		expect(normalizeIp('64:ff9b::192.0.2.1')).toBe('64:ff9b:0:0::/64');
	});

	test('窓が終わった行は、ときどきの掃除で消える', async () => {
		const db = testDb();
		await limitBgmDownload({ ip: '203.0.113.7' }, 'mp3', NOW); // 表を作る
		const later = new Date(NOW.getTime() + 2 * 24 * 3600 * 1000);
		await consumeBgmDownload(
			{ query: async (t, p) => ({ rows: (await db.query<Record<string, unknown>>(t, p as never[])).rows }) },
			'k'.repeat(32),
			'mp3',
			later,
			() => 0 // 必ず掃除する
		);
		const { rows } = await db.query<{ bucket: string }>('SELECT bucket FROM bgm_download_counts');
		expect(rows.map((r) => r.bucket).sort()).toEqual(
			[windowsFor('mp3', later).day.bucket, windowsFor('mp3', later).hour.bucket].sort()
		);
	});
});

describe('数えられない時', () => {
	test('本番(開発モードでない)で DATABASE_URL が無ければ、制限なしで通さず失敗にする', async () => {
		vi.stubEnv('DEV', false);
		env.DATABASE_URL = undefined;
		await expect(limitBgmDownload({ ip: '203.0.113.7' }, 'mp3', NOW)).rejects.toBeInstanceOf(BgmRateLimitUnavailable);
	});

	test('開発モード(vite dev)で DATABASE_URL が無い時だけ、メモリで数える', async () => {
		vi.stubEnv('DEV', true);
		env.DATABASE_URL = undefined;
		await useUp({ ip: '127.0.0.1' }, 'wav', BGM_DOWNLOAD_LIMITS.wav.perHour);
		expect((await limitBgmDownload({ ip: '127.0.0.1' }, 'wav', NOW)).allowed).toBe(false);
	});

	test('秘密が無ければ数えない(失敗にする)', async () => {
		env.BGM_PUBLIC_API_SECRET = undefined;
		await expect(limitBgmDownload({ ip: '203.0.113.7' }, 'mp3', NOW)).rejects.toBeInstanceOf(BgmRateLimitUnavailable);
	});

	test('IP が空・文字列でない時は、全員を 1 人として数えず失敗にする', async () => {
		for (const ip of ['', '  ', null, undefined] as unknown as string[]) {
			await expect(limitBgmDownload({ ip }, 'mp3', NOW)).rejects.toBeInstanceOf(BgmRateLimitUnavailable);
		}
	});

	test('DB の失敗は、制限なしで通さず失敗にする', async () => {
		await limitBgmDownload({ ip: '203.0.113.7' }, 'mp3', NOW);
		await testDb().query('DROP TABLE bgm_download_counts');
		await expect(limitBgmDownload({ ip: '203.0.113.7' }, 'mp3', NOW)).rejects.toBeInstanceOf(BgmRateLimitUnavailable);
	});
});
