import { getNews } from '$lib/server/cms';
import { LATEST_NEWS_LIMIT, toLatestNewsItem } from '$lib/latestNews';
import type { PageServerLoad } from './$types';

// トップページはビルド時に作る(+layout.ts の prerender = true のまま)。ここで取ったお知らせは
// 焼き込み(JavaScript が無い時・検索エンジン・API が失敗した時の表示)。表示後の最新化は +page.svelte が
// /api/v1/news/latest を引いて行う。
// 注意: HTML(と __data.json)の焼き込みが変わるのは次のデプロイから。Notion で取り下げた・直した記事は、
// 再デプロイするまで HTML を読む検索エンジンや JavaScript なしの閲覧には古いまま出る。急ぐ時は再デプロイする。
export const load: PageServerLoad = async () => {
	const news = await getNews(LATEST_NEWS_LIMIT);
	return { news: news.map(toLatestNewsItem) };
};
