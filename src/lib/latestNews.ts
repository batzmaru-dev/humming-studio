// トップページの「最新情報」(3 件)の形と、表示後の差し替えの決まり。
// トップページはビルド時に作る(その時点のお知らせを焼き込む)。表示後にブラウザが
// /api/v1/news/latest を引き、内容が変わっていれば差し替える。取れなければ焼き込みのまま。

export const LATEST_NEWS_LIMIT = 3;
export const LATEST_NEWS_PATH = '/api/v1/news/latest';

export interface LatestNewsItem {
	id: string;
	title: string;
	slug: string;
	date: string;
}

/** 表示に要る項目だけにする(本文・アイキャッチは載せない) */
export function toLatestNewsItem(n: LatestNewsItem): LatestNewsItem {
	return { id: n.id, title: n.title, slug: n.slug, date: n.date };
}

function isItem(v: unknown): v is LatestNewsItem {
	if (!v || typeof v !== 'object') return false;
	const o = v as Record<string, unknown>;
	return (
		typeof o.id === 'string' &&
		typeof o.title === 'string' &&
		typeof o.slug === 'string' &&
		typeof o.date === 'string'
	);
}

/** API の本文を確かめる。形が違えば null(= 差し替えない) */
export function parseLatestNews(body: unknown): LatestNewsItem[] | null {
	if (!body || typeof body !== 'object') return null;
	const items = (body as { items?: unknown }).items;
	if (!Array.isArray(items) || items.length > LATEST_NEWS_LIMIT || !items.every(isItem)) return null;
	return items.map(toLatestNewsItem);
}

export function sameNews(a: LatestNewsItem[], b: LatestNewsItem[]): boolean {
	return JSON.stringify(a.map(toLatestNewsItem)) === JSON.stringify(b.map(toLatestNewsItem));
}

/**
 * 最新のお知らせを引く。差し替えるべき新しい一覧を返し、変わっていない・取れなかった時は null
 * (呼び手は焼き込みの一覧をそのまま出し続ける)。投げない。
 */
export async function fetchLatestNews(
	current: LatestNewsItem[],
	fetchFn: typeof fetch = fetch,
	timeoutMs = 8000
): Promise<LatestNewsItem[] | null> {
	try {
		const res = await fetchFn(LATEST_NEWS_PATH, {
			headers: { accept: 'application/json' },
			signal: AbortSignal.timeout(timeoutMs)
		});
		if (!res.ok) return null;
		const next = parseLatestNews(await res.json());
		if (!next || sameNews(current, next)) return null;
		return next;
	} catch {
		return null;
	}
}
