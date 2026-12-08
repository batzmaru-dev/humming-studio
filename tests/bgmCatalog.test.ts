// つなぐポータルの BGM 公開 API を呼ぶ部分(src/lib/server/bgmCatalog.ts)の確認。
// 本物のポータル・本物の秘密は使わない。fetch を差し替え、秘密はダミーの値にする。
import { createHmac, timingSafeEqual } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { env } from '$env/dynamic/private';
import {
	BgmError,
	DEFAULT_PORTAL_BASE_URL,
	getBgmCatalog,
	getBgmFileLink,
	isAllowedFileUrl,
	normalizeCatalog,
	portalFileUrl,
	resetBgmCatalogCache,
	signedHeaders,
	CATALOG_TTL_MS,
	CATALOG_STALE_MS
} from '$lib/server/bgmCatalog';

import { PORTAL_CATALOG, SECRET, jsonRes, stubPortal } from './bgmFixtures';
import contract from './fixtures/bgm-catalog-contract.json';

/**
 * ポータルの apps/secretary/lib/bgm/signature.ts の verifySignature と、
 * lib/bgm/public-api.ts の verifyPublicRequest の写し(tsunagibito-secretary origin/main・2026-12-03 時点)。
 * こちらが作った署名がこれで通ることを確かめる。ポータル側が変わったらここも合わせる。
 */
function verifySignature(opts: {
	secret: string;
	timestamp: string | null;
	signature: string | null;
	body: string;
	nowSec?: number;
	maxSkewSec?: number;
}): boolean {
	const { secret, timestamp, signature, body } = opts;
	if (!secret || !timestamp || !signature || !/^\d{9,11}$/.test(timestamp) || !/^[0-9a-f]{64}$/.test(signature)) {
		return false;
	}
	const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
	if (Math.abs(now - Number(timestamp)) > (opts.maxSkewSec ?? 600)) return false;
	const expected = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
	return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(signature, 'hex'));
}
function verifyPublicRequest(req: Request, secret = SECRET, nowSec?: number): boolean {
	const url = new URL(req.url);
	return verifySignature({
		secret,
		timestamp: req.headers.get('x-bgm-timestamp'),
		signature: req.headers.get('x-bgm-signature'),
		body: url.pathname + url.search,
		nowSec
	});
}

beforeEach(() => {
	env.BGM_PUBLIC_API_SECRET = SECRET;
	env.BGM_PORTAL_BASE_URL = undefined;
	resetBgmCatalogCache();
});
afterEach(() => {
	vi.unstubAllGlobals();
	env.BGM_PUBLIC_API_SECRET = undefined;
	env.BGM_PORTAL_BASE_URL = undefined;
});

describe('署名', () => {
	test('こちらが作った署名が、ポータルの検証の写しで通る(送る URL のパス+クエリと一致する)', () => {
		const url = portalFileUrl(DEFAULT_PORTAL_BASE_URL, 'trk_cat_lofi_003', 'intro', 'mp3');
		expect(url.pathname + url.search).toBe('/api/public/bgm/file?track=trk_cat_lofi_003&cue=intro&fmt=mp3');
		const headers = signedHeaders(SECRET, url);
		expect(verifyPublicRequest(new Request(url, { headers }))).toBe(true);
	});

	test('track に記号や日本語・空白が入っても、ポータルが受け取る URL で検証が通り、値もそのまま届く', () => {
		for (const track of ['trk_あいう', 'a b+c&d=e/f?g#h%i', 'ü/..;\'"<>', '曲 名 %20 +']) {
			const url = portalFileUrl('https://portal.example', track, 'bed', 'wav');
			const headers = signedHeaders(SECRET, url);
			const req = new Request(url, { headers });
			expect(verifyPublicRequest(req)).toBe(true);
			expect(new URL(req.url).searchParams.get('track')).toBe(track);
		}
	});

	test('秘密が違う・時刻が 10 分より古い署名は、ポータルの検証で落ちる(検証の写しが正しく働いている)', () => {
		const url = portalFileUrl(DEFAULT_PORTAL_BASE_URL, 'trk_x', 'mix', 'mp3');
		const now = 1_800_000_000;
		expect(verifyPublicRequest(new Request(url, { headers: signedHeaders('other', url, now) }), SECRET, now)).toBe(false);
		expect(verifyPublicRequest(new Request(url, { headers: signedHeaders(SECRET, url, now - 601) }), SECRET, now)).toBe(
			false
		);
		expect(verifyPublicRequest(new Request(url, { headers: signedHeaders(SECRET, url, now - 599) }), SECRET, now)).toBe(
			true
		);
	});

	test('実際に送った一覧の要求の署名も通る', async () => {
		const calls = stubPortal(() => jsonRes(200, PORTAL_CATALOG));
		await getBgmCatalog();
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe(`${DEFAULT_PORTAL_BASE_URL}/api/public/bgm/catalog`);
		expect(verifyPublicRequest(new Request(calls[0].url, { headers: calls[0].headers }))).toBe(true);
	});
});

describe('一覧', () => {
	test('camelCase に直し、形の崩れた曲と知らないファイルの種類は落とす', () => {
		const c = normalizeCatalog(PORTAL_CATALOG);
		expect(c.license).toEqual(PORTAL_CATALOG.license);
		expect(c.tracks.map((t) => t.id)).toEqual(['trk_cat_lofi_003', 'trk_cat_ace_010']);
		expect(c.tracks[0]).toEqual({
			id: 'trk_cat_lofi_003',
			title: 'ローファイの朝',
			tags: [
				{ key: '雰囲気', value: '落ち着いた' },
				{ key: '生成', value: '作曲エンジン' }
			],
			tempo: 82,
			key: 'F',
			mode: 'major',
			aiGenerated: false,
			cues: {
				intro: { sec: 8.5, loopSec: null },
				bed: { sec: 32, loopSec: 32 },
				mix: { sec: 120.2, loopSec: null }
			}
		});
		expect(c.tracks[1].aiGenerated).toBe(true);
		expect(c.tracks[1].cues).toEqual({ sting: { sec: 3, loopSec: null } });
	});

	test('同じ id の曲が重複していたら、最初の 1 曲だけにする(/bgm の一覧が id を鍵に並べるため)', () => {
		const dup = { ...PORTAL_CATALOG, tracks: [...PORTAL_CATALOG.tracks, { ...PORTAL_CATALOG.tracks[0], title: '重複' }] };
		const c = normalizeCatalog(dup);
		expect(c.tracks.map((t) => t.id)).toEqual(['trk_cat_lofi_003', 'trk_cat_ace_010']);
		expect(c.tracks[0].title).toBe('ローファイの朝');
	});

	test('取り決め B の形(アプリと共有する見本 tests/fixtures/bgm-catalog-contract.json)と一致する', () => {
		expect(normalizeCatalog(PORTAL_CATALOG)).toEqual(contract);
	});

	test('利用条件が欠けた一覧は配らない', () => {
		expect(() => normalizeCatalog({ ...PORTAL_CATALOG, license: { common: [], engine: 'x', ai: 'y' } })).toThrow(BgmError);
		expect(() => normalizeCatalog({ ok: false })).toThrow(BgmError);
	});

	test('5 分はポータルを呼び直さない。過ぎたら呼び直す', async () => {
		const calls = stubPortal(() => jsonRes(200, PORTAL_CATALOG));
		const t0 = 1_000_000;
		await getBgmCatalog(t0);
		await getBgmCatalog(t0 + CATALOG_TTL_MS - 1);
		expect(calls).toHaveLength(1);
		await getBgmCatalog(t0 + CATALOG_TTL_MS + 1);
		expect(calls).toHaveLength(2);
	});

	test('同時に来た要求はポータルを 1 回だけ呼ぶ', async () => {
		const calls = stubPortal(() => jsonRes(200, PORTAL_CATALOG));
		await Promise.all([getBgmCatalog(), getBgmCatalog(), getBgmCatalog()]);
		expect(calls).toHaveLength(1);
	});

	test('取り直しに失敗したら、1 時間以内の古い一覧で答える。それより古ければ失敗にする', async () => {
		let fail = false;
		stubPortal(() => (fail ? jsonRes(500, { ok: false, error: 'x' }) : jsonRes(200, PORTAL_CATALOG)));
		const t0 = 5_000_000;
		await getBgmCatalog(t0);
		fail = true;
		const stale = await getBgmCatalog(t0 + CATALOG_TTL_MS + 1);
		expect(stale.tracks).toHaveLength(2);
		await expect(getBgmCatalog(t0 + CATALOG_STALE_MS + 1)).rejects.toMatchObject({ kind: 'upstream' });
	});

	test('秘密が未設定なら、ポータルを呼ばずに「未設定」で失敗する(古い一覧も返さない)', async () => {
		const calls = stubPortal(() => jsonRes(200, PORTAL_CATALOG));
		await getBgmCatalog();
		env.BGM_PUBLIC_API_SECRET = undefined;
		await expect(getBgmCatalog()).rejects.toMatchObject({ kind: 'unconfigured' });
		expect(calls).toHaveLength(1);
	});

	test('BGM_PORTAL_BASE_URL を指定すると、そこを呼ぶ(末尾の / は無視)', async () => {
		env.BGM_PORTAL_BASE_URL = 'http://127.0.0.1:8787/';
		const calls = stubPortal(() => jsonRes(200, PORTAL_CATALOG));
		await getBgmCatalog();
		expect(calls[0].url).toBe('http://127.0.0.1:8787/api/public/bgm/catalog');
	});
});

describe('ポータルの失敗の分け方', () => {
	const cases: [string, () => Response | Promise<Response>, string, number | undefined][] = [
		['401(署名の食い違い)', () => jsonRes(401, { ok: false, error: '署名が正しくありません' }), 'upstream', 401],
		['404', () => jsonRes(404, { ok: false, error: '曲が見つかりません' }), 'not_found', 404],
		['400', () => jsonRes(400, { ok: false, error: 'cue と fmt' }), 'bad_request', 400],
		['500', () => jsonRes(500, { ok: false, error: 'boom' }), 'upstream', 500],
		['JSON でない応答', () => new Response('<html>', { status: 200 }), 'upstream', 200]
	];
	for (const [name, res, kind, status] of cases) {
		test(name, async () => {
			stubPortal(res);
			await expect(getBgmFileLink('trk_x', 'intro', 'mp3')).rejects.toMatchObject({ kind, portalStatus: status });
		});
	}

	test('時間切れは timeout(呼び出しには待ち時間の上限を付けている)', async () => {
		const calls = stubPortal(() => {
			throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
		});
		await expect(getBgmFileLink('trk_x', 'intro', 'mp3')).rejects.toMatchObject({ kind: 'timeout' });
		expect(calls[0].signal).toBeInstanceOf(AbortSignal);
	});

	test('通信の失敗は upstream', async () => {
		stubPortal(() => {
			throw new TypeError('fetch failed');
		});
		await expect(getBgmCatalog()).rejects.toMatchObject({ kind: 'upstream' });
	});
});

describe('ファイル', () => {
	test('期限つき URL を毎回ポータルに発行させる(持たない・使い回さない)', async () => {
		let n = 0;
		const calls = stubPortal(() => jsonRes(200, { ok: true, url: `https://bucket.s3.amazonaws.com/x?sig=${++n}`, expires_in: 900 }));
		const a = await getBgmFileLink('trk_cat_lofi_003', 'intro', 'mp3');
		const b = await getBgmFileLink('trk_cat_lofi_003', 'intro', 'mp3');
		expect(calls).toHaveLength(2);
		expect(a).toEqual({ url: 'https://bucket.s3.amazonaws.com/x?sig=1', expiresIn: 900 });
		expect(b.url).toBe('https://bucket.s3.amazonaws.com/x?sig=2');
		expect(verifyPublicRequest(new Request(calls[0].url, { headers: calls[0].headers }))).toBe(true);
	});

	test('https 以外の URL は通さない(本番のポータル)', async () => {
		for (const bad of ['http://evil.example/x', 'javascript:alert(1)', 'not a url', '']) {
			stubPortal(() => jsonRes(200, { ok: true, url: bad, expires_in: 900 }));
			await expect(getBgmFileLink('trk_x', 'intro', 'mp3')).rejects.toMatchObject({ kind: 'upstream' });
		}
	});

	test('S3 以外のホストへは飛ばさない(ポータルの不具合や設定の誤りをオープンリダイレクトにしない)', async () => {
		for (const bad of [
			'https://evil.example/x',
			'https://amazonaws.com.evil.example/x',
			'https://evil.amazonaws.com/x',
			'https://user:pass@bucket.s3.ap-northeast-1.amazonaws.com/x',
			'http://bucket.s3.ap-northeast-1.amazonaws.com/x'
		]) {
			stubPortal(() => jsonRes(200, { ok: true, url: bad, expires_in: 900 }));
			await expect(getBgmFileLink('trk_x', 'intro', 'mp3')).rejects.toMatchObject({ kind: 'upstream' });
		}
	});

	test('返すのは確かめた後の URL(改行などの混じった生の文字列はヘッダーに入れない)', async () => {
		stubPortal(() => jsonRes(200, { ok: true, url: 'https://bucket.s3.ap-northeast-1.amazonaws.com/a\nb?x=1', expires_in: 900 }));
		const link = await getBgmFileLink('trk_x', 'intro', 'mp3');
		expect(link.url).toBe('https://bucket.s3.ap-northeast-1.amazonaws.com/ab?x=1');
		expect(() => new Headers({ location: link.url })).not.toThrow();
	});

	test('S3 のホストの形', () => {
		const prod = new URL(DEFAULT_PORTAL_BASE_URL);
		for (const ok of [
			'https://tsunagibito-bgm.s3.ap-northeast-1.amazonaws.com/k',
			'https://s3.ap-northeast-1.amazonaws.com/bucket/k',
			'https://bucket.s3.amazonaws.com/k',
			'https://s3-ap-northeast-1.amazonaws.com/bucket/k'
		]) {
			expect(isAllowedFileUrl(new URL(ok), prod), ok).toBe(true);
		}
		expect(isAllowedFileUrl(new URL('https://tsunagibito-secretary.vercel.app/x'), prod)).toBe(false);
		expect(isAllowedFileUrl(new URL('http://127.0.0.1:8787/x'), prod)).toBe(false);
		expect(isAllowedFileUrl(new URL('http://127.0.0.1:9999/x'), new URL('http://127.0.0.1:8787'))).toBe(false);
	});

	test('開発用の http のポータルにつないだ時だけ、http の URL を通す', async () => {
		env.BGM_PORTAL_BASE_URL = 'http://127.0.0.1:8787';
		stubPortal(() => jsonRes(200, { ok: true, url: 'http://127.0.0.1:8787/audio/x/intro.mp3', expires_in: 900 }));
		await expect(getBgmFileLink('trk_x', 'intro', 'mp3')).resolves.toMatchObject({ url: 'http://127.0.0.1:8787/audio/x/intro.mp3' });
	});

	test('秘密が未設定なら呼ばずに unconfigured', async () => {
		env.BGM_PUBLIC_API_SECRET = undefined;
		const calls = stubPortal(() => jsonRes(200, {}));
		await expect(getBgmFileLink('trk_x', 'intro', 'mp3')).rejects.toMatchObject({ kind: 'unconfigured' });
		expect(calls).toHaveLength(0);
	});
});
