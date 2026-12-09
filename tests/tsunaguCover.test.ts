// 番組のアートワークを Castopod(つなぐホスティング)のカバーへ送る処理の確認。
// 2026-12-09: 1254px のアートワークが Castopod の条件(1400px 以上の正方形)に足りず、黙って既定のカバー
// (Humming Studio のアイコン)で番組が作られていた。後からアートワークを変えても Castopod へ送っていなかった。
// Castopod への通信は fetch を差し替えて中身だけ見る。画像は sharp でその場で作る。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import sharp from 'sharp';
import { COVER_MAX_PX, COVER_MIN_PX, CoverUnusableError, prepareCover } from '$lib/server/podcastCover';
import { tsunaguHosting } from '$lib/server/tsunagu-hosting';
import { ensureTsunaguPodcast } from '$lib/server/tsunaguSync';
import { SCHEMA_SQL, getShow, saveShow, type Show } from '$lib/server/store';
import { issueSession } from '$lib/server/session';
import { PATCH } from '../src/routes/api/v1/shows/[slug]/+server';
import { POST as adminPOST } from '../src/routes/api/v1/admin/tsunagu/+server';
import { env } from './shims/env';
import { resetTestDb, testDb } from './shims/neon';

vi.setConfig({ testTimeout: 30_000 });

const BASE = 'https://castopod.example.test';
const DEFAULT_COVER = 'https://humming-studio.com/default-cover.png';
const ART = 'https://blob.example.test/artwork/a.png';
const ART2 = 'https://blob.example.test/artwork/b.png';

const img = (w: number, h: number, fmt: 'png' | 'jpeg' | 'webp' = 'png', alpha = false) => {
	const s = sharp({ create: { width: w, height: h, channels: alpha ? 4 : 3, background: alpha ? { r: 200, g: 50, b: 50, alpha: 0.5 } : '#c83232' } });
	return (fmt === 'png' ? s.png() : fmt === 'jpeg' ? s.jpeg() : s.webp()).toBuffer();
};
const meta = async (b: Blob) => sharp(Buffer.from(await b.arrayBuffer())).metadata();

describe('prepareCover(配信先が受け付ける形に整える)', () => {
	test('条件を満たす jpg / png は、そのままのバイト列で送る', async () => {
		const png = await img(1400, 1400);
		const out = await prepareCover(new Uint8Array(png));
		expect(out.changed).toBeNull();
		expect(out.filename).toBe('cover.png');
		expect(Buffer.from(await out.blob.arrayBuffer()).equals(png)).toBe(true);
		const jpg = await prepareCover(new Uint8Array(await img(3000, 3000, 'jpeg')));
		expect(jpg.changed).toBeNull();
		expect(jpg.filename).toBe('cover.jpg');
	});

	test('1400px 未満は 1400px の jpg に拡大する(今回の 1254px の画像)', async () => {
		const out = await prepareCover(new Uint8Array(await img(1254, 1254)));
		expect(out.filename).toBe('cover.jpg');
		expect(out.changed).toContain('1254px を 1400px に拡大');
		const m = await meta(out.blob);
		expect([m.format, m.width, m.height, m.space]).toEqual(['jpeg', COVER_MIN_PX, COVER_MIN_PX, 'srgb']);
	});

	test('正方形でない物は中央を正方形に切り抜く。3000px より大きい物は縮める', async () => {
		const wide = await prepareCover(new Uint8Array(await img(2400, 1600)));
		expect(wide.changed).toContain('中央を切り抜き');
		expect([(await meta(wide.blob)).width, (await meta(wide.blob)).height]).toEqual([1600, 1600]);
		const big = await prepareCover(new Uint8Array(await img(4000, 4000, 'jpeg')));
		expect((await meta(big.blob)).width).toBe(COVER_MAX_PX);
		const small = await prepareCover(new Uint8Array(await img(600, 400)));
		expect([(await meta(small.blob)).width, (await meta(small.blob)).height]).toEqual([1400, 1400]);
	});

	test('形式を指定したら、その形式で送る(条件を満たしていても形式が違えば直す)', async () => {
		const png = await prepareCover(new Uint8Array(await img(1254, 1254)), { format: 'png' });
		expect([png.filename, png.blob.type, (await meta(png.blob)).format, (await meta(png.blob)).width]).toEqual(['cover.png', 'image/png', 'png', 1400]);
		expect(png.changed).toContain('1254px を 1400px に拡大');
		const jpgAsPng = await prepareCover(new Uint8Array(await img(1400, 1400, 'jpeg')), { format: 'png' });
		expect(jpgAsPng.changed).toContain('jpeg を png に変換');
		const same = await prepareCover(new Uint8Array(await img(1400, 1400)), { format: 'png' });
		expect(same.changed).toBeNull();
	});

	test('webp などは jpg に直す', async () => {
		const out = await prepareCover(new Uint8Array(await img(1500, 1500, 'webp')));
		expect(out.changed).toContain('webp を jpg に変換');
		expect((await meta(out.blob)).format).toBe('jpeg');
	});

	test('画像として読めない物は CoverUnusableError', async () => {
		await expect(prepareCover(new Uint8Array([137, 80, 78, 71]))).rejects.toBeInstanceOf(CoverUnusableError);
		await expect(prepareCover(new TextEncoder().encode('<html>not an image</html>'))).rejects.toBeInstanceOf(CoverUnusableError);
	});
});

// --- Castopod との通信 ---

interface Sent {
	url: string;
	form: FormData;
}
let sent: Sent[] = [];
let images: Record<string, Buffer | null> = {};
/** Castopod を失敗させるときのステータス */
let failWith: number | null = null;
/** Castopod の今のカバーの URL(GET /podcasts/{id} が返す) */
let currentCover = '';
let gets = 0;

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	const url = String(input);
	if (!url.startsWith(BASE)) {
		const b = images[url];
		if (!b) return new Response('not found', { status: 404 });
		return new Response(new Blob([new Uint8Array(b)], { type: 'image/png' }));
	}
	if ((init?.method ?? 'GET') === 'GET') {
		gets++;
		return Response.json({ id: 7, handle: 'my_show', title: 't', feed_url: '', cover_url: currentCover });
	}
	const form = init?.body as FormData;
	sent.push({ url, form });
	if (failWith) return new Response('error', { status: failWith });
	// 本物の Castopod と同じく、カバーは 1400px 以上の正方形の jpg / png でないと 400
	const cover = form.get('cover');
	if (cover instanceof Blob) {
		try {
			const m = await sharp(Buffer.from(await cover.arrayBuffer())).metadata();
			if (!['jpeg', 'png'].includes(m.format ?? '') || (m.width ?? 0) < 1400 || m.width !== m.height) {
				return new Response('cover: min_dims', { status: 400 });
			}
		} catch {
			return new Response('cover: is_image', { status: 400 });
		}
	}
	return Response.json({ id: 7, handle: 'my_show', title: 't', feed_url: `${BASE}/@my_show/feed.xml`, cover_url: '' });
}

async function coverOf(s: Sent) {
	const c = s.form.get('cover');
	if (!(c instanceof Blob)) return null;
	const m = await sharp(Buffer.from(await c.arrayBuffer())).metadata();
	return { width: m.width, format: m.format, name: (c as File).name };
}

function show(slug: string, extra: Partial<Show> = {}): Show {
	return {
		slug, ownerSub: 'owner', title: '番組', description: '説明', author: '発信者', category: '',
		language: 'ja', explicit: false, radioKeizaiOptIn: true, createdAt: '2026-11-01T00:00:00.000Z',
		episodes: [], ...extra
	};
}
async function patch(slug: string, body: unknown): Promise<Response> {
	const token = await issueSession('owner');
	const request = new Request(`https://example.test/api/v1/shows/${slug}`, {
		method: 'PATCH',
		headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
	return PATCH({ request, params: { slug } } as never);
}
async function admin(body: unknown): Promise<Response> {
	const request = new Request('https://example.test/api/v1/admin/tsunagu', {
		method: 'POST',
		headers: { authorization: 'Bearer admin-secret', 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
	return adminPOST({ request });
}
async function status(run: () => Promise<Response>): Promise<number> {
	try {
		return (await run()).status;
	} catch (e) {
		return (e as { status?: number }).status ?? 0;
	}
}

beforeEach(async () => {
	sent = [];
	failWith = null;
	currentCover = '';
	gets = 0;
	images = { [DEFAULT_COVER]: await img(1400, 1400), [ART]: await img(1254, 1254), [ART2]: await img(2000, 2000, 'jpeg') };
	env.TSUNAGU_HOSTING_BASE_URL = BASE;
	env.TSUNAGU_HOSTING_USERNAME = 'test-user';
	env.TSUNAGU_HOSTING_PASSWORD = 'test-password';
	env.TSUNAGU_HOSTING_USER_ID = '1';
	env.SESSION_SECRET = 'test-session-secret';
	env.ADMIN_TOKEN = 'admin-secret';
	vi.stubGlobal('fetch', vi.fn(fakeFetch));
	await resetTestDb();
	await testDb().exec(SCHEMA_SQL);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	delete env.TSUNAGU_HOSTING_BASE_URL;
	delete env.TSUNAGU_HOSTING_USERNAME;
	delete env.TSUNAGU_HOSTING_PASSWORD;
	delete env.TSUNAGU_HOSTING_USER_ID;
	delete env.ADMIN_TOKEN;
});

describe('番組を作る時のカバー', () => {
	test('小さいアートワーク(1254px)でも、既定のカバーではなく拡大した番組のアートワークで作る', async () => {
		const p = await tsunaguHosting.createPodcast({ slug: 'nanka', title: 't', description: 'd', author: 'a', artworkURL: ART });
		expect(p.usedDefaultCover).toBe(false);
		expect(sent).toHaveLength(1);
		expect(await coverOf(sent[0])).toEqual({ width: 1400, format: 'jpeg', name: 'cover.jpg' });
	});

	test('アートワークが取れない時だけ既定のカバーで作り、後で送り直す印を立てる', async () => {
		images[ART] = null;
		await saveShow(show('nanka', { artworkURL: ART }));
		await ensureTsunaguPodcast('nanka');
		expect(sent).toHaveLength(1);
		expect((await getShow('nanka'))?.tsunaguCoverPending).toBe(true);
		// 次の公開(ensureTsunaguPodcast)で送り直し、成功したら印を消す
		images[ART] = await img(1254, 1254);
		await ensureTsunaguPodcast('nanka');
		expect(sent).toHaveLength(2);
		expect(sent[1].url).toBe(`${BASE}/api/rest/v1/podcasts/7`);
		expect(await coverOf(sent[1])).toMatchObject({ width: 1400 });
		expect((await getShow('nanka'))?.tsunaguCoverPending).toBeUndefined();
	});

	test('アートワークの無い番組は既定のカバーで作る(印は立てない)', async () => {
		await saveShow(show('noart'));
		await ensureTsunaguPodcast('noart');
		expect(await coverOf(sent[0])).toMatchObject({ width: 1400, format: 'png' });
		expect((await getShow('noart'))?.tsunaguCoverPending).toBeUndefined();
	});
});

describe('番組情報の保存(PATCH)とカバー', () => {
	beforeEach(async () => {
		await saveShow(show('linked', { tsunaguPodcastId: 7, tsunaguPodcastHandle: 'linked', artworkURL: ART }));
	});

	test('アートワークを変えたら、整えたカバーを Castopod に送る', async () => {
		expect((await patch('linked', { artworkURL: ART2 })).status).toBe(200);
		expect(sent).toHaveLength(1);
		expect(sent[0].url).toBe(`${BASE}/api/rest/v1/podcasts/7`);
		expect(await coverOf(sent[0])).toEqual({ width: 2000, format: 'jpeg', name: 'cover.jpg' });
		expect([...sent[0].form.keys()].at(-1)).toBe('cover'); // 画像は最後の項目
	});

	test('アートワークを変えていない保存では送らない(運営が Castopod で作って link した番組のカバーを上書きしない)', async () => {
		await patch('linked', { title: '新しい題名', artworkURL: ART });
		expect(sent).toHaveLength(1);
		expect(sent[0].form.get('cover')).toBeNull();
		sent = [];
		await patch('linked', { description: '説明だけ' });
		expect(sent.every((s) => s.form.get('cover') === null)).toBe(true);
	});

	test('送れなかったら印を立て、保存そのものは成功させる。次の公開で送り直す', async () => {
		failWith = 500;
		const res = await patch('linked', { artworkURL: ART2 });
		expect(res.status).toBe(200);
		expect((await res.json()).show.artworkURL).toBe(ART2);
		expect((await getShow('linked'))?.tsunaguCoverPending).toBe(true);
		failWith = null;
		sent = [];
		await ensureTsunaguPodcast('linked');
		expect(await coverOf(sent[0])).toMatchObject({ width: 2000 });
		expect((await getShow('linked'))?.tsunaguCoverPending).toBeUndefined();
	});
});

describe('カバーを差し替える時は、Castopod の今のカバーと同じ形式で送る', () => {
	// Castopod はカバーを差し替えても前の URL(…/cover_feed.png など)を使い続ける。
	// 2026-12-10 に本番で、.png の URL に jpg が入ったのを確認したため
	test('今のカバーが .png なら png で送る', async () => {
		currentCover = 'https://media.example.test/podcasts/nanka/cover.png';
		await saveShow(show('nanka', { tsunaguPodcastId: 7, artworkURL: ART }));
		await admin({ action: 'syncCover', slug: 'nanka' });
		expect(gets).toBe(1);
		expect(await coverOf(sent[0])).toEqual({ width: 1400, format: 'png', name: 'cover.png' });
	});

	test('今のカバーが .jpg なら jpg で送る(png の番組画像も変換する)', async () => {
		currentCover = 'https://media.example.test/podcasts/nanka/cover.jpg';
		images[ART] = await img(1500, 1500);
		await saveShow(show('nanka', { tsunaguPodcastId: 7, artworkURL: ART }));
		await admin({ action: 'syncCover', slug: 'nanka' });
		expect(await coverOf(sent[0])).toEqual({ width: 1500, format: 'jpeg', name: 'cover.jpg' });
	});
});

describe('運営用 API の syncCover', () => {
	test('slug を指定して、番組のアートワークをカバーに送り直す', async () => {
		await saveShow(show('nanka', { tsunaguPodcastId: 7, artworkURL: ART }));
		const res = await admin({ action: 'syncCover', slug: 'nanka' });
		expect(await res.json()).toEqual({ slug: 'nanka', sent: true, changed: '1254px を 1400px に拡大' });
		expect(await coverOf(sent[0])).toMatchObject({ width: 1400 });
	});

	test('アートワークの無い番組は送らない。Castopod に無い番組は 409、slug 省略は 400', async () => {
		await saveShow(show('noart', { tsunaguPodcastId: 8 }));
		expect(await (await admin({ action: 'syncCover', slug: 'noart' })).json()).toEqual({ slug: 'noart', sent: false, changed: null });
		expect(sent).toHaveLength(0);
		await saveShow(show('local'));
		expect(await status(() => admin({ action: 'syncCover', slug: 'local' }))).toBe(409);
		expect(await status(() => admin({ action: 'syncCover' }))).toBe(400);
	});
});
