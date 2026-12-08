import { liveEndedSlots } from '$lib/server/liveEnded';

export const prerender = false;

// 生放送の受付は終了(2026-12)。古い版のアプリのために口だけ残し、空き枠なしの固定値を返す。
// 認証も DB も引かない。中身は src/lib/server/liveEnded.ts。
export function GET() {
	return liveEndedSlots();
}
