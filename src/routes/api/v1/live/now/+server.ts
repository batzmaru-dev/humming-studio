import { liveEndedNow } from '$lib/server/liveEnded';

export const prerender = false;

// 公開の口(ラジオ経済 radio-system の /api/stream/status が引く)。
// 生放送の受付は終了(2026-12)したので、常に {live:false} を返す。DB は引かない。
// live:true を返すとラジオ経済自前の生放送の now playing 表示を上書きしてしまうので、絶対に返さない。
export function GET() {
	return liveEndedNow();
}
