// 番組の連絡先メールを Castopod(つなぐホスティング)へ送る処理の確認。
// Spotify for Creators は RSS に itunes:email が無いと登録を断る(2026-12-03 の問い合わせ)。
// 利用者が自分で入れたアドレスだけをフィードに出し、入れていない番組は運営の予備アドレスを
// owner_email に入れてもフィードには出さない。Castopod への通信は fetch を差し替えて中身だけ見る。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import sharp from 'sharp';
import {
	FALLBACK_OWNER_EMAIL,
	redactEmails,
	tsunaguHosting,
	userOwnerEmail
} from '$lib/server/tsunagu-hosting';
import { removeShow } from '$lib/server/accountDeletion';
import { SCHEMA_SQL, getShow, saveShow, type Show } from '$lib/server/store';
import { issueSession } from '$lib/server/session';
import { GET, PATCH } from '../src/routes/api/v1/shows/[slug]/+server';
import { POST as adminPOST } from '../src/routes/api/v1/admin/tsunagu/+server';
import { env } from './shims/env';
import { resetTestDb, testDb } from './shims/neon';

const BASE = 'https://castopod.example.test';
const COVER_PNG = await sharp({ create: { width: 1400, height: 1400, channels: 3, background: '#336699' } }).png().toBuffer();

interface Sent {
	url: string;
	method: string;
	form: FormData;
}
let sent: Sent[] = [];
/** Castopod を失敗させるときのステータス(応答本文には送られたアドレスを混ぜる) */
let failWith: number | null = null;
/** 旧 Castopod(パッチ前)のように、応答に owner_email_in_feed を含めない */
let omitFlag = false;
/** 作成時に owner_email_in_feed=yes なら 400(Castopod の valid_email に弾かれた場合を再現) */
let rejectEmailOnCreate = false;

function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	const url = String(input);
	// カバー画像の取得(Castopod の条件を満たす 1400px の正方形 png)
	if (!url.startsWith(BASE)) {
		return Promise.resolve(
			new Response(new Blob([new Uint8Array(COVER_PNG)], { type: 'image/png' }), {
				headers: { 'content-type': 'image/png' }
			})
		);
	}
	const form = init?.body as FormData;
	sent.push({ url, method: init?.method ?? 'GET', form });
	if (failWith) {
		return Promise.resolve(
			new Response(`validation failed for ${form.get('owner_email')}`, { status: failWith })
		);
	}
	if (rejectEmailOnCreate && url === `${BASE}/api/rest/v1/podcasts` && form.get('owner_email_in_feed') === 'yes') {
		return Promise.resolve(
			Response.json({ messages: { error: 'owner_email must be valid' } }, { status: 400 })
		);
	}
	// 応答の owner_email_in_feed は、送ったフラグをそのまま返す
	const flag = form.get('owner_email_in_feed');
	return Promise.resolve(
		Response.json({
			id: 7,
			handle: 'my_show',
			title: 't',
			feed_url: `${BASE}/@my_show/feed.xml`,
			cover_url: '',
			...(flag && !omitFlag ? { owner_email_in_feed: flag === 'yes' } : {})
		})
	);
}

/** フォームの項目の並び(FrankenPHP の読み落とし対策で、連絡先メールは説明より前に要る) */
function keys(form: FormData): string[] {
	return [...form.keys()];
}

beforeEach(() => {
	sent = [];
	failWith = null;
	omitFlag = false;
	rejectEmailOnCreate = false;
	env.TSUNAGU_HOSTING_BASE_URL = BASE;
	env.TSUNAGU_HOSTING_USERNAME = 'test-user';
	env.TSUNAGU_HOSTING_PASSWORD = 'test-password';
	env.TSUNAGU_HOSTING_USER_ID = '1';
	vi.stubGlobal('fetch', vi.fn(fakeFetch));
});

afterEach(() => {
	vi.unstubAllGlobals();
	delete env.TSUNAGU_HOSTING_BASE_URL;
	delete env.TSUNAGU_HOSTING_USERNAME;
	delete env.TSUNAGU_HOSTING_PASSWORD;
	delete env.TSUNAGU_HOSTING_USER_ID;
});

describe('userOwnerEmail(利用者が入れたアドレスか)', () => {
	test('メールの形なら前後の空白を除いて返す', () => {
		expect(userOwnerEmail('host@example.com')).toBe('host@example.com');
		expect(userOwnerEmail('  host.name+pod@mail.example.co.jp \n')).toBe(
			'host.name+pod@mail.example.co.jp'
		);
	});

	test('予備のアドレスと同じ文字列でも、利用者が入れたなら利用者のものとして扱う', () => {
		expect(userOwnerEmail(FALLBACK_OWNER_EMAIL)).toBe(FALLBACK_OWNER_EMAIL);
	});

	test('空・未設定・メールの形でない値は null', () => {
		for (const v of [undefined, null, '', '   ', 'host', 'host@', '@example.com', 'host@example',
			'host@@example.com', 'ho st@example.com', 'host@example.c', '.host@example.com',
			'host.@example.com', 'ho..st@example.com', 'host@-example.com', 'ホスト@example.com',
			'host@例え.jp', `${'a'.repeat(65)}@example.com`, `a@${'b'.repeat(250)}.com`,
			'host@ab--cd.com', 'host@mail.ab--cd.com']) {
			expect(userOwnerEmail(v), String(v)).toBeNull();
		}
	});

	test('全体の長さは 254 文字まで(各ラベルは 63 文字以内でも、255 文字なら null)', () => {
		const domain = (last: number) => `${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(last)}.com`;
		const ok = `${'a'.repeat(64)}@${domain(57)}`;
		const tooLong = `${'a'.repeat(64)}@${domain(58)}`;
		expect(ok.length).toBe(254);
		expect(tooLong.length).toBe(255);
		expect(userOwnerEmail(ok)).toBe(ok);
		expect(userOwnerEmail(tooLong)).toBeNull();
	});

	test('punycode(xn--)のドメインと、3・4 文字目以外のハイフンは通す', () => {
		expect(userOwnerEmail('host@xn--r8jz45g.jp')).toBe('host@xn--r8jz45g.jp');
		expect(userOwnerEmail('host@XN--R8JZ45G.jp')).toBe('host@XN--R8JZ45G.jp');
		expect(userOwnerEmail('host@a-b--c.com')).toBe('host@a-b--c.com');
	});
});

describe('redactEmails(失敗の理由からアドレスを伏せる)', () => {
	test('そのままの形も、JSON・HTML でエスケープされた形も伏せる', () => {
		for (const raw of ['host@example.com', 'o\\/brien@example.com', 'o&#039;brien@example.com', 'a&amp;b@example.com']) {
			const out = redactEmails(`つなぐホスティング 400: {"error":"${raw} is invalid"}`);
			expect(out, raw).not.toContain('example.com');
			expect(out).toContain('<email>');
		}
	});
});

describe('createPodcast', () => {
	const base = { slug: 'my-show', title: '番組', description: '日本語の長い説明'.repeat(50), author: '発信者' };

	test('利用者のアドレスがあれば owner_email に入れ、フィードに出す(yes)', async () => {
		await tsunaguHosting.createPodcast({ ...base, ownerEmail: ' host@example.com ' });
		expect(sent).toHaveLength(1);
		const form = sent[0].form;
		expect(sent[0].url).toBe(`${BASE}/api/rest/v1/podcasts`);
		expect(form.get('owner_email')).toBe('host@example.com');
		expect(form.get('owner_email_in_feed')).toBe('yes');
	});

	test('アドレスが無ければ予備のアドレスを入れ、フィードには出さない(no)', async () => {
		await tsunaguHosting.createPodcast({ ...base });
		expect(sent[0].form.get('owner_email')).toBe(FALLBACK_OWNER_EMAIL);
		expect(sent[0].form.get('owner_email_in_feed')).toBe('no');
	});

	test('メールの形でない値は「アドレス無し」として送る(Castopod で 400 にして番組の作成ごと失敗させない)', async () => {
		await tsunaguHosting.createPodcast({ ...base, ownerEmail: 'not-an-email' });
		expect(sent[0].form.get('owner_email')).toBe(FALLBACK_OWNER_EMAIL);
		expect(sent[0].form.get('owner_email_in_feed')).toBe('no');
	});

	test('利用者のアドレスを Castopod が 400 で断ったら、アドレス無しで作り直す(番組の作成は失敗させない)', async () => {
		rejectEmailOnCreate = true;
		const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const podcast = await tsunaguHosting.createPodcast({ ...base, ownerEmail: 'host@example.com' });
		const logged = spy.mock.calls.map((c) => c.join(' ')).join('\n');
		spy.mockRestore();
		expect(podcast.id).toBe(7);
		const last = sent[sent.length - 1].form;
		expect(last.get('owner_email')).toBe(FALLBACK_OWNER_EMAIL);
		expect(last.get('owner_email_in_feed')).toBe('no');
		expect(logged).not.toContain('host@example.com');
	});

	test('連絡先メールの項目は title / description より前にある', async () => {
		await tsunaguHosting.createPodcast({ ...base, ownerEmail: 'host@example.com' });
		const k = keys(sent[0].form);
		for (const field of ['owner_email', 'owner_email_in_feed']) {
			expect(k.indexOf(field)).toBeGreaterThanOrEqual(0);
			expect(k.indexOf(field)).toBeLessThan(k.indexOf('title'));
			expect(k.indexOf(field)).toBeLessThan(k.indexOf('description'));
		}
	});
});

describe('updatePodcast', () => {
	test('ownerEmail を渡さなければ連絡先メールの項目を送らない', async () => {
		await tsunaguHosting.updatePodcast({ podcastId: 7, title: 'タイトル' });
		const k = keys(sent[0].form);
		expect(sent[0].url).toBe(`${BASE}/api/rest/v1/podcasts/7`);
		expect(k).not.toContain('owner_email');
		expect(k).not.toContain('owner_email_in_feed');
	});

	test('空文字なら予備のアドレス+フィードに出さない', async () => {
		await tsunaguHosting.updatePodcast({ podcastId: 7, ownerEmail: '' });
		expect(sent[0].form.get('owner_email')).toBe(FALLBACK_OWNER_EMAIL);
		expect(sent[0].form.get('owner_email_in_feed')).toBe('no');
	});

	test('利用者のアドレスならそれを送り、フィードに出す', async () => {
		const podcast = await tsunaguHosting.updatePodcast({ podcastId: 7, ownerEmail: 'host@example.com' });
		expect(sent[0].form.get('owner_email')).toBe('host@example.com');
		expect(sent[0].form.get('owner_email_in_feed')).toBe('yes');
		expect(podcast.owner_email_in_feed).toBe(true);
	});

	test('連絡先メールの項目は title / description より前にある', async () => {
		await tsunaguHosting.updatePodcast({
			podcastId: 7,
			title: 'タイトル',
			description: '日本語の説明'.repeat(100),
			author: '発信者',
			ownerEmail: 'host@example.com'
		});
		const k = keys(sent[0].form);
		for (const field of ['owner_email', 'owner_email_in_feed']) {
			expect(k.indexOf(field)).toBeLessThan(k.indexOf('title'));
			expect(k.indexOf(field)).toBeLessThan(k.indexOf('description'));
		}
	});
});

// --- 入口(番組情報の PATCH と運営用 API)。データベースはテスト内の使い捨て Postgres ---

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

async function admin(body: unknown, token = 'admin-secret'): Promise<Response> {
	const request = new Request('https://example.test/api/v1/admin/tsunagu', {
		method: 'POST',
		headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
	return adminPOST({ request });
}

async function status(run: () => Promise<Response>): Promise<number> {
	try {
		return (await run()).status;
	} catch (e) {
		return (e as { status?: number }).status ?? 0; // SvelteKit の error() は例外で返る
	}
}

async function get(slug: string, sub: string): Promise<Response> {
	const token = await issueSession(sub);
	const request = new Request(`https://example.test/api/v1/shows/${slug}`, {
		headers: { authorization: `Bearer ${token}` }
	});
	return GET({ request, params: { slug } } as never);
}

describe('番組情報の PATCH', () => {
	beforeEach(async () => {
		await resetTestDb();
		await testDb().exec(SCHEMA_SQL);
		env.SESSION_SECRET = 'test-session-secret';
		await saveShow(show('linked', { tsunaguPodcastId: 7, tsunaguPodcastHandle: 'linked' }));
	});

	test('連絡先メールだけを変えても Castopod へ送る(空白は除いて保存。タイトル等は送らない)', async () => {
		const res = await patch('linked', { ownerEmail: '  host@example.com  ' });
		expect(res.status).toBe(200);
		expect((await res.json()).show.ownerEmailInFeed).toBe(true);
		expect((await getShow('linked'))?.ownerEmail).toBe('host@example.com');
		expect(sent).toHaveLength(1);
		expect(sent[0].form.get('owner_email')).toBe('host@example.com');
		expect(sent[0].form.get('owner_email_in_feed')).toBe('yes');
		expect(keys(sent[0].form)).not.toContain('title');
	});

	test('連絡先メールを消したら、フィードから外す', async () => {
		await saveShow(show('linked', { tsunaguPodcastId: 7, ownerEmail: 'host@example.com' }));
		await patch('linked', { ownerEmail: '' });
		expect(sent[0].form.get('owner_email')).toBe(FALLBACK_OWNER_EMAIL);
		expect(sent[0].form.get('owner_email_in_feed')).toBe('no');
	});

	test('メールの形でない値も保存は通し、Castopod には「アドレス無し」として送る。応答で未公開と分かる', async () => {
		const res = await patch('linked', { ownerEmail: 'host at example' });
		expect(res.status).toBe(200);
		expect((await res.json()).show.ownerEmailInFeed).toBe(false);
		expect((await getShow('linked'))?.ownerEmail).toBe('host at example');
		expect(sent[0].form.get('owner_email')).toBe(FALLBACK_OWNER_EMAIL);
		expect(sent[0].form.get('owner_email_in_feed')).toBe('no');
	});

	test('何も変わっていなければ送らない', async () => {
		await saveShow(show('linked', { tsunaguPodcastId: 7, ownerEmail: 'host@example.com' }));
		await patch('linked', { title: '番組', ownerEmail: 'host@example.com' });
		expect(sent).toHaveLength(0);
	});

	test('連絡先メールが未設定の番組で、アプリが ownerEmail:"" を送っても Castopod へは送らない', async () => {
		await patch('linked', { title: '番組', ownerEmail: '' });
		expect(sent).toHaveLength(0);
	});

	test('タイトルだけ変えたときは、連絡先メールの項目を送らない(link した番組のアドレスを上書きしない)', async () => {
		await patch('linked', { title: '新しい番組名', ownerEmail: '' });
		expect(sent).toHaveLength(1);
		expect(sent[0].form.get('title')).toBe('新しい番組名');
		expect(keys(sent[0].form)).not.toContain('owner_email');
		expect(keys(sent[0].form)).not.toContain('owner_email_in_feed');
	});

	test('Castopod が失敗しても編集自体は成功し、「未反映」の印を立てて次の保存で送り直す', async () => {
		await saveShow(show('linked', { tsunaguPodcastId: 7, ownerEmail: 'host@example.com' }));
		failWith = 500;
		const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const res = await patch('linked', { ownerEmail: '' });
		const logged = spy.mock.calls.map((c) => c.join(' ')).join('\n');
		spy.mockRestore();
		expect(res.status).toBe(200);
		expect((await res.json()).show.tsunaguOwnerEmailPending).toBe(true);
		expect(logged).not.toContain('@example.com');
		expect(logged).not.toContain(FALLBACK_OWNER_EMAIL);
		const saved = await getShow('linked');
		expect(saved?.ownerEmail).toBe('');
		expect(saved?.tsunaguOwnerEmailPending).toBe(true);

		// 同じ値で保存し直しても(changed にならなくても)送り直し、成功したら印を消す
		failWith = null;
		sent = [];
		await patch('linked', { title: '番組', ownerEmail: '' });
		expect(sent).toHaveLength(1);
		expect(sent[0].form.get('owner_email_in_feed')).toBe('no');
		expect((await getShow('linked'))?.tsunaguOwnerEmailPending).toBeUndefined();
	});
});

describe('番組詳細の GET', () => {
	beforeEach(async () => {
		await resetTestDb();
		await testDb().exec(SCHEMA_SQL);
		env.SESSION_SECRET = 'test-session-secret';
		await saveShow(show('team', { ownerEmail: 'host@example.com', members: ['member'] }));
	});

	test('連絡先メールは所有者にだけ返す(メンバーには返さない)', async () => {
		const owner = await (await get('team', 'owner')).json();
		expect(owner.show.ownerEmail).toBe('host@example.com');
		expect(owner.show.ownerEmailInFeed).toBe(true);
		const member = await (await get('team', 'member')).text();
		expect(member).not.toContain('host@example.com');
	});
});

describe('番組の削除', () => {
	beforeEach(async () => {
		await resetTestDb();
		await testDb().exec(SCHEMA_SQL);
	});

	test('利用者のアドレスを出していた番組は、Castopod のフィードから外してから消す', async () => {
		const s = show('bye', { tsunaguPodcastId: 21, ownerEmail: 'host@example.com' });
		await saveShow(s);
		const result = await removeShow(s);
		const update = sent.find((x) => x.url === `${BASE}/api/rest/v1/podcasts/21`);
		expect(update?.form.get('owner_email')).toBe(FALLBACK_OWNER_EMAIL);
		expect(update?.form.get('owner_email_in_feed')).toBe('no');
		expect(result.warnings.join('\n')).not.toContain('NOT removed');
		expect(await getShow('bye')).toBeNull();
	});

	test('アドレスの無い番組(運営が link した番組など)には送らない', async () => {
		const s = show('bye', { tsunaguPodcastId: 21 });
		await saveShow(s);
		await removeShow(s);
		expect(sent.find((x) => x.url === `${BASE}/api/rest/v1/podcasts/21`)).toBeUndefined();
	});

	test('外せなかったら、運営が手で直せるよう warnings に残す(アドレスは書かない)', async () => {
		failWith = 500;
		const s = show('bye', { tsunaguPodcastId: 21, ownerEmail: 'host@example.com' });
		await saveShow(s);
		const result = await removeShow(s);
		const text = result.warnings.join('\n');
		expect(text).toContain('NOT removed');
		expect(text).not.toContain('@example.com');
		expect(text).not.toContain(FALLBACK_OWNER_EMAIL);
	});
});

describe('運営用 API の syncOwnerEmail', () => {
	beforeEach(async () => {
		await resetTestDb();
		await testDb().exec(SCHEMA_SQL);
		env.ADMIN_TOKEN = 'admin-secret';
		await saveShow(show('with-email', { tsunaguPodcastId: 11, ownerEmail: 'host@example.com' }));
		await saveShow(show('no-email', { tsunaguPodcastId: 12 }));
		await saveShow(show('not-linked', { ownerEmail: 'other@example.com' }));
	});

	afterEach(() => {
		delete env.ADMIN_TOKEN;
	});

	test('合言葉が違えば動かない', async () => {
		expect(await status(() => admin({ action: 'syncOwnerEmail' }, 'wrong'))).toBe(401);
		expect(sent).toHaveLength(0);
	});

	test('slug を省略すると、利用者のアドレスがある番組だけに送る。アドレスの無い番組は skipped。アドレスは応答に出さない', async () => {
		const res = await admin({ action: 'syncOwnerEmail' });
		const text = await res.text();
		expect(text).not.toContain('@example.com');
		const body = JSON.parse(text);
		expect(body.remaining).toBe(0);
		expect(body.results).toEqual([
			{ slug: 'no-email', ok: true, inFeed: false, confirmed: null, skipped: expect.any(String) },
			{ slug: 'with-email', ok: true, inFeed: true, confirmed: true }
		]);
		expect(sent).toHaveLength(1);
		expect(sent[0].url).toBe(`${BASE}/api/rest/v1/podcasts/11`);
		expect(sent[0].form.get('owner_email')).toBe('host@example.com');
		expect(sent[0].form.get('owner_email_in_feed')).toBe('yes');
		// タイトル等は送らない(連絡先メールだけを直す)
		expect(keys(sent[0].form)).not.toContain('title');
	});

	test('slug を省略しても、前回送れなかった番組(アドレスを消した番組)には送る', async () => {
		await saveShow(show('no-email', { tsunaguPodcastId: 12, ownerEmail: '', tsunaguOwnerEmailPending: true }));
		const { results } = await (await admin({ action: 'syncOwnerEmail' })).json();
		expect(results).toContainEqual({ slug: 'no-email', ok: true, inFeed: false, confirmed: false });
		const form = sent.find((x) => x.url.endsWith('/podcasts/12'))?.form;
		expect(form?.get('owner_email')).toBe(FALLBACK_OWNER_EMAIL);
		expect(form?.get('owner_email_in_feed')).toBe('no');
		expect((await getShow('no-email'))?.tsunaguOwnerEmailPending).toBeUndefined();
	});

	test('slug 指定なら、アドレスの無い番組にも予備のアドレス+非表示を送る', async () => {
		const { results } = await (await admin({ action: 'syncOwnerEmail', slug: 'no-email' })).json();
		expect(results).toEqual([{ slug: 'no-email', ok: true, inFeed: false, confirmed: false }]);
		expect(sent[0].form.get('owner_email')).toBe(FALLBACK_OWNER_EMAIL);
		expect(sent[0].form.get('owner_email_in_feed')).toBe('no');
	});

	test('パッチ前の Castopod(応答にフラグが無い)なら ok:false にする(「直った」と読み違えない)', async () => {
		omitFlag = true;
		const { results } = await (await admin({ action: 'syncOwnerEmail', slug: 'with-email' })).json();
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({ slug: 'with-email', ok: false, inFeed: true, confirmed: null });
		expect(results[0].error).toContain('not report');
	});

	test('slug 指定で 1 番組。失敗の理由にアドレスが含まれていても伏せる', async () => {
		failWith = 400;
		const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const res = await admin({ action: 'syncOwnerEmail', slug: 'with-email' });
		const logged = spy.mock.calls.map((c) => c.join(' ')).join('\n');
		spy.mockRestore();
		const text = await res.text();
		expect(text).not.toContain('host@example.com');
		expect(logged).not.toContain('host@example.com');
		const { results } = JSON.parse(text);
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({ slug: 'with-email', ok: false, inFeed: true });
	});

	test('Castopod に番組が無い番組を指定したら、送らずに失敗として返す', async () => {
		const { results } = await (await admin({ action: 'syncOwnerEmail', slug: 'not-linked' })).json();
		expect(results).toEqual([
			{ slug: 'not-linked', ok: false, inFeed: false, confirmed: null, error: 'not linked to castopod' }
		]);
		expect(sent).toHaveLength(0);
	});

	test('無い番組は 404', async () => {
		expect(await status(() => admin({ action: 'syncOwnerEmail', slug: 'missing' }))).toBe(404);
	});
});
