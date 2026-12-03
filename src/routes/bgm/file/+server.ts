import { json } from '@sveltejs/kit';
import { bgmConfigured, getBgmFileLink } from '$lib/server/bgmCatalog';
import { limitBgmDownload } from '$lib/server/bgmRateLimit';
import { refreshBgmStarCountsIfStale } from '$lib/server/bgmStars';
import {
	BAD_REQUEST,
	BGM_MESSAGES,
	UNCONFIGURED,
	bgmErrorJson,
	failureFromError,
	parseFileQuery,
	rateLimited,
	type BgmFailure
} from '$lib/server/bgmHttp';

export const prerender = false;

/**
 * 公開ページ /bgm の試聴・ダウンロードの口(サインイン不要)。
 *
 *   GET /bgm/file?track=<id>&cue=intro|bed|sting|outro|mix&fmt=mp3|wav
 *   → 302 Location: ポータルが発行した期限つき URL(15 分)。それ以外の場所へは飛ばさない
 *   → Accept に application/json を含む時だけ、302 の代わりに 200 { url, expiresIn } を返す
 *     (ページの試聴ボタンが使う。audio 要素に /bgm/file を直接入れると、ブラウザによっては
 *      分割読み込みのたびにここを叩き直し、1 回の試聴で何回も数えてしまうため)
 *   → 失敗: Accept が json なら { code, message }、ブラウザの移動なら案内のページ(どちらも同じ status)
 *
 * IP ごとに回数を数える(bgmRateLimit.ts)。IP は event.getClientAddress()(Vercel が付けた値)だけを使い、
 * X-Forwarded-For などの利用者が書き換えられるヘッダーは読まない。DB を引くのはこの口だけ。
 *
 * 他のサイトからの埋め込み・直リンク(Sec-Fetch-Site: cross-site)は 403 にする(数えない・ポータルを呼ばない)。
 * こちらの費用で他のサイトに曲を配る踏み台(利用条件で禁じた「曲だけを配る」使い方)にさせないため。
 * 通すのは same-origin / same-site / none(アドレス欄・ブックマーク・新しいタブ)と、
 * このヘッダーを送らない古いブラウザやツール。/bgm のページの試聴(audio の src を含む)は same-origin なので通る。
 */
export async function GET({
	request,
	url,
	getClientAddress
}: {
	request: Request;
	url: URL;
	getClientAddress: () => string;
}) {
	const wantsJson = (request.headers.get('accept') ?? '').includes('application/json');
	const fail = (f: BgmFailure) => (wantsJson ? bgmErrorJson(f) : errorPage(f));

	if (request.headers.get('sec-fetch-site') === 'cross-site') {
		return wantsJson
			? json({ code: 'forbidden', message: CROSS_SITE_MESSAGE }, { status: 403, headers: { 'cache-control': 'no-store' } })
			: errorPage({ status: 403, code: 'forbidden', message: CROSS_SITE_MESSAGE });
	}

	const q = parseFileQuery(url);
	if (!q) return fail(BAD_REQUEST);
	if (!bgmConfigured()) return fail(UNCONFIGURED);

	let link: { url: string; expiresIn: number };
	try {
		const limit = await limitBgmDownload({ ip: clientAddress(getClientAddress) }, q.fmt);
		if (!limit.allowed) return fail(rateLimited(limit));
		// 回数制限で DB が起きているので、ページのスターの数が古ければ相乗りで読み直す(待たない・失敗しても無視)
		void refreshBgmStarCountsIfStale();
		link = await getBgmFileLink(q.track, q.cue, q.fmt);
	} catch (e) {
		const f = failureFromError(e);
		if (!f) throw e;
		return fail(f);
	}
	if (wantsJson) return json(link, { headers: { 'cache-control': 'no-store' } });
	// Location はポータルが返した URL を確かめた物(getBgmFileLink で https の S3 だけに絞り、URL として組み直し済み)。
	// SvelteKit の redirect() は投げる形で cache-control を付けられないので、Response を自分で作る
	return new Response(null, {
		status: 302,
		headers: { location: link.url, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }
	});
}

const CROSS_SITE_MESSAGE =
	'他のサイトからは、この BGM を直接読み込めません。Humming Studio の BGM広場のページから試聴・ダウンロードしてください。';

/** getClientAddress が投げる・空を返す環境では空文字にする(limitBgmDownload が「数えられない」= 503 にする) */
function clientAddress(get: () => string): string {
	try {
		const ip = get();
		return typeof ip === 'string' ? ip : '';
	} catch {
		return '';
	}
}

type PageFailure = { status: number; code: BgmFailure['code'] | 'forbidden'; message: string; retryAfterSec?: number };

const esc = (s: string) =>
	s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** ダウンロードのリンクをそのまま開いた(スクリプトの効かない)時の案内。サイトの配色に合わせた最小のページ */
function errorPage(f: PageFailure): Response {
	const title =
		f.code === 'rate_limited'
			? '少し時間をおいてください'
			: f.code === 'forbidden'
				? 'BGM広場のページからお使いください'
				: f.code === 'bgm_unavailable'
					? f.message === BGM_MESSAGES.unconfigured
						? 'BGM広場は準備中です'
						: 'BGM広場につながりませんでした'
					: f.code === 'bad_request'
						? '曲またはファイルの指定が正しくありません'
						: 'ファイルが見つかりません';
	const html = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)} | Humming Studio</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;
background:oklch(17% 0.02 165deg);color:oklch(95% 0.01 160deg);font-family:'Hiragino Sans','Hiragino Kaku Gothic ProN','Yu Gothic',system-ui,sans-serif}
main{max-width:520px;width:100%;border:1px solid oklch(32% 0.03 165deg);border-radius:16px;background:oklch(21% 0.02 165deg);padding:28px}
h1{margin:0 0 12px;font-size:20px;color:oklch(79% 0.13 156deg)}p{margin:0 0 20px;line-height:1.8;color:oklch(85% 0.02 160deg)}
a{display:inline-block;border-radius:12px;background:oklch(64% 0.15 156deg);color:oklch(25% 0.05 161deg);font-weight:700;padding:10px 18px;text-decoration:none}
</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(f.message)}</p><a href="/bgm">BGM広場に戻る</a></main></body></html>`;
	const headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
	if (f.retryAfterSec) headers['retry-after'] = String(f.retryAfterSec);
	return new Response(html, { status: f.status, headers });
}
