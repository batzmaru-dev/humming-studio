import { liveEndedGone, liveEndedOnboarding } from '$lib/server/liveEnded';

export const prerender = false;

// 生放送の受付は終了(2026-12)。古い版のアプリのために口だけ残す。
// 認証も DB も引かない。中身は src/lib/server/liveEnded.ts。

// 申請画面: ガイドライン欄に終了の文面を出す(200)
export function GET() {
	return liveEndedOnboarding();
}

// 放送者の申請: 受け付けない(410)
export function POST() {
	return liveEndedGone();
}
