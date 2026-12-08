// BGM広場(/bgm)のキュー(利用者が組む「次に流す曲」の列)と、「前へ」で戻る履歴の純関数。
// 画面(+page.svelte・QueuePanel.svelte)・プレーヤー(player.svelte.ts)・テストから使う。DOM や audio には触れない。
//
// 次の曲の決め方:
//   1. キューに曲があれば、キューの先頭(鳴らした曲はキューから外す)
//   2. 空なら今までどおり、いま見えている並び(絞り込み・並び替えの後)で「並びから最後に鳴らした曲」の次
//      (キューの曲を挟んでも、並びの続きから戻る。Spotify・Apple Music の「次はこちら」と同じ)
// 「前へ」は鳴らした順の履歴で戻る(キューから鳴らした曲も含む)。履歴が無い時(開き直した直後)は今までどおり並びの前の曲
import { PREV_RESTART_SEC, nextTrackId, prevTrack } from './bgmPlayer';

/** キューに入れておける曲の数(多すぎると保存・表示が重くなる) */
export const QUEUE_MAX = 200;
/** 「前へ」で戻れる曲の数 */
export const HISTORY_MAX = 100;
/** キューの保存先(localStorage)。曲 ID の配列 */
export const LS_QUEUE = 'bgm-hiroba:queue';

/** 「次に再生」: キューの先頭に入れる。満杯の時は末尾の 1 曲を押し出す */
export function queueInsertNext(queue: readonly string[], id: string): string[] {
	return [id, ...queue].slice(0, QUEUE_MAX);
}

/** 「キューに追加」: 末尾に入れる。満杯の時は入れない(返す配列は元と同じ中身) */
export function queueAppend(queue: readonly string[], id: string): string[] {
	return queue.length >= QUEUE_MAX ? queue.slice() : [...queue, id];
}

/** i 番目を外す。範囲の外なら何もしない */
export function queueRemoveAt(queue: readonly string[], i: number): string[] {
	if (i < 0 || i >= queue.length) return queue.slice();
	return [...queue.slice(0, i), ...queue.slice(i + 1)];
}

/** from 番目を to 番目へ動かす(to は動かした後の位置)。範囲の外は端に寄せる */
export function queueMove(queue: readonly string[], from: number, to: number): string[] {
	if (from < 0 || from >= queue.length) return queue.slice();
	const next = queue.slice();
	const [item] = next.splice(from, 1);
	next.splice(Math.max(0, Math.min(to, next.length)), 0, item);
	return next;
}

/**
 * 保存しておいたキューを読み込む。形の違う物・カタログから消えた曲(has が false)は外す。
 * 同じ曲が何度入っていてもよい(続けて 2 回聴きたい人がいるため)。数は QUEUE_MAX まで
 */
export function sanitizeQueue(raw: unknown, has: (id: string) => boolean): string[] {
	if (!Array.isArray(raw)) return [];
	return raw.filter((id): id is string => typeof id === 'string' && has(id)).slice(0, QUEUE_MAX);
}

/** 履歴に足す(同じ曲が続く時は足さない)。HISTORY_MAX を超えたら古い物から捨てる */
export function pushHistory(history: readonly string[], id: string): string[] {
	if (history[history.length - 1] === id) return history.slice();
	const next = [...history, id];
	return next.length > HISTORY_MAX ? next.slice(next.length - HISTORY_MAX) : next;
}

export interface NextInput {
	/** キュー */
	upNext: readonly string[];
	/** いま見えている並び */
	visible: readonly string[];
	/** 絞る前の並び(並び替えの後) */
	order: readonly string[];
	/** 並びから最後に鳴らした曲(キューの曲を挟んだ後に、並びのどこへ戻るか)。null なら今の曲 */
	contextId: string | null;
	currentId: string | null;
}

/** 次に鳴らす曲。fromQueue の時は、鳴らす前にキューの先頭を外すこと */
export function chooseNext(s: NextInput): { id: string; fromQueue: boolean } | null {
	if (s.upNext.length) return { id: s.upNext[0], fromQueue: true };
	const id = nextTrackId(s.visible, s.contextId ?? s.currentId, s.order);
	return id ? { id, fromQueue: false } : null;
}

/**
 * 「前へ」。PREV_RESTART_SEC より先まで聴いていたら今の曲の頭へ(restart)。
 * 履歴があれば、その最後の曲(has が false の曲は飛ばす。popped は履歴から外す数)。
 * 履歴が無ければ、今までどおり並びの前の曲(prevTrack)
 */
export function choosePrev(
	s: { history: readonly string[]; visible: readonly string[]; order: readonly string[]; currentId: string | null; positionSec: number },
	has: (id: string) => boolean
): { id: string | null; restart: boolean; popped: number } {
	if (s.currentId != null && s.positionSec > PREV_RESTART_SEC) return { id: s.currentId, restart: true, popped: 0 };
	for (let k = s.history.length - 1; k >= 0; k--) {
		const id = s.history[k];
		if (has(id)) return { id, restart: false, popped: s.history.length - k };
	}
	const r = prevTrack(s.visible, s.currentId, s.positionSec, s.order);
	return { ...r, popped: s.history.length };
}

/** キューを使い切った後に流れる、並びの続き(表示用に n 曲まで) */
export function upcomingFromList(s: Omit<NextInput, 'upNext'>, n: number): string[] {
	const out: string[] = [];
	let cur = s.contextId ?? s.currentId;
	const seen = new Set<string>();
	while (out.length < n) {
		const id = nextTrackId(s.visible, cur, s.order);
		if (!id || seen.has(id)) break;
		seen.add(id);
		out.push(id);
		cur = id;
	}
	return out;
}
