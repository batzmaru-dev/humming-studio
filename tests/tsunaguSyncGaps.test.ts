// Humming Studio と つなぐホスティング(Castopod)のあいだで、黙って失われていた物の確認(2026-12-15)。
// - カテゴリ・言語・露骨な表現の有無が Castopod に届かず、配信先では常に Arts / ja / なし になっていた
// - 公開した回を送れなかった時、ログに出すだけで誰にも知らせず、送り直しもしなかった
// - 「作成は済んだが公開の手前で落ちた」回が、送り直すたびに 409 で永久に詰まった
// - 消した回を Castopod から消せなかった時、配信先に残り続けた
// - チャプターが Castopod のフィードに出なかった
// Castopod への通信は fetch を差し替えて中身だけ見る。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import sharp from 'sharp';
import { chapterLines, chaptersJson, hasTimestamps, keepLineBreaks, notesWithChapters } from '$lib/podcastChapters';
import { TSUNAGU_SYNC_MAX_ATTEMPTS, needsTsunaguRetry, retryTsunaguPending } from '$lib/server/tsunaguSync';
import { tsunaguEpisodeSlug } from '$lib/server/tsunagu-hosting';
import { planShowRemoval } from '$lib/server/accountDeletionPlan';
import { SCHEMA_SQL, getShow, saveShow, type Episode, type Show } from '$lib/server/store';
import { issueSession } from '$lib/server/session';
import { PATCH as showPATCH } from '../src/routes/api/v1/shows/[slug]/+server';
import { POST as publishPOST } from '../src/routes/api/v1/shows/[slug]/episodes/+server';
import { DELETE as episodeDELETE, PATCH as episodePATCH } from '../src/routes/api/v1/shows/[slug]/episodes/[id]/+server';
import { GET as chaptersGET } from '../src/routes/feed/[slug]/chapters/[file]/+server';
import { GET as cronGET } from '../src/routes/api/v1/cron/tsunagu-retry/+server';
import { POST as adminPOST } from '../src/routes/api/v1/admin/tsunagu/+server';
import { env } from './shims/env';
import { resetTestDb, testDb } from './shims/neon';
import { deleted } from './shims/blob';

vi.setConfig({ testTimeout: 30_000 });

const BASE = 'https://castopod.example.test';
const SLACK = 'https://hooks.slack.example.test/x';
const COVER = await sharp({ create: { width: 1400, height: 1400, channels: 3, background: '#336699' } }).png().toBuffer();

interface Sent {
	method: string;
	path: string;
	form: URLSearchParams | FormData | null;
}
let sent: Sent[] = [];
let slack: string[] = [];
/** パスの正規表現 → 応答のステータス(1 回だけ / ずっと) */
let fail: { re: RegExp; status: number; times: number }[] = [];
/** Castopod に「作成済み・未公開」で残っている回(slug → id) */
let leftover: Record<string, number> = {};
let nextEpisodeId = 100;
/** Castopod の応答の has_transcript(undefined = 古い Castopod。項目を返さない) */
let hasTranscript: boolean | undefined;
/** Castopod が回を作っている最中(音声の取得と音量の調整)に挟む処理 */
let whileCreating: (() => Promise<void>) | undefined;

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	const url = String(input);
	if (url === SLACK) {
		slack.push(JSON.parse(String(init?.body)).text);
		return new Response('ok');
	}
	if (!url.startsWith(BASE)) return new Response(new Blob([new Uint8Array(COVER)], { type: 'image/png' }));
	const method = init?.method ?? 'GET';
	const path = url.slice(`${BASE}/api/rest/v1`.length);
	const form = (init?.body as URLSearchParams | FormData | undefined) ?? null;
	sent.push({ method, path, form });
	const f = fail.find((x) => x.re.test(`${method} ${path}`) && x.times > 0);
	if (f) {
		f.times--;
		return new Response('boom', { status: f.status });
	}
	if (method === 'GET' && path.startsWith('/episodes?')) {
		return Response.json(Object.entries(leftover).map(([slug, id]) => ({ id, slug, title: 't', audio_url: '', cover_url: '' })));
	}
	if (method === 'POST' && path === '/episodes') {
		const slug = String(form!.get('slug'));
		if (leftover[slug]) return new Response('An episode with the same slug already exists in this podcast.', { status: 409 });
		await whileCreating?.();
		return Response.json({ id: nextEpisodeId++, slug, title: 't', audio_url: '', cover_url: '' });
	}
	if (method === 'POST' && /^\/episodes\/\d+\/publish$/.test(path)) {
		return Response.json({ id: Number(path.split('/')[2]), slug: 's', title: 't', audio_url: '', cover_url: '', ...(hasTranscript === undefined ? {} : { has_transcript: hasTranscript }) });
	}
	if (method === 'POST' && /^\/episodes\/\d+$/.test(path)) {
		return Response.json({ id: Number(path.split('/')[2]), slug: 's', title: 't', audio_url: '', cover_url: '', ...(hasTranscript === undefined ? {} : { has_transcript: hasTranscript }) });
	}
	return Response.json({ id: 7, handle: 'my_show', title: 't', feed_url: '', cover_url: '' });
}

const ep = (id: string, extra: Partial<Episode> = {}): Episode => ({
	id, title: `回 ${id}`, notes: 'ノート', audioURL: `https://blob.example.test/audio/${id}.m4a`, bytes: 1000,
	durationSec: 600, mimeType: 'audio/mp4', pubDate: '2026-12-01T00:00:00.000Z', chapters: [], status: 'published', ...extra
});
function show(slug: string, extra: Partial<Show> = {}): Show {
	return {
		slug, ownerSub: 'owner', title: '番組', description: '説明', author: '発信者', category: 'Society & Culture',
		language: 'ja', explicit: false, radioKeizaiOptIn: true, createdAt: '2026-11-01T00:00:00.000Z', episodes: [], ...extra
	};
}
async function call(handler: (e: never) => Promise<Response>, method: string, path: string, params: Record<string, string>, body?: unknown) {
	const token = await issueSession('owner');
	const request = new Request(`https://example.test${path}`, {
		method,
		headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	return handler({ request, params, url: new URL(request.url) } as never);
}
const publish = (slug: string, body: Record<string, unknown> = {}) =>
	call(publishPOST as never, 'POST', `/api/v1/shows/${slug}/episodes`, { slug }, {
		title: '新しい回', notes: 'ノート', audioURL: 'https://blob.example.test/audio/new.m4a', bytes: 1000, durationSec: 60, mimeType: 'audio/mp4', ...body
	});
const posts = (re: RegExp) => sent.filter((s) => re.test(`${s.method} ${s.path}`));

beforeEach(async () => {
	sent = [];
	slack = [];
	fail = [];
	leftover = {};
	nextEpisodeId = 100;
	hasTranscript = undefined;
	whileCreating = undefined;
	delete env.PUBLISH_RESPOND_WITHIN_MS;
	env.TSUNAGU_HOSTING_BASE_URL = BASE;
	env.TSUNAGU_HOSTING_USERNAME = 'test-user';
	env.TSUNAGU_HOSTING_PASSWORD = 'test-password';
	env.TSUNAGU_HOSTING_USER_ID = '1';
	env.SESSION_SECRET = 'test-session-secret';
	env.SLACK_WEBHOOK_URL = SLACK;
	env.ADMIN_TOKEN = 'admin-secret';
	env.CRON_SECRET = 'cron-secret';
	vi.stubGlobal('fetch', vi.fn(fakeFetch));
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	await resetTestDb();
	await testDb().exec(SCHEMA_SQL);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	for (const k of ['TSUNAGU_HOSTING_BASE_URL', 'TSUNAGU_HOSTING_USERNAME', 'TSUNAGU_HOSTING_PASSWORD', 'TSUNAGU_HOSTING_USER_ID', 'SLACK_WEBHOOK_URL', 'ADMIN_TOKEN', 'CRON_SECRET'])
		delete env[k];
});

describe('チャプターを配信先へ届ける形', () => {
	const three = [{ start: 0, title: 'はじめに' }, { start: 95.4, title: '本題' }, { start: 610, title: 'おわりに' }];

	test('説明文のタイムスタンプ: 0 秒から始まる 3 つ以上のチャプターを 1 行 1 件で足す', () => {
		expect(chapterLines(three)).toBe('00:00 はじめに\n01:35 本題\n10:10 おわりに');
		// 説明文に足す時は、Markdown の改行(行末の空白 2 つ)で 1 行 1 件のまま出させる
		expect(notesWithChapters('ノート', three)).toBe('ノート\n\n00:00 はじめに  \n01:35 本題  \n10:10 おわりに');
		expect(notesWithChapters('', three)).toBe('00:00 はじめに  \n01:35 本題  \n10:10 おわりに');
		// 題名の記号は Markdown として解釈させない
		expect(notesWithChapters('', [{ start: 0, title: '*強調* と _下線_' }, ...three.slice(1)])).toContain('00:00 \\*強調\\* と \\_下線\\_  \n');
		expect(chapterLines([...three, { start: 3700, title: '延長' }])).toContain('01:01:40 延長');
	});

	test('条件を満たさない時は足さない(2 つ以下・最初が 0 秒でない)', () => {
		expect(chapterLines(three.slice(0, 2))).toBeNull();
		expect(chapterLines([{ start: 30, title: 'a' }, { start: 60, title: 'b' }, { start: 90, title: 'c' }])).toBeNull();
		expect(notesWithChapters('ノート', three.slice(0, 2))).toBe('ノート');
	});

	test('ショーノートに既にタイムスタンプがある回には重ねて足さない', () => {
		const notes = '00:00:00 自己紹介 00:00:34 韓国文化の紹介 00:01:57 書店の紹介';
		expect(hasTimestamps(notes)).toBe(true);
		// 足さないが、書かれた改行は配信先でも改行のまま出るようにする
		expect(notesWithChapters(notes, three)).toBe(keepLineBreaks(notes));
		expect(hasTimestamps('12:30 に集合して 14:00 に解散')).toBe(false);
	});

	test('podcast:chapters の JSON', () => {
		expect(chaptersJson(three)).toEqual({
			version: '1.2.0',
			chapters: [{ startTime: 0, title: 'はじめに' }, { startTime: 95.4, title: '本題' }, { startTime: 610, title: 'おわりに' }]
		});
		expect(chaptersJson([])).toBeNull();
		expect(chaptersJson([{ start: -1, title: 'x' }, { start: 3, title: '  ' }])).toBeNull();
	});

	test('GET /feed/<slug>/chapters/<id>.json は公開中の回のチャプターだけを返す', async () => {
		await saveShow(show('s1', { episodes: [ep('e1', { chapters: three }), ep('e2'), ep('e3', { chapters: three, status: 'takedown' })] }));
		const res = await chaptersGET({ params: { slug: 's1', file: 'e1.json' } } as never);
		expect(res.headers.get('content-type')).toContain('application/json+chapters');
		expect((await res.json()).chapters).toHaveLength(3);
		for (const file of ['e2.json', 'e3.json', 'nope.json', 'e1.txt']) {
			await expect(chaptersGET({ params: { slug: 's1', file } } as never)).rejects.toMatchObject({ status: 404 });
		}
	});
});

describe('公開: 回とチャプター・番組の設定を Castopod へ送る', () => {
	test('新しい番組は、カテゴリ・言語・露骨な表現の有無を付けて作る', async () => {
		await saveShow(show('s1', { category: 'Business', language: 'en', explicit: true }));
		expect((await publish('s1')).status).toBe(201);
		const create = posts(/^POST \/podcasts$/)[0].form as FormData;
		expect([create.get('category'), create.get('language'), create.get('explicit')]).toEqual(['Business', 'en', 'yes']);
		const keys = [...create.keys()];
		expect(keys.indexOf('category')).toBeLessThan(keys.indexOf('title')); // 日本語の長い値より前
	});

	test('チャプターのある回は、説明文にタイムスタンプを足し、チャプターの URL も送る', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7, tsunaguPodcastHandle: 'my_show' }));
		const chapters = [{ start: 0, title: 'a' }, { start: 60, title: 'b' }, { start: 120, title: 'c' }];
		const res = await publish('s1', { chapters });
		const id = (await res.json()).episode.id;
		const create = posts(/^POST \/episodes$/)[0].form as URLSearchParams;
		expect(create.get('description')).toBe('ノート\n\n00:00 a  \n01:00 b  \n02:00 c');
		expect(create.get('chapters-choice')).toBe('remote-url');
		expect(create.get('chapters_remote_url')).toBe(`https://humming-studio.com/feed/s1/chapters/${id}.json`);
		// こちらに保存するショーノートは書き換えない
		expect((await getShow('s1'))?.episodes[0].notes).toBe('ノート');
	});

	test('チャプターの無い回は、チャプターの項目を送らない', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7 }));
		await publish('s1');
		const create = posts(/^POST \/episodes$/)[0].form as URLSearchParams;
		expect(create.get('description')).toBe('ノート');
		expect(create.has('chapters_remote_url')).toBe(false);
	});
});

describe('回を送れなかった時', () => {
	test('公開は成功として返し、回に印を付けて運営に知らせる(黙って消さない)', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7 }));
		fail.push({ re: /^POST \/episodes$/, status: 500, times: 1 });
		expect((await publish('s1')).status).toBe(201);
		const s = await getShow('s1');
		expect(s?.episodes[0]).toMatchObject({ tsunaguSyncPending: true });
		expect(s?.episodes[0].tsunaguEpisodeId).toBeUndefined();
		expect(slack).toHaveLength(1);
		expect(slack[0]).toContain('送れませんでした');
		expect(needsTsunaguRetry(s!)).toBe(true);
	});

	test('送っている途中で関数が打ち切られても、印が残る(送る前に付けて、送れたら消す)', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7 }));
		let seen: boolean | undefined;
		const real = fakeFetch;
		vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input).endsWith('/episodes') && init?.method === 'POST') seen = (await getShow('s1'))?.episodes[0].tsunaguSyncPending;
			return real(input, init);
		}));
		const res = await publish('s1');
		expect(seen).toBe(true); // Castopod へ送っている時点で、もう印が保存されている
		expect((await res.json()).episode.tsunaguSyncPending).toBeUndefined();
		expect((await getShow('s1'))?.episodes[0]).toMatchObject({ tsunaguEpisodeId: 100 });
	});

	test('次の公開のついでに、前に送れなかった回も送る', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7, episodes: [ep('old', { tsunaguSyncPending: true })] }));
		await publish('s1');
		const slugs = posts(/^POST \/episodes$/).map((s) => (s.form as URLSearchParams).get('slug'));
		expect(slugs).toContain('old');
		expect(slugs).toHaveLength(2);
		const s = await getShow('s1');
		expect(s?.episodes.every((e) => e.tsunaguEpisodeId && !e.tsunaguSyncPending)).toBe(true);
	});

	test('定期の送り直し(cron)が、印のある回だけを送る。印の無い未送信の回は送らない', async () => {
		// 印の無い未送信の回 = 運営が Castopod の既存の回と突き合わせる物(RSS インポートの写しなど)。自動で送ると二重になる
		await saveShow(show('linked', { tsunaguPodcastId: 7, episodes: [ep('copy1'), ep('copy2')] }));
		await saveShow(show('failed', { tsunaguPodcastId: 8, episodes: [ep('f1', { tsunaguSyncPending: true }), ep('ok', { tsunaguEpisodeId: 5 })] }));
		await saveShow(show('optout', { tsunaguPodcastId: 9, radioKeizaiOptIn: false, episodes: [ep('x', { tsunaguSyncPending: true })] }));
		const req = (qs = '') => ({ request: new Request(`https://example.test/c${qs}`, { headers: { authorization: 'Bearer cron-secret' } }), url: new URL(`https://example.test/c${qs}`) }) as never;
		expect((await (await cronGET(req('?dry=1'))).json()).targets).toEqual(['failed']);
		expect(sent).toHaveLength(0);
		const out = await (await cronGET(req())).json();
		expect(out.results).toEqual([{ slug: 'failed', synced: 1, remaining: 0, failed: false }]);
		expect(posts(/^POST \/episodes$/).map((s) => (s.form as URLSearchParams).get('slug'))).toEqual(['f1']);
		expect(slack).toHaveLength(0);
		await expect(cronGET({ request: new Request('https://example.test/c'), url: new URL('https://example.test/c') } as never)).rejects.toMatchObject({ status: 401 });
	});

	test('「作成は済んだが公開されていない回」(409)は、残っている回を探して公開から続ける', async () => {
		leftover = { stuck: 55 };
		await saveShow(show('s1', { tsunaguPodcastId: 7, episodes: [ep('stuck', { tsunaguSyncPending: true })] }));
		const r = await retryTsunaguPending('s1');
		expect(r).toMatchObject({ synced: 1, remaining: 0, gaveUp: 0, errors: [] });
		expect(posts(/^POST \/episodes\/55\/publish$/)).toHaveLength(1);
		expect((await getShow('s1'))?.episodes[0]).toMatchObject({ tsunaguEpisodeId: 55 });
	});

	test('既に公開済み(公開が 409)なら、送信済みとして扱う', async () => {
		leftover = { stuck: 55 };
		fail.push({ re: /^POST \/episodes\/55\/publish$/, status: 409, times: 1 });
		await saveShow(show('s1', { tsunaguPodcastId: 7, episodes: [ep('stuck', { tsunaguSyncPending: true })] }));
		expect((await retryTsunaguPending('s1')).synced).toBe(1);
		expect((await getShow('s1'))?.episodes[0].tsunaguEpisodeId).toBe(55);
	});

	test('送れないままなら、定期の送り直しが運営に知らせる。同じ番組の公開時の知らせは 6 時間に 1 回', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7 }));
		fail.push({ re: /^POST \/episodes$/, status: 500, times: 99 });
		await publish('s1');
		await publish('s1');
		expect(slack.filter((t) => t.includes('送れませんでした'))).toHaveLength(1);
		const req = { request: new Request('https://example.test/c', { headers: { authorization: 'Bearer cron-secret' } }), url: new URL('https://example.test/c') } as never;
		const out = await (await cronGET(req)).json();
		expect(out.results[0]).toMatchObject({ slug: 's1', synced: 0, failed: true });
		expect(slack.at(-1)).toContain('まだ送れていない番組');
	});
});

describe('文字起こしの取り込み', () => {
	const VTT = 'https://blob.example.test/transcript/t.vtt';

	test('回は送れたが文字起こしを取り込めていない時は、印を付けて知らせ、送り直しで取り込み直す', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7 }));
		hasTranscript = false;
		await publish('s1', { transcriptURL: VTT });
		let s = await getShow('s1');
		expect(s?.episodes[0]).toMatchObject({ tsunaguEpisodeId: 100, tsunaguTranscriptPending: true });
		expect(slack[0]).toContain('文字起こしを取り込めませんでした');
		expect(needsTsunaguRetry(s!)).toBe(true);
		sent = [];
		hasTranscript = true;
		await retryTsunaguPending('s1');
		expect((posts(/^POST \/episodes\/100$/)[0].form as URLSearchParams).get('transcript_url')).toBe(VTT);
		s = await getShow('s1');
		expect(s?.episodes[0].tsunaguTranscriptPending).toBeUndefined();
		expect(needsTsunaguRetry(s!)).toBe(false);
	});

	test('取り込めていれば印を付けない。古い Castopod(結果を返さない)でも付けない。文字起こしの無い回にも付けない', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7 }));
		hasTranscript = true;
		await publish('s1', { transcriptURL: VTT });
		hasTranscript = undefined;
		await publish('s1', { transcriptURL: VTT });
		hasTranscript = false;
		await publish('s1');
		expect((await getShow('s1'))?.episodes.every((e) => !e.tsunaguTranscriptPending)).toBe(true);
		expect(slack).toHaveLength(0);
	});

	test('取り込み直しも上限の回数でやめる', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7, episodes: [ep('e1', { tsunaguEpisodeId: 31, transcriptURL: VTT, tsunaguTranscriptPending: true })] }));
		hasTranscript = false;
		for (let i = 0; i < TSUNAGU_SYNC_MAX_ATTEMPTS + 2; i++) await retryTsunaguPending('s1');
		expect(posts(/^POST \/episodes\/31$/)).toHaveLength(TSUNAGU_SYNC_MAX_ATTEMPTS);
		expect(slack.filter((t) => t.includes('取り込み直しをやめます'))).toHaveLength(1);
	});
});

describe('音量を整える指定', () => {
	test('既定で normalize_loudness=yes を送る。TSUNAGU_NORMALIZE_LOUDNESS=0 の時だけ送らない', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7 }));
		await publish('s1');
		expect((posts(/^POST \/episodes$/)[0].form as URLSearchParams).get('normalize_loudness')).toBe('yes');
		env.TSUNAGU_NORMALIZE_LOUDNESS = '0';
		await publish('s1', { title: '次の回' });
		expect((posts(/^POST \/episodes$/)[1].form as URLSearchParams).has('normalize_loudness')).toBe(false);
		delete env.TSUNAGU_NORMALIZE_LOUDNESS;
	});
});

describe('RSS から取り込んだ番組の回の ID', () => {
	test('Humming Studio の ID(UUID)はそのまま slug にする。URL などの ID は、ID から決まる短い名前にする', () => {
		const uuid = '1a039e8f-bbfb-4b66-83e8-dcb7fa5fd458';
		expect(tsunaguEpisodeSlug(uuid)).toBe(uuid);
		const guid = 'https://anchor.fm/s/abc/podcast/play/12345/https%3A%2F%2Fexample.com%2Fa.mp3?x=1';
		const slug = tsunaguEpisodeSlug(guid);
		expect(slug).toMatch(/^ep-[0-9a-f]{32}$/);
		expect(tsunaguEpisodeSlug(guid)).toBe(slug); // 同じ ID なら毎回同じ(409 からの復旧・削除で同じ回を指す)
		expect(tsunaguEpisodeSlug('x'.repeat(200))).toMatch(/^ep-/);
	});

	test('作成では slug を安全な名前に、GUID は元の ID のままで送る。削除も同じ slug で確かめる', async () => {
		const guid = 'https://example.com/feed/episode?id=42';
		await saveShow(show('s1', { tsunaguPodcastId: 7, episodes: [ep(guid, { tsunaguSyncPending: true })] }));
		await retryTsunaguPending('s1');
		const create = posts(/^POST \/episodes$/)[0].form as URLSearchParams;
		expect(create.get('slug')).toBe(tsunaguEpisodeSlug(guid));
		expect(create.get('guid')).toBe(guid);
		const id = (await getShow('s1'))!.episodes[0].tsunaguEpisodeId!;
		await call(episodeDELETE as never, 'DELETE', `/api/v1/shows/s1/episodes/x`, { slug: 's1', id: guid });
		expect((posts(new RegExp(`^POST /episodes/${id}/delete$`))[0].form as URLSearchParams).get('slug')).toBe(tsunaguEpisodeSlug(guid));
	});
});

describe('「ラジオ経済で番組を紹介」をオフにした番組', () => {
	test('フィードの正本が既に Castopod にある番組は、オフでも新しい回を送る(送らないと配信先に出ない)', async () => {
		await saveShow(show('s1', { radioKeizaiOptIn: false, tsunaguPodcastId: 7, tsunaguPodcastHandle: 'my_show', tsunaguFeedMigratedAt: '2026-12-01T00:00:00.000Z' }));
		expect((await publish('s1')).status).toBe(201);
		expect(posts(/^POST \/episodes$/)).toHaveLength(1);
		expect((await getShow('s1'))?.episodes[0]).toMatchObject({ tsunaguEpisodeId: 100 });
	});

	test('オフで、自前のフィードで配信している番組は送らない(Castopod に番組も作らない)', async () => {
		await saveShow(show('own', { radioKeizaiOptIn: false }));
		await saveShow(show('linked', { radioKeizaiOptIn: false, tsunaguPodcastId: 7 })); // 番組はあるが、正本はまだ自前
		await publish('own');
		await publish('linked');
		expect(sent).toHaveLength(0);
		expect((await getShow('own'))?.episodes[0].tsunaguSyncPending).toBeUndefined();
	});

	test('オフでも、正本が Castopod の番組で送れなかった回は送り直しの対象にする', async () => {
		const s = show('s1', { radioKeizaiOptIn: false, tsunaguPodcastId: 7, tsunaguPodcastHandle: 'my_show', tsunaguFeedMigratedAt: '2026-12-01T00:00:00.000Z', episodes: [ep('f1', { tsunaguSyncPending: true })] });
		await saveShow(s);
		expect(needsTsunaguRetry(s)).toBe(true);
		expect((await retryTsunaguPending('s1')).synced).toBe(1);
	});
});

describe('何度送っても通らない回', () => {
	test('上限の回数で自動の送り直しをやめ、運営に 1 回知らせる。後ろの回は止めない', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7, episodes: [
			ep('bad', { tsunaguSyncPending: true, pubDate: '2026-12-01T00:00:00.000Z' }),
			ep('good', { tsunaguSyncPending: true, pubDate: '2026-12-02T00:00:00.000Z' })
		] }));
		const real = fakeFetch;
		vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const body = init?.body as URLSearchParams | undefined;
			if (String(input).endsWith('/episodes') && body?.get?.('slug') === 'bad') return new Response('audio not found', { status: 400 });
			return real(input, init);
		}));
		const first = await retryTsunaguPending('s1');
		expect(first).toMatchObject({ synced: 1, remaining: 1, gaveUp: 0 }); // good は送れた
		for (let i = 1; i < TSUNAGU_SYNC_MAX_ATTEMPTS; i++) await retryTsunaguPending('s1');
		const s = await getShow('s1');
		expect(s?.episodes.find((e) => e.id === 'bad')).toMatchObject({ tsunaguSyncPending: true, tsunaguSyncAttempts: TSUNAGU_SYNC_MAX_ATTEMPTS });
		expect(slack.filter((t) => t.includes('自動の送り直しをやめます'))).toHaveLength(1);
		expect(needsTsunaguRetry(s!)).toBe(false); // もう定期の対象にしない(毎日知らせ続けない)
		const before = sent.length;
		await retryTsunaguPending('s1');
		expect(posts(/^POST \/episodes$/).length).toBe(sent.slice(0, before).filter((x) => x.method === 'POST' && x.path === '/episodes').length);
	});
});

describe('回の削除・編集', () => {
	test('送った結果を受け取れていなかった回(印だけあって ID が無い)を消す時は、Castopod で探して消す', async () => {
		leftover = { e1: 77 };
		await saveShow(show('s1', { tsunaguPodcastId: 7, episodes: [ep('e1', { tsunaguSyncPending: true, external: true })] }));
		await call(episodeDELETE as never, 'DELETE', '/api/v1/shows/s1/episodes/e1', { slug: 's1', id: 'e1' });
		expect(posts(/^POST \/episodes\/77\/delete$/)).toHaveLength(1);
		expect((await getShow('s1'))?.tsunaguPendingDeletes).toBeUndefined();
	});

	test('Castopod から消せなかった回は控えて、送り直しで消せるまで試す', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7, episodes: [ep('e1', { tsunaguEpisodeId: 31, external: true })] }));
		fail.push({ re: /^POST \/episodes\/31\/delete$/, status: 500, times: 1 });
		const res = await call(episodeDELETE as never, 'DELETE', '/api/v1/shows/s1/episodes/e1', { slug: 's1', id: 'e1' });
		expect(res.status).toBe(200);
		let s = await getShow('s1');
		expect(s?.episodes).toHaveLength(0);
		expect(s?.tsunaguPendingDeletes).toEqual([{ tsunaguEpisodeId: 31, episodeId: 'e1' }]);
		// 番組を消す時にも、消せていない回を一緒に消しに行く
		expect(planShowRemoval(s!).tsunaguEpisodes).toEqual([{ episodeId: 'e1', tsunaguEpisodeId: 31 }]);
		expect(slack[0]).toContain('消せませんでした');
		expect(needsTsunaguRetry(s!)).toBe(true);
		await retryTsunaguPending('s1');
		s = await getShow('s1');
		expect(s?.tsunaguPendingDeletes).toBeUndefined();
		expect(posts(/^POST \/episodes\/31\/delete$/)).toHaveLength(2);
	});

	test('公開後に説明を空にしても、Castopod には題名を入れて送る(空は受け付けられない)', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7, episodes: [ep('e1', { tsunaguEpisodeId: 31 })] }));
		await call(episodePATCH as never, 'PATCH', '/api/v1/shows/s1/episodes/e1', { slug: 's1', id: 'e1' }, { notes: '' });
		const f = posts(/^POST \/episodes\/31$/)[0].form as URLSearchParams;
		expect(f).toBeInstanceOf(URLSearchParams); // multipart で送らない(日本語の長い値の後ろを読み落とす不具合を避ける)
		expect(f.get('description')).toBe('回 e1');
	});
});

describe('番組の設定(カテゴリ・言語・露骨な表現の有無)', () => {
	const patch = (body: unknown) => call(showPATCH as never, 'PATCH', '/api/v1/shows/s1', { slug: 's1' }, body);
	const admin = (body: unknown) =>
		adminPOST({ request: new Request('https://example.test/api/v1/admin/tsunagu', { method: 'POST', headers: { authorization: 'Bearer admin-secret', 'content-type': 'application/json' }, body: JSON.stringify(body) }) });

	test('変えた時だけ Castopod に送る(変えていない保存では、link 済みの番組の設定を上書きしない)', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7 }));
		await patch({ title: '題名だけ', category: 'Society & Culture' });
		expect(sent.every((s) => !(s.form as FormData)?.has('category'))).toBe(true);
		sent = [];
		await patch({ category: 'Education', explicit: true });
		const f = posts(/^POST \/podcasts\/7$/)[0].form as FormData;
		expect([f.get('category'), f.get('language'), f.get('explicit')]).toEqual(['Education', null, 'yes']);
	});

	test('変えていない項目は送らない(link 済みの番組で言語だけ変えても、運営が Castopod で決めたカテゴリを上書きしない)', async () => {
		// RSS インポートの写しは category が既定値のまま(Castopod 側の本当のカテゴリとは違う)
		await saveShow(show('s1', { tsunaguPodcastId: 7, category: 'Society & Culture' }));
		await patch({ language: 'en' });
		const f = posts(/^POST \/podcasts\/7$/)[0].form as FormData;
		expect([...f.keys()].sort()).toEqual(['language', 'updated_by']);
	});

	test('送れなかったら印を立て、保存は成功させる。次の送り直しで送る', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7 }));
		fail.push({ re: /^POST \/podcasts\/7$/, status: 500, times: 1 });
		expect((await patch({ language: 'en' })).status).toBe(200);
		expect((await getShow('s1'))?.tsunaguMetaPending).toEqual(['language']);
		expect(slack).toHaveLength(1);
		sent = [];
		await retryTsunaguPending('s1');
		expect((await getShow('s1'))?.tsunaguMetaPending).toBeUndefined();
		expect([...(posts(/^POST \/podcasts\/7$/)[0].form as FormData).keys()].sort()).toEqual(['language', 'updated_by']); // 送れなかった項目だけ
	});

	test('運営用 API の syncMeta は、slug と送る項目を指定して送り直す(項目の指定が無ければ 400)', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7, category: 'Comedy' }));
		expect(await (await admin({ action: 'syncMeta', slug: 's1', fields: ['category', 'explicit'] })).json()).toEqual({ slug: 's1', sent: { category: 'Comedy', explicit: false } });
		const f = posts(/^POST \/podcasts\/7$/)[0].form as FormData;
		expect([f.get('category'), f.get('language'), f.get('explicit')]).toEqual(['Comedy', null, 'no']);
		await expect(admin({ action: 'syncMeta', slug: 's1' })).rejects.toMatchObject({ status: 400 });
		await expect(admin({ action: 'syncMeta', slug: 's1', fields: ['title'] })).rejects.toMatchObject({ status: 400 });
	});

	test('運営用 API の syncNotes は、送信済みの回の説明文を改行を保つ形で送り直す', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7, episodes: [
			ep('e1', { tsunaguEpisodeId: 31, notes: '00:00:02 a\n00:00:29 b\n00:01:42 c' }),
			ep('e2', { notes: 'まだ送っていない回' })
		] }));
		expect((await (await admin({ action: 'syncNotes', slug: 's1' })).json()).results).toEqual([{ episodeId: 'e1', ok: true }]);
		const sentForm = posts(/^POST \/episodes\/31$/)[0].form as URLSearchParams;
		expect(sentForm.get('description')).toBe('00:00:02 a  \n00:00:29 b  \n00:01:42 c');
	});

	test('運営用 API の syncChapters は、送信済みでチャプターのある回にだけ URL を付ける(説明文は送らない)', async () => {
		const chapters = [{ start: 0, title: 'a' }, { start: 60, title: 'b' }, { start: 120, title: 'c' }];
		await saveShow(show('s1', { tsunaguPodcastId: 7, episodes: [ep('e1', { tsunaguEpisodeId: 31, chapters }), ep('e2', { tsunaguEpisodeId: 32 }), ep('e3', { chapters })] }));
		expect((await (await admin({ action: 'syncChapters', slug: 's1' })).json()).results).toEqual([{ episodeId: 'e1', ok: true }]);
		const f = posts(/^POST \/episodes\/31$/)[0].form as URLSearchParams;
		expect(f.get('chapters_remote_url')).toBe('https://humming-studio.com/feed/s1/chapters/e1.json');
		expect(f.has('description')).toBe(false);
	});
});

// 2026-12-18: 公開に 2 分ほどかかり(音量の調整)、アプリが 60 秒で「公開できませんでした」と出した。
// 押し直すたびに同じ回が増え、消した回のうち「Castopod がまだ作っている最中だった回」が配信先にだけ残った
describe('公開に時間がかかる時(押し直し・作成中の削除)', () => {
	const until = async (ok: () => Promise<boolean>) => {
		for (let i = 0; i < 200; i++) {
			if (await ok()) return;
			await new Promise((r) => setTimeout(r, 10));
		}
		throw new Error('待っても条件を満たさなかった');
	};

	test('Castopod の作成を待たずに応答を返し、作成は応答の後に終える', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7, tsunaguPodcastHandle: 'my_show' }));
		env.PUBLISH_RESPOND_WITHIN_MS = '30';
		let release = () => {};
		whileCreating = () => new Promise<void>((r) => (release = r));

		const res = await publish('s1');
		expect(res.status).toBe(201);
		const body = await res.json();
		expect(body.episode.tsunaguSyncPending).toBe(true);
		expect(body.episode.tsunaguEpisodeId).toBeUndefined();

		release();
		await until(async () => Boolean((await getShow('s1'))!.episodes[0].tsunaguEpisodeId));
		const saved = (await getShow('s1'))!.episodes[0];
		expect(saved.tsunaguEpisodeId).toBe(100);
		expect(saved.tsunaguSyncPending).toBeUndefined();
	});

	test('同じ回をもう一度公開しても増えない(前の回を返し、Castopod にも 1 回しか作らない)', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7, tsunaguPodcastHandle: 'my_show' }));
		const first = await (await publish('s1')).json();
		const again = await publish('s1', { audioURL: 'https://blob.example.test/audio/retry.m4a' });
		expect(again.status).toBe(200);
		const body = await again.json();
		expect(body.duplicate).toBe(true);
		expect(body.episode.id).toBe(first.episode.id);
		expect((await getShow('s1'))!.episodes).toHaveLength(1);
		expect(posts(/^POST \/episodes$/)).toHaveLength(1);
	});

	test('題名や長さが違えば別の回として公開する', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7, tsunaguPodcastHandle: 'my_show' }));
		await publish('s1');
		expect((await publish('s1', { title: '次の回' })).status).toBe(201);
		expect((await publish('s1', { durationSec: 90 })).status).toBe(201);
		expect((await getShow('s1'))!.episodes).toHaveLength(3);
	});

	test('30 分より前に公開した同じ内容の回は、押し直しとみなさない', async () => {
		const old = new Date(Date.now() - 31 * 60_000).toISOString();
		await saveShow(show('s1', { tsunaguPodcastId: 7, tsunaguPodcastHandle: 'my_show', episodes: [ep('e1', { title: '新しい回', bytes: 1000, durationSec: 60, pubDate: old, tsunaguEpisodeId: 50 })] }));
		expect((await publish('s1')).status).toBe(201);
		expect((await getShow('s1'))!.episodes).toHaveLength(2);
	});

	test('Castopod が作っている最中に消した回は、作り終えた後に Castopod からも消す', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7, tsunaguPodcastHandle: 'my_show' }));
		whileCreating = async () => {
			whileCreating = undefined;
			const id = (await getShow('s1'))!.episodes[0].id;
			const res = await call(episodeDELETE as never, 'DELETE', `/api/v1/shows/s1/episodes/${id}`, { slug: 's1', id });
			expect(res.status).toBeLessThan(300);
		};
		await publish('s1');
		expect((await getShow('s1'))!.episodes).toHaveLength(0);
		expect(posts(/^POST \/episodes\/100\/delete$/)).toHaveLength(1);
	});

	test('Castopod が作っている最中に書き換えたショーノートは、作り終えた後に届ける', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7, tsunaguPodcastHandle: 'my_show' }));
		whileCreating = async () => {
			whileCreating = undefined;
			const id = (await getShow('s1'))!.episodes[0].id;
			await call(episodePATCH as never, 'PATCH', `/api/v1/shows/s1/episodes/${id}`, { slug: 's1', id }, { notes: '書き換えたノート' });
		};
		await publish('s1');
		const updates = posts(/^POST \/episodes\/100$/);
		expect(updates).toHaveLength(1);
		expect(String((updates[0].form as URLSearchParams).get('description'))).toContain('書き換えたノート');
	});
});

// 2026-12-20: 利用者の操作を一手ずつ分解して見つけた穴
describe('操作を分解して見つけた穴(2026-12-20)', () => {
	const BLOB = 'https://store.public.blob.vercel-storage.com';

	test('説明文の改行は、行末に空白 2 つを足して配信先でも改行のまま出す(空行と 1 行の文はそのまま)', () => {
		expect(keepLineBreaks('概要です。\n\n00:00:02 番組紹介\n00:00:29 話題\n00:01:42 まとめ')).toBe(
			'概要です。\n\n00:00:02 番組紹介  \n00:00:29 話題  \n00:01:42 まとめ'
		);
		expect(keepLineBreaks('1 行だけ')).toBe('1 行だけ');
		expect(keepLineBreaks('a  \nb\r\nc')).toBe('a  \nb  \nc');
	});

	test('公開で送る説明文は、アプリが書いたチャプターの一覧の改行を保つ', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7, tsunaguPodcastHandle: 'my_show' }));
		await publish('s1', { notes: '概要\n\n00:00:02 a\n00:00:29 b\n00:01:42 c' });
		const form = posts(/^POST \/episodes$/)[0].form as URLSearchParams;
		expect(form.get('description')).toBe('概要\n\n00:00:02 a  \n00:00:29 b  \n00:01:42 c');
	});

	test('回を作っている最中に番組ごと消されたら、作り終えた回を Castopod から消す', async () => {
		await saveShow(show('s1', { tsunaguPodcastId: 7, tsunaguPodcastHandle: 'my_show' }));
		whileCreating = async () => {
			whileCreating = undefined;
			await testDb().query("DELETE FROM shows WHERE slug = 's1'");
		};
		await publish('s1');
		expect(posts(/^POST \/episodes\/100\/delete$/)).toHaveLength(1);
	});

	test('他の番組が使っている音声の URL では公開できない(消す時に他人の音声が消えるのを防ぐ)', async () => {
		const theirs = `${BLOB}/audio/theirs.m4a`;
		await saveShow(show('victim', { ownerSub: 'someone', episodes: [ep('v1', { audioURL: theirs })] }));
		await saveShow(show('s1', { radioKeizaiOptIn: false }));
		const res = await publish('s1', { audioURL: theirs }).catch((e) => e);
		expect(res.status).toBe(409);
		expect((await getShow('s1'))!.episodes).toHaveLength(0);
	});

	test('同じ URL での押し直しは通し、前の回を返す', async () => {
		const mine = `${BLOB}/audio/mine.m4a`;
		await saveShow(show('s1', { radioKeizaiOptIn: false }));
		expect((await publish('s1', { audioURL: mine })).status).toBe(201);
		const again = await publish('s1', { audioURL: mine });
		expect(again.status).toBe(200);
		expect((await getShow('s1'))!.episodes).toHaveLength(1);
	});

	test('回を消す時、他の番組がまだ使っている音声は消さない', async () => {
		const shared = `${BLOB}/audio/shared.m4a`;
		await saveShow(show('victim', { ownerSub: 'someone', episodes: [ep('v1', { audioURL: shared })] }));
		await saveShow(show('s1', { radioKeizaiOptIn: false, episodes: [ep('e1', { audioURL: shared }), ep('e2', { audioURL: `${BLOB}/audio/own.m4a` })] }));
		deleted.length = 0;
		await call(episodeDELETE as never, 'DELETE', '/api/v1/shows/s1/episodes/e1', { slug: 's1', id: 'e1' });
		await call(episodeDELETE as never, 'DELETE', '/api/v1/shows/s1/episodes/e2', { slug: 's1', id: 'e2' });
		expect(deleted).toEqual([`${BLOB}/audio/own.m4a`]);
	});
});
