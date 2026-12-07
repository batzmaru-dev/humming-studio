import { error } from '@sveltejs/kit';
import { getBgmCatalog } from '$lib/server/bgmCatalog';
import { getBgmStarCounts } from '$lib/server/bgmStars';
import { getBgmPlayCounts } from '$lib/server/bgmPlayStats';
import { failureFromError } from '$lib/server/bgmHttp';
import type { PageServerLoad } from './$types';

// 公開ページ /bgm(BGM広場・サインイン不要)。一覧と曲ごとのスターの数・直近 30 日の再生数(よく聴かれている順)を渡す。ファイルの URL は含めない
// (試聴・ダウンロードは押した時に /bgm/file が都度発行する)。
// 表示ごとに DB を引かない: スターの数はサーバーで STAR_COUNTS_TTL_MS(30 分)持った物を使う
// (bgmStars.ts)。再生数も同じく 30 分持つ(bgmPlayStats.ts)。見るだけの訪問で DB を起こすのは、インスタンスごとに 30 分に 1 回まで。
// 回数制限の DB はファイルの口とスターの口だけ(そこで DB が起きている時に、数も相乗りで読み直す)。
export const prerender = false;

export const load: PageServerLoad = async ({ setHeaders }) => {
	try {
		const [{ license, tracks }, stars, plays] = await Promise.all([getBgmCatalog(), getBgmStarCounts(), getBgmPlayCounts()]);
		// 一覧は URL を含まないので、CDN に持たせてよい。持たせるのは元と同じ 5 分。
		// スターの数のために縮めない: 縮めると関数の呼び出し(とインスタンスの数=DB を読みに行く数)が増えるだけで、
		// 数の古さはサーバーの持ち時間(30 分)で決まる。自分の操作はブラウザ側で即座に反映する。
		// 数を出せなかった時(DB の起動待ちで間に合わない等)だけ、早く出し直せるよう 1 分にする
		setHeaders({
			'cache-control': stars
				? 'public, max-age=0, s-maxage=300, stale-while-revalidate=600'
				: 'public, max-age=0, s-maxage=60, stale-while-revalidate=120'
		});
		const ids = new Set(tracks.map((t) => t.id));
		const starCounts: Record<string, number> = {};
		for (const [id, n] of Object.entries(stars?.counts ?? {})) if (ids.has(id) && n > 0) starCounts[id] = n;
		const playCounts: Record<string, number> = {};
		for (const [id, n] of Object.entries(plays?.counts ?? {})) if (ids.has(id) && n > 0) playCounts[id] = n;
		return {
			license,
			tracks,
			stars: stars ? { counts: starCounts, at: stars.at } : null,
			plays: plays ? { counts: playCounts, at: plays.at } : null
		};
	} catch (e) {
		const f = failureFromError(e);
		if (!f) throw e;
		// 準備中・ポータルにつながらない → /bgm/+error.svelte が案内を出す(503)
		error(f.status, f.message);
	}
};
