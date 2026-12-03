import { liveEndedCancel, liveEndedGone } from '$lib/server/liveEnded';

export const prerender = false;

// 生放送の受付は終了(2026-12)。古い版のアプリのために口だけ残す。
// 認証も DB も引かない。中身は src/lib/server/liveEnded.ts。

// 接続情報: 返さない(410)
export function GET() {
	return liveEndedGone();
}

// 予約の取消: 成功扱い(200)。実際の取消と配信者の削除は運営がまとめて行う
export function DELETE() {
	return liveEndedCancel();
}
