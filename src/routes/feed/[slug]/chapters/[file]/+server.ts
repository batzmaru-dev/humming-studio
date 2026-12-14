import { error } from '@sveltejs/kit';
import { getShow } from '$lib/server/store';
import { chaptersJson } from '$lib/podcastChapters';

export const prerender = false;

/**
 * エピソードのチャプター(Podcasting 2.0 の podcast:chapters が指す JSON)。
 *   GET /feed/<slug>/chapters/<エピソード ID>.json
 * 公開中の回だけ。Apple Podcasts・Pocket Casts などがフィードの URL から取りに来る。
 * 別のサイトのプレーヤーからも読めるよう CORS を許す(中身は公開のフィードと同じ情報)。
 */
export async function GET({ params }) {
	if (!params.file.endsWith('.json')) throw error(404, 'not found');
	const id = params.file.slice(0, -'.json'.length);
	const show = await getShow(params.slug);
	const episode = show?.episodes.find((e) => e.id === id && e.status === 'published');
	const body = episode ? chaptersJson(episode.chapters ?? []) : null;
	if (!body) throw error(404, 'chapters not found');
	return new Response(JSON.stringify(body), {
		headers: {
			'content-type': 'application/json+chapters; charset=utf-8',
			'access-control-allow-origin': '*',
			'cache-control': 'public, max-age=300, s-maxage=300, stale-while-revalidate=3600'
		}
	});
}
