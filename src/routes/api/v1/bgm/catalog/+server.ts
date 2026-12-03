import { json } from '@sveltejs/kit';
import { requireAuth } from '$lib/server/session';
import { getBgmCatalog } from '$lib/server/bgmCatalog';
import { bgmErrorJson, failureFromError } from '$lib/server/bgmHttp';

export const prerender = false;

/**
 * BGM カタログの一覧(アプリのサウンドステッカーから引く)。サインイン必須。Pro かどうかは見ない(全員無料)。
 *
 *   GET /api/v1/bgm/catalog
 *   → 200 { license: { common: string[], engine: string, ai: string },
 *           tracks: [{ id, title, tags: [{ key, value }], tempo, key, mode, aiGenerated,
 *                      cues: { intro|bed|sting|outro|mix: { sec, loopSec } } }] }
 *   → 503 { code: 'bgm_unavailable', message }(準備中・ポータルにつながらない)
 *
 * 一覧はサーバーで 5 分持つ(getBgmCatalog)。ファイルの URL は含まない(/api/v1/bgm/file で都度発行)。
 */
export async function GET({ request }: { request: Request }) {
	await requireAuth(request);
	try {
		const catalog = await getBgmCatalog();
		return json(catalog, { headers: { 'cache-control': 'private, max-age=300' } });
	} catch (e) {
		const f = failureFromError(e);
		if (!f) throw e;
		return bgmErrorJson(f);
	}
}
