import { liveEndedGone, liveEndedReservations } from '$lib/server/liveEnded';

export const prerender = false;

// 生放送の受付は終了(2026-12)。古い版のアプリのために口だけ残す。
// 認証も DB も引かない。中身は src/lib/server/liveEnded.ts。

// 自分の予約一覧: 常に空(200)
export function GET() {
	return liveEndedReservations();
}

// 予約: 受け付けない(410)
export function POST() {
	return liveEndedGone();
}
