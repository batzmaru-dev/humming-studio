// /api/v1/news/latest の中身(Notion を引く回数を抑える仕組み)。+server.ts は HTTP の形にするだけ。
//
// CDN に内容が無い時(デプロイ直後など)に Notion が落ちていると、トップページの表示ごとに関数が動いて
// Notion を呼び、毎回 5 秒待つことになる(503 + no-store は CDN に残らないため)。それを避けるため、
// 関数のインスタンスの中に次の 3 つを持つ(温かいインスタンスが使い回される間だけ効く。インスタンス間では共有しない)。
//   - 最後に成功した一覧: 失敗した時はこれを 200 で返す(1 日まで)。CDN には短く(60 秒)だけ持たせる。
//   - 最後に失敗した時刻: 失敗から 30 秒は Notion を呼ばずにすぐ答える(失敗を短く持つ)。
//   - 取りに行っている最中の呼び出し: 同時に来たリクエストは 1 回の Notion 呼び出しを待ち合わせる。
import { fetchNews, NewsUnavailableError } from '$lib/server/cms';
import { LATEST_NEWS_LIMIT, toLatestNewsItem, type LatestNewsItem } from '$lib/latestNews';

export const NOTION_TIMEOUT_MS = 5000;
/** 失敗した後、Notion を呼ばずにすぐ答える時間 */
export const FAILURE_HOLD_MS = 30_000;
/** 失敗時に最後の正常な一覧を返してよい長さ(正常応答の stale-if-error と揃える) */
export const LAST_GOOD_MAX_AGE_MS = 86_400_000;

export type LatestNewsResult =
	| { kind: 'fresh'; items: LatestNewsItem[] }
	| { kind: 'fallback'; items: LatestNewsItem[] }
	| { kind: 'unavailable' };

let lastGood: { items: LatestNewsItem[]; at: number } | null = null;
let failedAt: number | null = null;
let inflight: Promise<LatestNewsResult> | null = null;

function fallbackOrUnavailable(now: number): LatestNewsResult {
	if (lastGood && now - lastGood.at < LAST_GOOD_MAX_AGE_MS) return { kind: 'fallback', items: lastGood.items };
	return { kind: 'unavailable' };
}

export function getLatestNews(): Promise<LatestNewsResult> {
	const now = Date.now();
	if (failedAt !== null && now - failedAt < FAILURE_HOLD_MS) return Promise.resolve(fallbackOrUnavailable(now));
	if (inflight) return inflight;
	inflight = (async (): Promise<LatestNewsResult> => {
		try {
			const items = (await fetchNews(LATEST_NEWS_LIMIT, { timeoutMs: NOTION_TIMEOUT_MS })).map(toLatestNewsItem);
			lastGood = { items, at: Date.now() };
			failedAt = null;
			return { kind: 'fresh', items };
		} catch (e) {
			if (!(e instanceof NewsUnavailableError)) throw e;
			console.warn(`[news/latest] ${e.reason}: ${e.message}`);
			failedAt = Date.now();
			return fallbackOrUnavailable(failedAt);
		} finally {
			inflight = null;
		}
	})();
	return inflight;
}

/** テスト用: インスタンスに持っている状態を消す */
export function resetLatestNewsState() {
	lastGood = null;
	failedAt = null;
	inflight = null;
}
