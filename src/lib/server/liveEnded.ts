// 生放送(ラジオ経済への出演予約)の受付終了後に /api/v1/live/* が返す固定の応答。
//
// 2026-12-03 に生放送機能を外すと決めた。古い版のアプリ(生放送の画面が残っている)は
// サインイン中なら起動のたびに slots と reservations を取りに来るので、ルートは消さずに
// ここの固定値を返す。認証も DB も引かない(誰が叩いても同じ中身で、漏れる物が無い)。
//
// 形は古い版のアプリのデコードに合わせてある(podblock c8fca1b の PodBlock/Hosting/HostingAPI.swift
// 738〜805 行の LiveSlotsResponse / LiveReservationsResponse / LiveOnboardingResponse / BroadcasterProfile。
// アプリ側のこの部分は生放送の撤去で消えるので、確かめるときはこのコミットを git show で見る)。
// Optional でない項目を 1 つでも落とすと、アプリに英語のデコードエラーが出る。
// 「整理」で項目を減らさないこと(tests/liveEnded.test.ts が見張っている)。
import { json } from '@sveltejs/kit';
import { MAC_PLANS_CONTACT } from '$lib/macPlans';

/** 申請画面(GET /live/onboarding の guidelines)に前置き無しで出る終了の文面。
 *  問い合わせ先は料金ページ・特商法の表記と同じ窓口(MAC_PLANS_CONTACT)を使う */
export const LIVE_ENDED_GUIDELINES = [
	'生放送(ラジオ経済への出演予約)の受付は終了しました。',
	'これまでに生放送から作られた回は、番組にそのまま残ります。',
	'この画面の申請ボタンは使えません(押しても受け付けません)。',
	`ご不明な点は ${MAC_PLANS_CONTACT} までお問い合わせください。`
].join('\n');

/** 申請・予約・接続情報の取得に返す本文。
 *  code は 'onboarding' で始めないこと(アプリの liveBook が審査待ちの分岐に入ってしまう)。 */
export const LIVE_ENDED_ERROR = {
	code: 'live_ended',
	message: '生放送の受付は終了しました'
} as const;

/** 全員を「未申請」に見せる(pending / approved だと審査待ち・空き枠なしの画面になり終了が伝わらない) */
const BROADCASTER_NONE = { status: 'none' } as const;

/** GET /live/slots: 空き枠なし。200 で返して、アプリの refresh を成功させる
 *  (成功すると端末に残った予約の通知が貼り直され、空になる)。
 *  ただし古い版の refresh はアプリの起動時とサインイン状態が変わった時にしか走らない。
 *  起動したままの端末では、予約バナーと通知は再起動するまで残る(サーバーからは消せない) */
export const LIVE_ENDED_SLOTS = {
	broadcaster: BROADCASTER_NONE,
	slotMinutes: 30,
	weeklyLimit: 0,
	slots: [] as never[]
};

/** GET /live/reservations: 予約なし */
export const LIVE_ENDED_RESERVATIONS = {
	broadcaster: BROADCASTER_NONE,
	reservations: [] as never[]
};

/** GET /live/onboarding: 申請画面に終了の文面を出す */
export const LIVE_ENDED_ONBOARDING = {
	broadcaster: BROADCASTER_NONE,
	guidelines: LIVE_ENDED_GUIDELINES
};

/** GET /live/now(ラジオ経済が引く公開の口): 常に放送していない。live:true は絶対に返さない
 *  (ラジオ経済自前の生放送の now playing 表示を上書きしてしまう) */
export const LIVE_ENDED_NOW = { live: false } as const;

/** DELETE /live/reservations/[id]: 成功扱い(アプリの liveCancel は本文を読まない)。
 *  何も取り消さない: DB の予約は approved のまま、AzuraCast の hs_* 配信者も生きたまま残る。
 *  枠の終わりに止める live-sweep も無い。Deploy A を出す前に AzuraCast 側で hs_* 配信者を無効化し、
 *  取消と配信者の削除は運営がまとめて行うこと(段階2) */
export const LIVE_ENDED_CANCEL = { ok: true } as const;

// 返すたびに新しい Response を作る(Response の本文は 1 回しか読めないため)
export const liveEndedSlots = () => json(LIVE_ENDED_SLOTS);
export const liveEndedReservations = () => json(LIVE_ENDED_RESERVATIONS);
export const liveEndedOnboarding = () => json(LIVE_ENDED_ONBOARDING);
export const liveEndedNow = () => json(LIVE_ENDED_NOW);
export const liveEndedCancel = () => json(LIVE_ENDED_CANCEL);
/** 410 Gone。error() を投げずに json で返す(SvelteKit のエラーページ折衝に左右されないため) */
export const liveEndedGone = () => json(LIVE_ENDED_ERROR, { status: 410 });
