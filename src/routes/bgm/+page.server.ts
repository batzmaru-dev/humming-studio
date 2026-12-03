import { error } from '@sveltejs/kit';
import { getBgmCatalog } from '$lib/server/bgmCatalog';
import { failureFromError } from '$lib/server/bgmHttp';
import type { PageServerLoad } from './$types';

// 公開ページ /bgm(サインイン不要)。一覧だけを渡す。ファイルの URL は含めない
// (試聴・ダウンロードは押した時に /bgm/file が都度発行する)。
// ここでは DB を引かない(回数制限の DB はファイルの口だけ)。
export const prerender = false;

export const load: PageServerLoad = async ({ setHeaders }) => {
	try {
		const { license, tracks } = await getBgmCatalog();
		// 一覧は URL を含まないので、CDN に短く持たせてよい(サーバーの 5 分の持ち方とそろえる)
		setHeaders({ 'cache-control': 'public, max-age=0, s-maxage=300, stale-while-revalidate=600' });
		return { license, tracks };
	} catch (e) {
		const f = failureFromError(e);
		if (!f) throw e;
		// 準備中・ポータルにつながらない → /bgm/+error.svelte が案内を出す(503)
		error(f.status, f.message);
	}
};
