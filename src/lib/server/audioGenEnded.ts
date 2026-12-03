// BGM / SE の AI 生成(POST /api/v1/ai/generate-audio)の終了後に返す固定の応答。
//
// 2026-12-02〜03 川上決定: AI 生成をやめ、つなぐポータルの BGM カタログ(全員無料)に置き換える。
// 公開中・審査中の古い版のアプリは、サウンドステッカーの「ベースを生成 / SE を生成」でこの口を呼ぶ。
// 経路を消すと 404 になり「生成に失敗しました」としか出せないので、経路は残して 410 と案内文を返す。
//
// 古い版のアプリでの見え方(podblock master c8fca1b で確認):
// - HostingAPI.request は 2xx 以外を HostingAPIError.http(status, errorMessage(本文)) にする。
//   errorMessage は本文の "message" を最初に読む
// - StickerStudio の generate は 403 / 429 / 503 以外を `statusMessage = message` として、
//   下部の操作欄に .caption の複数行で出す(行数の制限なし)
// なので本文は { message } だけで足り、文はそのまま利用者に見える。
// 認証も DB も引かない(誰が叩いても同じ中身。利用量のメーターも外した)。
import { json } from '@sveltejs/kit';

// 案内先はアプリの新しい版ではなく公開ページにする。サイトを先に出すので、その時点ではカタログの入った
// 版のアプリがまだ無く、「最新版のアプリで」と書くと行き先の無い案内になるため(2026-12-03 レビュー指摘)。
export const AUDIO_GENERATION_ENDED_MESSAGE =
	'AI による BGM / SE の生成は終了しました。BGM は humming-studio.com/bgm から無料でダウンロードできます。';

/** 410 Gone。error() を投げずに json で返す(SvelteKit のエラーページ折衝に左右されないため) */
export const audioGenerationEnded = () =>
	json({ message: AUDIO_GENERATION_ENDED_MESSAGE }, { status: 410, headers: { 'cache-control': 'no-store' } });
