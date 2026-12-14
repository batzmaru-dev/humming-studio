// BGM広場(/bgm)の操作の記録。Vercel Web Analytics のカスタムイベントとして送る(見る場所: Vercel → humming-studio → Analytics → Events)。
//
// - 再生数・完全視聴・離脱位置は自前の集計(bgmStats.ts → /admin/bgm)で、ここでは数えない。ここは「どう使われたか」だけ:
//   初めての再生・ダウンロード・スター・キュー・絞り込み・検索・並べ替え
// - Vercel Flags は機能の出し入れの仕組みで、操作は数えられない。だから Flags ではなくカスタムイベントで送る
// - 項目は 1 イベント 2 つまで(Pro プランの上限)。足す時もこの数を守る(bgmUsage.test.ts が確かめる)
// - 個人を特定する物は送らない。検索した言葉も送らない(名前などが入りうるため)。見つかった曲の数の範囲だけ送る
import { track } from '@vercel/analytics';
import type { BgmCue, BgmTrack } from './bgm';

export type UsageProps = Record<string, string>;
export type UsageEvent = [name: string, props: UsageProps];

/** 曲の書き方。曲名は付け直すことがあるので ID も入れる */
export const trackLabel = (t: Pick<BgmTrack, 'id' | 'title'>) => `${t.title} (${t.id})`.slice(0, 200);

/** 検索で見つかった曲の数の範囲 */
export function hitsRange(n: number): string {
	if (n <= 0) return '0';
	if (n < 10) return '1-9';
	if (n < 100) return '10-99';
	return '100+';
}

type T = Pick<BgmTrack, 'id' | 'title'>;

export const usage = {
	/** ページを開いてから最初の再生(1 回だけ)。訪問のうち何割が聴いたかを見る */
	firstPlay: (t: T, cue: BgmCue): UsageEvent => ['bgm_first_play', { track: trackLabel(t), cue }],
	download: (t: T, cue: BgmCue, fmt: 'mp3' | 'wav'): UsageEvent => ['bgm_download', { track: trackLabel(t), file: `${cue}.${fmt}` }],
	star: (t: T, on: boolean): UsageEvent => ['bgm_star', { track: trackLabel(t), action: on ? 'add' : 'remove' }],
	queue: (t: T, next: boolean): UsageEvent => ['bgm_queue_add', { track: trackLabel(t), position: next ? 'next' : 'last' }],
	filter: (key: string, value: string): UsageEvent => ['bgm_filter', { key, value }],
	search: (hits: number): UsageEvent => ['bgm_search', { hits: hitsRange(hits) }],
	sort: (order: string): UsageEvent => ['bgm_sort', { order }]
};

/** 送る。失敗しても(広告ブロックなど)ページの動きは変えない */
export function sendUsage([name, props]: UsageEvent): void {
	try {
		track(name, props);
	} catch {
		/* 記録できないだけ */
	}
}
