import { json } from '@sveltejs/kit';
import { getBgmCatalog } from '$lib/server/bgmCatalog';
import { bgmErrorJson, failureFromError } from '$lib/server/bgmHttp';

export const prerender = false;

/**
 * BGM カタログの一覧(サインイン不要)。Premiere Pro のパネル「BGM広場」が引く(2026-12-19)。
 *
 *   GET /api/v1/bgm/public-catalog
 *   → 200 /api/v1/bgm/catalog と同じ形 { license, tracks: [{ id, title, tags, tempo, key, mode, aiGenerated, cues }] }
 *   → 503 { code: 'bgm_unavailable', message }
 *
 * 公開ページ /bgm に出している内容と同じ(ファイルの URL は含まない)。だからサインインを求めない。
 * 試聴・ダウンロードは /bgm/file(IP ごとの回数制限つき)を使う。
 * 一覧はサーバーで 5 分持ち(getBgmCatalog)、CDN にも 5 分持たせる(パネルを開くたびにポータルを呼ばない)。
 */
export async function GET() {
	try {
		const catalog = await getBgmCatalog();
		return json(catalog, { headers: { 'cache-control': 'public, max-age=0, s-maxage=300, stale-while-revalidate=600' } });
	} catch (e) {
		const f = failureFromError(e);
		if (!f) throw e;
		return bgmErrorJson(f);
	}
}
