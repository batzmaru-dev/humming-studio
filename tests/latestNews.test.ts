// トップページの「最新情報」の最新化(/api/v1/news/latest と、ブラウザ側の差し替え)の確認。
// Notion は fetch の差し替え、鍵はダミーの値。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { env } from '$env/dynamic/private';
import { fetchNews, getNews, NewsUnavailableError } from '$lib/server/cms';
import { fetchLatestNews, parseLatestNews, type LatestNewsItem } from '$lib/latestNews';
import { FAILURE_HOLD_MS, LAST_GOOD_MAX_AGE_MS, resetLatestNewsState } from '$lib/server/latestNews';
import * as api from '../src/routes/api/v1/news/latest/+server';
import { load as topLoad } from '../src/routes/+page.server';

function notionPage(id: string, title: string, slug: string, date: string) {
	return {
		id,
		created_time: '2026-11-01T00:00:00.000Z',
		properties: {
			Title: { title: [{ plain_text: title }] },
			Status: { select: { name: 'Published' } },
			Category: { select: { name: 'お知らせ' } },
			PublishedAt: { date: { start: date } },
			Eyecatch: { url: 'https://example.com/e.png' },
			Slug: { rich_text: [{ plain_text: slug }] }
		}
	};
}
const PAGES = [
	notionPage('p-3', '新機能のお知らせ', 'new-feature', '2026-12-03'),
	notionPage('p-2', 'メンテナンス', 'maintenance', '2026-11-20'),
	notionPage('p-1', 'リリース', 'release', '2026-11-01')
];
const ITEMS: LatestNewsItem[] = [
	{ id: 'p-3', title: '新機能のお知らせ', slug: 'new-feature', date: '2026-12-03' },
	{ id: 'p-2', title: 'メンテナンス', slug: 'maintenance', date: '2026-11-20' },
	{ id: 'p-1', title: 'リリース', slug: 'release', date: '2026-11-01' }
];

function stubNotion(handler: (init?: RequestInit) => Response | Promise<Response>) {
	const calls: { url: string; init?: RequestInit }[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string, init?: RequestInit) => {
			calls.push({ url: String(url), init });
			return handler(init);
		})
	);
	return calls;
}
const notionOk = () => new Response(JSON.stringify({ results: PAGES }), { status: 200 });

beforeEach(() => {
	resetLatestNewsState();
	env.NOTION_API_KEY = 'test-secret';
	env.NOTION_BLOG_DATABASE_ID = 'db-test';
});
afterEach(() => {
	env.NOTION_API_KEY = undefined;
	env.NOTION_BLOG_DATABASE_ID = undefined;
	vi.unstubAllGlobals();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('cms: fetchNews / getNews', () => {
	test('正常時は新しい順の一覧。3 件を頼む', async () => {
		const calls = stubNotion(notionOk);
		const news = await fetchNews(3);
		expect(news.map((n) => n.slug)).toEqual(['new-feature', 'maintenance', 'release']);
		expect(JSON.parse(String(calls[0].init?.body)).page_size).toBe(3);
		expect(calls[0].url).toBe('https://api.notion.com/v1/databases/db-test/query');
	});

	test('失敗は投げて区別する(鍵なし・500・届かない)', async () => {
		env.NOTION_API_KEY = undefined;
		await expect(fetchNews(3)).rejects.toMatchObject({ reason: 'unconfigured' });
		env.NOTION_API_KEY = 'test-secret';
		stubNotion(() => new Response('boom', { status: 500 }));
		await expect(fetchNews(3)).rejects.toBeInstanceOf(NewsUnavailableError);
		stubNotion(() => {
			throw new DOMException('timeout', 'TimeoutError');
		});
		await expect(fetchNews(3)).rejects.toMatchObject({ reason: 'upstream' });
	});

	test('getNews(/news 用)は今までどおり失敗を空の一覧にする', async () => {
		stubNotion(() => new Response('boom', { status: 502 }));
		expect(await getNews()).toEqual([]);
		env.NOTION_API_KEY = undefined;
		expect(await getNews()).toEqual([]);
	});
});

describe('GET /api/v1/news/latest', () => {
	test('正常時は 200 { items } で、CDN にだけ 5 分持たせる(ブラウザには持たせない)', async () => {
		const calls = stubNotion(notionOk);
		const res = await api.GET();
		expect(res.status).toBe(200);
		const cc = res.headers.get('cache-control') ?? '';
		expect(cc).toMatch(/s-maxage=300/);
		expect(cc).toMatch(/max-age=0/);
		expect(cc).toMatch(/stale-if-error=/);
		expect(cc).not.toMatch(/private|no-store|no-cache/);
		expect(await res.json()).toEqual({ items: ITEMS });
		// Notion を時間で打ち切る指定がある
		expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
	});

	test('本文・アイキャッチ・カテゴリは載せない', async () => {
		stubNotion(notionOk);
		const text = await (await api.GET()).text();
		expect(text).not.toMatch(/eyecatch|category|body/);
	});

	test('0 件(全部取り下げた)は 200 の空一覧としてキャッシュしてよい', async () => {
		stubNotion(() => new Response(JSON.stringify({ results: [] }), { status: 200 }));
		const res = await api.GET();
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ items: [] });
	});

	for (const [name, setup] of [
		[
			'鍵が無い',
			() => {
				env.NOTION_API_KEY = undefined;
				return stubNotion(notionOk);
			}
		],
		['Notion が 500', () => stubNotion(() => new Response('boom', { status: 500 }))],
		['Notion が 429', () => stubNotion(() => new Response('slow down', { status: 429 }))],
		[
			'Notion が時間切れ',
			() =>
				stubNotion(() => {
					throw new DOMException('timeout', 'TimeoutError');
				})
		],
		['Notion の応答が壊れている', () => stubNotion(() => new Response('<html>', { status: 200 }))]
	] as const) {
		test(`${name}なら 503 で、キャッシュさせない(空の一覧を返さない)`, async () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			setup();
			const res = await api.GET();
			expect(res.status).toBe(503);
			expect(res.headers.get('cache-control')).toBe('no-store');
			expect(await res.json()).toEqual({ code: 'news_unavailable' });
			warn.mockRestore();
		});
	}
});

describe('トップページの焼き込み(ビルド時の load)', () => {
	test('正常時は 3 件を、表示に要る項目だけで焼き込む', async () => {
		stubNotion(notionOk);
		const data = (await topLoad({} as never)) as { news: LatestNewsItem[] };
		expect(data.news).toEqual(ITEMS);
	});
	test('Notion が失敗してもビルドは落ちない(空で焼き込み、表示後の最新化に任せる)', async () => {
		stubNotion(() => new Response('boom', { status: 500 }));
		const data = (await topLoad({} as never)) as { news: LatestNewsItem[] };
		expect(data.news).toEqual([]);
	});
});

describe('ブラウザ側の差し替え fetchLatestNews', () => {
	const baked = ITEMS.slice(1);
	const ok = (body: unknown) => async () => new Response(JSON.stringify(body), { status: 200 });

	test('新しい記事があれば差し替える一覧を返す', async () => {
		const f = vi.fn(ok({ items: ITEMS }));
		expect(await fetchLatestNews(baked, f as unknown as typeof fetch)).toEqual(ITEMS);
		expect((f.mock.calls[0] as unknown[])[0]).toBe('/api/v1/news/latest');
	});

	test('取り下げ(0 件)も反映する', async () => {
		expect(await fetchLatestNews(baked, ok({ items: [] }) as unknown as typeof fetch)).toEqual([]);
	});

	test('同じ内容なら差し替えない(null)', async () => {
		expect(await fetchLatestNews(ITEMS, ok({ items: ITEMS }) as unknown as typeof fetch)).toBeNull();
	});

	test('503・ネットワーク失敗・形の違う応答では焼き込みのまま(null)', async () => {
		const f503 = async () => new Response(JSON.stringify({ code: 'news_unavailable' }), { status: 503 });
		const fThrow = async () => {
			throw new TypeError('Failed to fetch');
		};
		const fHtml = async () => new Response('<html>', { status: 200 });
		const fBadShape = ok({ items: [{ id: 1 }] });
		const fTooMany = ok({ items: [...ITEMS, ITEMS[0]] });
		for (const f of [f503, fThrow, fHtml, fBadShape, fTooMany]) {
			expect(await fetchLatestNews(baked, f as unknown as typeof fetch)).toBeNull();
		}
	});

	test('parseLatestNews は余計な項目を落とす', () => {
		expect(parseLatestNews({ items: [{ ...ITEMS[0], body: '<p>x</p>' }] })).toEqual([ITEMS[0]]);
		expect(parseLatestNews(null)).toBeNull();
	});
});

describe('GET /api/v1/news/latest: Notion 失敗時に呼び出しを増やさない', () => {
	const warnOff = () => vi.spyOn(console, 'warn').mockImplementation(() => {});
	// Date だけを進める(AbortSignal.timeout などのタイマーは本物のまま)
	const fakeNow = (t: number) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(t);
	};
	const T0 = Date.parse('2026-12-03T00:00:00Z');

	test('一度成功した後に失敗したら、最後の正常な一覧を 200 で返し、CDN には 60 秒だけ持たせる', async () => {
		warnOff();
		fakeNow(T0);
		stubNotion(notionOk);
		expect((await api.GET()).status).toBe(200);
		vi.setSystemTime(T0 + 10 * 60_000);
		const calls = stubNotion(() => new Response('boom', { status: 503 }));
		const res = await api.GET();
		expect(calls).toHaveLength(1);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ items: ITEMS });
		const cc = res.headers.get('cache-control') ?? '';
		expect(cc).toMatch(/s-maxage=60(?!\d)/);
		expect(cc).not.toMatch(/stale-if-error|stale-while-revalidate|no-store/);
	});

	test('最後の正常な一覧が 1 日より古ければ返さない(503)', async () => {
		warnOff();
		fakeNow(T0);
		stubNotion(notionOk);
		await api.GET();
		vi.setSystemTime(T0 + LAST_GOOD_MAX_AGE_MS + 1);
		stubNotion(() => new Response('boom', { status: 500 }));
		expect((await api.GET()).status).toBe(503);
	});

	test('失敗から 30 秒は Notion を呼ばずにすぐ 503。過ぎたら 1 回だけ取り直す', async () => {
		const warn = warnOff();
		fakeNow(T0);
		const calls = stubNotion(() => new Response('slow down', { status: 429 }));
		expect((await api.GET()).status).toBe(503);
		vi.setSystemTime(T0 + FAILURE_HOLD_MS - 1);
		for (let i = 0; i < 5; i++) expect((await api.GET()).status).toBe(503);
		expect(calls).toHaveLength(1);
		expect(warn).toHaveBeenCalledTimes(1);
		vi.setSystemTime(T0 + FAILURE_HOLD_MS);
		expect((await api.GET()).status).toBe(503);
		expect(calls).toHaveLength(2);
	});

	test('失敗を持っている間に Notion が直れば、30 秒後の取り直しで正常に戻る', async () => {
		warnOff();
		fakeNow(T0);
		stubNotion(() => new Response('boom', { status: 500 }));
		await api.GET();
		vi.setSystemTime(T0 + FAILURE_HOLD_MS);
		stubNotion(notionOk);
		const res = await api.GET();
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toMatch(/s-maxage=300/);
	});

	test('同時に来たリクエストは 1 回の Notion 呼び出しを待ち合わせる', async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const calls = stubNotion(async () => {
			await gate;
			return notionOk();
		});
		const pending = [api.GET(), api.GET(), api.GET()];
		release();
		const results = await Promise.all(pending);
		expect(calls).toHaveLength(1);
		expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
	});
});

describe('Notion が応答しない時に本当に打ち切る(ローカルの HTTP サーバーで確認)', () => {
	let server: Server | null = null;
	afterEach(async () => {
		server?.closeAllConnections();
		await new Promise((r) => server?.close(() => r(null)) ?? r(null));
		server = null;
	});

	// api.notion.com 宛ての fetch を、応答を止めるローカルサーバーへ向け直す(本物の fetch と AbortSignal を使う)
	async function stallingNotion(mode: 'headers' | 'body') {
		server = createServer((_req, res) => {
			if (mode === 'body') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.write('{"results":[');
			}
			// どちらも end しない
		});
		await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
		const { port } = server.address() as AddressInfo;
		const realFetch = globalThis.fetch;
		vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
			realFetch(String(url).replace('https://api.notion.com', `http://127.0.0.1:${port}`), init)
		);
	}

	for (const mode of ['headers', 'body'] as const) {
		test(`${mode === 'headers' ? '応答ヘッダーが来ない' : '本文が途中で止まる'}時も timeoutMs で打ち切る`, async () => {
			await stallingNotion(mode);
			const started = Date.now();
			await expect(fetchNews(3, { timeoutMs: 300 })).rejects.toMatchObject({ reason: 'upstream' });
			expect(Date.now() - started).toBeLessThan(3000);
		});
	}
});

describe('ブラウザ側の差し替え: 焼き込みが空の時', () => {
	test('焼き込みが空で最新が 3 件なら差し替える(欄が現れる)', async () => {
		const f = async () => new Response(JSON.stringify({ items: ITEMS }), { status: 200 });
		expect(await fetchLatestNews([], f as unknown as typeof fetch)).toEqual(ITEMS);
	});
	test('焼き込みも最新も空なら差し替えない', async () => {
		const f = async () => new Response(JSON.stringify({ items: [] }), { status: 200 });
		expect(await fetchLatestNews([], f as unknown as typeof fetch)).toBeNull();
	});
});
