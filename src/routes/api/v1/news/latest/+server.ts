import { json } from '@sveltejs/kit';
import { getLatestNews } from '$lib/server/latestNews';

export const prerender = false;

/**
 * トップページの「最新情報」(3 件)。トップページはビルド時に作るため、表示後にブラウザがここを引いて
 * Notion での公開・取り下げ・修正を再デプロイなしで反映する。DB は使わない。
 *
 *   GET /api/v1/news/latest
 *   → 200 { items: [{ id, title, slug, date }] }(0 件もありうる = 全部取り下げた)
 *        CDN で 5 分持つ(s-maxage=300)。期限切れ後 10 分は古い内容を返しつつ裏で取り直す。
 *        取り直しが失敗した時は 1 日まで古い内容を返してよい(stale-if-error。Vercel の実挙動は本番で要確認)。
 *        ブラウザには持たせない。
 *   → 200(Notion が失敗したが、このインスタンスが最後の正常な一覧を持っている時)。CDN には 60 秒だけ持たせ、
 *        すぐ取り直させる。
 *   → 503 { code: 'news_unavailable' }(鍵が無い・Notion が失敗・時間切れで、正常な一覧も持っていない)。
 *        キャッシュさせない(no-store)。ブラウザ側は焼き込みの内容をそのまま出す。
 *        失敗から 30 秒は Notion を呼ばずにすぐ 503 を返す($lib/server/latestNews)。
 *
 * Notion を呼ぶのは CDN の各リージョンで 5 分に 1 回程度(表示ごとには呼ばない)。
 */
const NEWS_CACHE_CONTROL = 'public, max-age=0, s-maxage=300, stale-while-revalidate=600, stale-if-error=86400';
const FALLBACK_CACHE_CONTROL = 'public, max-age=0, s-maxage=60';

export async function GET() {
	const result = await getLatestNews();
	if (result.kind === 'unavailable') {
		return json({ code: 'news_unavailable' }, { status: 503, headers: { 'cache-control': 'no-store' } });
	}
	const cacheControl = result.kind === 'fresh' ? NEWS_CACHE_CONTROL : FALLBACK_CACHE_CONTROL;
	return json({ items: result.items }, { headers: { 'cache-control': cacheControl } });
}
