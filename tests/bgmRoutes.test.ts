// BGM カタログの口(アプリ向け /api/v1/bgm/*・公開ページの /bgm/file・ページの読み込み)の確認。
// ポータルは fetch の差し替え、DB は PGlite、秘密はダミーの値。
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { env } from '$env/dynamic/private';
import { issueSession } from '$lib/server/session';
import { resetBgmCatalogCache } from '$lib/server/bgmCatalog';
import { resetBgmStars } from '$lib/server/bgmStars';
import { BGM_DOWNLOAD_LIMITS, resetBgmRateLimitDb } from '$lib/server/bgmRateLimit';
import { BGM_MESSAGES } from '$lib/server/bgmHttp';
import * as apiCatalog from '../src/routes/api/v1/bgm/catalog/+server';
import * as apiFile from '../src/routes/api/v1/bgm/file/+server';
import * as publicCatalog from '../src/routes/api/v1/bgm/public-catalog/+server';
import * as publicFile from '../src/routes/bgm/file/+server';
import { load as pageLoad } from '../src/routes/bgm/+page.server';
import { resetTestDb, testDb } from './shims/neon';
import { PORTAL_CATALOG, SECRET, jsonRes, stubPortal } from './bgmFixtures';

const S3 = 'https://tsunagibito-bgm.s3.ap-northeast-1.amazonaws.com/bgm/cat_lofi_003/v1/intro.mp3?X-Amz-Signature=abc';

beforeEach(async () => {
	await resetTestDb();
	resetBgmRateLimitDb();
	resetBgmCatalogCache();
	resetBgmStars();
	env.BGM_PUBLIC_API_SECRET = SECRET;
	env.SESSION_SECRET = 'test-session-secret';
});
afterEach(() => {
	env.BGM_PUBLIC_API_SECRET = undefined;
	env.SESSION_SECRET = undefined;
});

async function bearer(sub = 'alice') {
	return { authorization: `Bearer ${await issueSession(sub)}` };
}
function req(path: string, headers: Record<string, string> = {}) {
	const url = new URL(path, 'https://humming-studio.com');
	return { request: new Request(url, { headers }), url };
}
async function body(res: Response) {
	return JSON.parse(await res.text());
}
const fileOk = () => jsonRes(200, { ok: true, url: S3, expires_in: 900 });

describe('GET /api/v1/bgm/catalog', () => {
	test('サインインしていなければ 401(ポータルを呼ばない)', async () => {
		const calls = stubPortal(() => jsonRes(200, PORTAL_CATALOG));
		await expect(apiCatalog.GET(req('/api/v1/bgm/catalog'))).rejects.toMatchObject({ status: 401 });
		expect(calls).toHaveLength(0);
	});

	test('camelCase の一覧と利用条件を返す', async () => {
		stubPortal(() => jsonRes(200, PORTAL_CATALOG));
		const res = await apiCatalog.GET(req('/api/v1/bgm/catalog', await bearer()));
		expect(res.status).toBe(200);
		const b = await body(res);
		expect(b.license).toEqual(PORTAL_CATALOG.license);
		expect(b.tracks[0]).toMatchObject({ id: 'trk_cat_lofi_003', aiGenerated: false, cues: { bed: { sec: 32, loopSec: 32 } } });
		expect(b.tracks[1].aiGenerated).toBe(true);
		expect(JSON.stringify(b)).not.toMatch(/ai_generated|loop_sec/);
	});

	test('秘密が未設定なら 503 bgm_unavailable(準備中)。空の一覧は返さない', async () => {
		env.BGM_PUBLIC_API_SECRET = undefined;
		const res = await apiCatalog.GET(req('/api/v1/bgm/catalog', await bearer()));
		expect(res.status).toBe(503);
		expect(await body(res)).toEqual({ code: 'bgm_unavailable', message: BGM_MESSAGES.unconfigured });
	});

	for (const [name, portal] of [
		['401', () => jsonRes(401, { ok: false, error: '署名が正しくありません' })],
		['500', () => jsonRes(500, { ok: false, error: 'boom' })],
		[
			'時間切れ',
			() => {
				throw new DOMException('timeout', 'TimeoutError');
			}
		]
	] as const) {
		test(`ポータルが ${name} なら 503 bgm_unavailable`, async () => {
			stubPortal(portal);
			const res = await apiCatalog.GET(req('/api/v1/bgm/catalog', await bearer()));
			expect(res.status).toBe(503);
			expect(await body(res)).toEqual({ code: 'bgm_unavailable', message: BGM_MESSAGES.unavailable });
		});
	}
});

describe('GET /api/v1/bgm/public-catalog(Premiere のパネル用・サインイン不要)', () => {
	test('サインインなしで、アプリ向けと同じ形の一覧を返し、CDN に 5 分持たせる', async () => {
		stubPortal(() => jsonRes(200, PORTAL_CATALOG));
		const res = await publicCatalog.GET();
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toContain('s-maxage=300');
		const b = await body(res);
		expect(b.license).toEqual(PORTAL_CATALOG.license);
		expect(b.tracks[0]).toMatchObject({ id: 'trk_cat_lofi_003', aiGenerated: false, cues: { bed: { sec: 32, loopSec: 32 } } });
		expect(JSON.stringify(b)).not.toMatch(/https?:\/\//);
	});
	test('ポータルにつながらなければ 503 bgm_unavailable', async () => {
		stubPortal(() => jsonRes(500, { ok: false, error: 'boom' }));
		const res = await publicCatalog.GET();
		expect(res.status).toBe(503);
		expect((await body(res)).code).toBe('bgm_unavailable');
	});
});

describe('GET /api/v1/bgm/file', () => {
	const path = '/api/v1/bgm/file?track=trk_cat_lofi_003&cue=intro&fmt=mp3';

	test('サインインしていなければ 401', async () => {
		stubPortal(fileOk);
		await expect(apiFile.GET(req(path))).rejects.toMatchObject({ status: 401 });
	});

	test('{ url, expiresIn } を返し、キャッシュさせない', async () => {
		stubPortal(fileOk);
		const res = await apiFile.GET(req(path, await bearer()));
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(await body(res)).toEqual({ url: S3, expiresIn: 900 });
	});

	test('cue / fmt / track が不正なら 400(ポータルを呼ばない)', async () => {
		const calls = stubPortal(fileOk);
		for (const q of ['track=trk_x&cue=chorus&fmt=mp3', 'track=trk_x&cue=intro&fmt=flac', 'track=a%20b&cue=intro&fmt=mp3', 'cue=intro&fmt=mp3']) {
			const res = await apiFile.GET(req(`/api/v1/bgm/file?${q}`, await bearer()));
			expect(res.status).toBe(400);
			expect((await body(res)).code).toBe('bad_request');
		}
		expect(calls).toHaveLength(0);
	});

	test('ポータルの 404 は 404 not_found', async () => {
		stubPortal(() => jsonRes(404, { ok: false, error: '曲が見つかりません' }));
		const res = await apiFile.GET(req(path, await bearer()));
		expect(res.status).toBe(404);
		expect(await body(res)).toEqual({ code: 'not_found', message: BGM_MESSAGES.notFound });
	});

	test('上限を超えると 429 rate_limited(Retry-After 付き)。利用者ごとに数える', async () => {
		stubPortal(fileOk);
		const alice = await bearer('alice');
		for (let i = 0; i < BGM_DOWNLOAD_LIMITS.wav.perHour; i++) {
			expect((await apiFile.GET(req(path.replace('mp3', 'wav'), alice))).status).toBe(200);
		}
		const res = await apiFile.GET(req(path.replace('mp3', 'wav'), alice));
		expect(res.status).toBe(429);
		expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
		expect((await body(res)).code).toBe('rate_limited');
		expect((await apiFile.GET(req(path.replace('mp3', 'wav'), await bearer('bob')))).status).toBe(200);
	});

	test('秘密が未設定なら 503(DB も引かない)', async () => {
		env.BGM_PUBLIC_API_SECRET = undefined;
		const res = await apiFile.GET(req(path, await bearer()));
		expect(res.status).toBe(503);
		expect((await body(res)).code).toBe('bgm_unavailable');
		const { rows } = await testDb().query<{ t: string | null }>(`SELECT to_regclass('bgm_download_counts') AS t`);
		expect(rows[0].t).toBeNull();
	});
});

describe('GET /bgm/file(公開・サインイン不要)', () => {
	const call = (path: string, ip = '203.0.113.7', headers: Record<string, string> = {}) =>
		publicFile.GET({ ...req(path, headers), getClientAddress: () => ip });
	const path = '/bgm/file?track=trk_cat_lofi_003&cue=intro&fmt=mp3';

	test('302 の Location はポータルが返した URL(確かめた後の物)。キャッシュさせない', async () => {
		stubPortal(fileOk);
		const res = await call(path);
		expect(res.status).toBe(302);
		expect(res.headers.get('location')).toBe(S3);
		expect(res.headers.get('cache-control')).toBe('no-store');
	});

	test('ポータルが https 以外の URL を返したら、そこへは飛ばさない', async () => {
		for (const bad of ['http://evil.example/a.mp3', 'javascript:alert(1)', '//evil.example/a', '/bgm']) {
			resetBgmCatalogCache();
			stubPortal(() => jsonRes(200, { ok: true, url: bad, expires_in: 900 }));
			const res = await call(path);
			expect(res.status).toBe(503);
			expect(res.headers.get('location')).toBeNull();
		}
	});

	test('Accept: application/json なら 302 の代わりに { url, expiresIn }(ページの試聴が使う)', async () => {
		stubPortal(fileOk);
		const res = await call(path, '203.0.113.7', { accept: 'application/json' });
		expect(res.status).toBe(200);
		expect(await body(res)).toEqual({ url: S3, expiresIn: 900 });
	});

	test('cue / fmt が不正なら 400(数えない・ポータルを呼ばない)', async () => {
		const calls = stubPortal(fileOk);
		for (const q of ['track=trk_x&cue=verse&fmt=mp3', 'track=trk_x&cue=intro&fmt=ogg', 'track=trk_x']) {
			const html = await call(`/bgm/file?${q}`);
			expect(html.status).toBe(400);
			expect(html.headers.get('content-type')).toContain('text/html');
			expect(await html.text()).toContain(BGM_MESSAGES.badRequest);
			const js = await call(`/bgm/file?${q}`, '203.0.113.7', { accept: 'application/json' });
			expect(js.status).toBe(400);
			expect((await body(js)).code).toBe('bad_request');
		}
		expect(calls).toHaveLength(0);
	});

	test('IP ごとの上限を超えると 429。ブラウザで開いた時は案内のページ(素っ気ないエラーにしない)', async () => {
		stubPortal(fileOk);
		const wav = path.replace('mp3', 'wav');
		for (let i = 0; i < BGM_DOWNLOAD_LIMITS.wav.perHour; i++) expect((await call(wav)).status).toBe(302);
		const res = await call(wav, '203.0.113.7', { accept: 'text/html' });
		expect(res.status).toBe(429);
		expect(res.headers.get('retry-after')).toBeTruthy();
		const html = await res.text();
		expect(html).toContain(BGM_MESSAGES.limitedHour);
		expect(html).toContain('href="/bgm"');
		expect((await call(wav, '203.0.113.99')).status).toBe(302);
	});

	test('IP は getClientAddress だけを使い、X-Forwarded-For は信用しない', async () => {
		stubPortal(fileOk);
		const wav = path.replace('mp3', 'wav');
		for (let i = 0; i < BGM_DOWNLOAD_LIMITS.wav.perHour; i++) await call(wav);
		const res = await call(wav, '203.0.113.7', { 'x-forwarded-for': '198.51.100.1', 'x-real-ip': '198.51.100.2' });
		expect(res.status).toBe(429);
	});

	test('秘密が未設定なら準備中(503)', async () => {
		env.BGM_PUBLIC_API_SECRET = undefined;
		const res = await call(path, '203.0.113.7', { accept: 'application/json' });
		expect(res.status).toBe(503);
		expect(await body(res)).toEqual({ code: 'bgm_unavailable', message: BGM_MESSAGES.unconfigured });
	});

	test('ポータルの 404 は 404', async () => {
		stubPortal(() => jsonRes(404, { ok: false, error: '曲が見つかりません' }));
		expect((await call(path)).status).toBe(404);
	});

	test('他のサイトからの埋め込み・直リンク(Sec-Fetch-Site: cross-site)は 403。数えない・ポータルを呼ばない', async () => {
		const calls = stubPortal(fileOk);
		const html = await call(path, '203.0.113.7', { 'sec-fetch-site': 'cross-site' });
		expect(html.status).toBe(403);
		expect(html.headers.get('location')).toBeNull();
		expect(await html.text()).toContain('href="/bgm"');
		const js = await call(path, '203.0.113.7', { 'sec-fetch-site': 'cross-site', accept: 'application/json' });
		expect(js.status).toBe(403);
		expect((await body(js)).code).toBe('forbidden');
		expect(calls).toHaveLength(0);
		const { rows } = await testDb().query('SELECT 1 FROM information_schema.tables WHERE table_name = $1', ['bgm_download_counts']);
		expect(rows).toHaveLength(0); // DB も引いていない
	});

	test('同じサイト・アドレス欄から開いた時と、ヘッダーを送らない古いブラウザは通す', async () => {
		stubPortal(fileOk);
		for (const site of ['same-origin', 'same-site', 'none']) {
			expect((await call(path, '203.0.113.7', { 'sec-fetch-site': site })).status).toBe(302);
		}
		expect((await call(path)).status).toBe(302);
	});

	test('getClientAddress が使えない環境では、500 ではなく 503(準備中ではなく、つながらない案内)', async () => {
		const calls = stubPortal(fileOk);
		const thrower = await publicFile.GET({
			...req(path, { accept: 'application/json' }),
			getClientAddress: () => {
				throw new Error('Could not determine clientAddress');
			}
		});
		expect(thrower.status).toBe(503);
		expect(await body(thrower)).toEqual({ code: 'bgm_unavailable', message: BGM_MESSAGES.unavailable });
		const empty = await call(path, '', { accept: 'application/json' });
		expect(empty.status).toBe(503);
		expect(calls).toHaveLength(0);
	});

	test('準備中の案内ページと、つながらない時の案内ページは見出しが違う', async () => {
		env.BGM_PUBLIC_API_SECRET = undefined;
		expect(await (await call(path)).text()).toContain('BGM広場は準備中です</h1>');
		env.BGM_PUBLIC_API_SECRET = SECRET;
		stubPortal(() => jsonRes(500, { ok: false, error: 'x' }));
		expect(await (await call(path)).text()).toContain('BGM広場につながりませんでした</h1>');
	});
});

describe('/bgm のページの読み込み', () => {
	type LoadEvent = Parameters<typeof pageLoad>[0];
	const run = async () => {
		const headers: Record<string, string> = {};
		const out = await pageLoad({ setHeaders: (h: Record<string, string>) => Object.assign(headers, h) } as unknown as LoadEvent);
		return { out, headers };
	};

	test('一覧と利用条件を渡し、ファイルの URL は含めない。DB は引かない', async () => {
		stubPortal(() => jsonRes(200, PORTAL_CATALOG));
		const { out, headers } = await run();
		expect(out).toMatchObject({ license: PORTAL_CATALOG.license });
		expect(JSON.stringify(out)).not.toContain('http');
		// CDN に持たせるのは元と同じ 5 分(スターの数のために縮めない。関数の呼び出しと DB の読み出しを増やさないため)
		expect(headers['cache-control']).toContain('s-maxage=300');
		const { rows } = await testDb().query<{ t: string | null }>(`SELECT to_regclass('bgm_download_counts') AS t`);
		expect(rows[0].t).toBeNull();
	});

	test('準備中なら 503 のエラー(案内は /bgm/+error.svelte)', async () => {
		env.BGM_PUBLIC_API_SECRET = undefined;
		await expect(run()).rejects.toMatchObject({ status: 503, body: { message: BGM_MESSAGES.unconfigured } });
	});
});
