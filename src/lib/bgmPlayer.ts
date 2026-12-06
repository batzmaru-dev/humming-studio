// BGM広場(/bgm)の並び・絞り込み・再生の順番・キー操作を決める純関数。画面(+page.svelte)とテストの両方から使う。
// DOM や audio には触れない。
import type { BgmCue, BgmTrack } from './bgm';

/** 場面。画面には内部の呼び名(intro / bed …)を出さない。並びはプレーヤーの切り替えの並び */
export const CUE_LABELS: { cue: BgmCue; label: string; short: string; hint: string }[] = [
	{ cue: 'mix', label: 'フル', short: 'フル', hint: '1 曲まるごと' },
	{ cue: 'intro', label: 'オープニング', short: 'OP', hint: '番組の始まりに' },
	{ cue: 'bed', label: 'トーク用ループ', short: 'ループ', hint: '話の後ろで流し続ける' },
	{ cue: 'sting', label: 'コーナー転換', short: '転換', hint: '話題の切り替えに' },
	{ cue: 'outro', label: 'エンディング', short: 'ED', hint: '番組の締めに' }
];

export function cueLabel(cue: BgmCue): string {
	return CUE_LABELS.find((c) => c.cue === cue)?.label ?? cue;
}

/** 選んだ場面がその曲に無い時に代わりに鳴らす順(まずフル、無ければ長い物から) */
export const CUE_FALLBACK: readonly BgmCue[] = ['mix', 'intro', 'bed', 'outro', 'sting'];

/**
 * 実際に鳴らす場面。選んだ場面(wanted)があればそれ、無ければ CUE_FALLBACK の順で最初にある物。
 * 選んだ場面はプレーヤーが覚えておき、次の曲でも(その曲にあれば)それを鳴らす。どれも無ければ null
 */
export function resolveCue(track: Pick<BgmTrack, 'cues'>, wanted: BgmCue): BgmCue | null {
	if (track.cues[wanted]) return wanted;
	return CUE_FALLBACK.find((c) => track.cues[c]) ?? null;
}

// --- 並び ---

export type SortKey = 'mix' | 'new' | 'stars' | 'plays' | 'slow' | 'fast' | 'title';

export const SORT_OPTIONS: { key: SortKey; label: string }[] = [
	// 中身は「新しい順のまま AI 生成とそれ以外を散らした並び」で、選んだ曲・人気順ではないので「おすすめ」とは呼ばない
	{ key: 'mix', label: '標準' },
	{ key: 'new', label: '新しい順' },
	{ key: 'stars', label: 'スターの多い順' },
	// 直近 30 日の再生数(3 秒以上鳴った再生。bgmStats.ts)
	{ key: 'plays', label: 'よく聴かれている順' },
	{ key: 'slow', label: 'テンポが遅い順' },
	{ key: 'fast', label: 'テンポが速い順' },
	{ key: 'title', label: '曲名順' }
];

/**
 * 既定の並び(「標準」)。カタログの並び(新しい順)のまま、AI 生成の曲とそれ以外を、
 * それぞれの順番を保って全体に均等に散らす。新しい順のままだと、後から入った AI 生成の 99 曲が
 * 先頭に固まり、開いた人が最初に聴くのが AI 生成の曲と注意書きばかりになるため。
 * 先頭は AI 生成ではない曲から始まる(同じ位置になった時は AI 生成ではない方を先に置く)。
 */
export const DEFAULT_SORT: SortKey = 'mix';

export function interleaveByAi<T extends Pick<BgmTrack, 'aiGenerated'>>(list: readonly T[]): T[] {
	const human = list.filter((t) => !t.aiGenerated);
	const ai = list.filter((t) => t.aiGenerated);
	if (!human.length || !ai.length) return list.slice();
	const placed = [
		...human.map((t, i) => ({ t, at: i / human.length, g: 0 })),
		// AI 生成の曲は (j+1)/(n+1) に置く。先頭(0)には来ない
		...ai.map((t, j) => ({ t, at: (j + 1) / (ai.length + 1), g: 1 }))
	];
	placed.sort((a, b) => a.at - b.at || a.g - b.g);
	return placed.map((p) => p.t);
}

/**
 * 並べ替え。元の配列は変えない。同じ値の曲はカタログの並び(新しい順)のまま。
 * counts は「スターの多い順」ならスターの数、「よく聴かれている順」なら直近 30 日の再生数
 */
export function sortTracks(list: readonly BgmTrack[], sort: SortKey, counts: Readonly<Record<string, number>> = {}): BgmTrack[] {
	switch (sort) {
		case 'new':
			return list.slice();
		case 'mix':
			return interleaveByAi(list);
		case 'stars':
		case 'plays':
			return list
				.map((t, i) => ({ t, i, n: counts[t.id] ?? 0 }))
				.sort((a, b) => b.n - a.n || a.i - b.i)
				.map((x) => x.t);
		case 'slow':
		case 'fast': {
			// テンポの無い曲は、どちらの並びでも最後
			const sign = sort === 'slow' ? 1 : -1;
			return list
				.map((t, i) => ({ t, i }))
				.sort((a, b) => {
					const x = a.t.tempo;
					const y = b.t.tempo;
					if (x == null || y == null) return (x == null ? 1 : 0) - (y == null ? 1 : 0) || a.i - b.i;
					return sign * (x - y) || a.i - b.i;
				})
				.map((x) => x.t);
		}
		case 'title':
			return list.slice().sort((a, b) => a.title.localeCompare(b.title, 'ja'));
	}
}

// --- 絞り込み ---

/** 絞り込みに出さないタグの種類(「生成」は曲ごとの AI生成の印で絞る) */
export const HIDDEN_TAG_KEYS: ReadonlySet<string> = new Set(['生成']);

export interface TrackFilter {
	query: string;
	/** タグの種類 → 選んだ値('' は未選択) */
	selected: Readonly<Record<string, string>>;
	ai: 'all' | 'ai' | 'other';
	starredOnly: boolean;
	/** この端末で自分がスターを付けた曲 */
	starred: ReadonlySet<string>;
}

export const EMPTY_FILTER: TrackFilter = { query: '', selected: {}, ai: 'all', starredOnly: false, starred: new Set() };

/** 検索語の正規化(絞り込みと、一覧の描く数の鍵 listKey で同じにする) */
export function normalizeQuery(q: string): string {
	return q.trim().toLowerCase();
}

export function filterTracks(list: readonly BgmTrack[], f: TrackFilter): BgmTrack[] {
	const q = normalizeQuery(f.query);
	const picked = Object.entries(f.selected).filter(([, v]) => v);
	return list.filter((t) => {
		if (f.ai === 'ai' && !t.aiGenerated) return false;
		if (f.ai === 'other' && t.aiGenerated) return false;
		if (f.starredOnly && !f.starred.has(t.id)) return false;
		for (const [key, value] of picked) {
			if (!t.tags.some((g) => g.key === key && g.value === value)) return false;
		}
		if (q && !t.title.toLowerCase().includes(q) && !t.tags.some((g) => g.value.toLowerCase().includes(q))) return false;
		return true;
	});
}

export function isFiltering(f: TrackFilter): boolean {
	return f.ai !== 'all' || f.starredOnly || f.query.trim() !== '' || Object.values(f.selected).some(Boolean);
}

/** 一覧の行に出す主なタグ(雰囲気 → 用途 → それ以外の順に n 個) */
export function mainTags(t: Pick<BgmTrack, 'tags'>, n = 2): string[] {
	const order = ['雰囲気', '用途'];
	const rank = (k: string) => (order.includes(k) ? order.indexOf(k) : order.length);
	return t.tags
		.filter((g) => !HIDDEN_TAG_KEYS.has(g.key))
		.map((g, i) => ({ g, i }))
		.sort((a, b) => rank(a.g.key) - rank(b.g.key) || a.i - b.i)
		.slice(0, n)
		.map((x) => x.g.value);
}

// --- 再生の順番 ---

/** 「前へ」を押した時、これより先まで聴いていたら前の曲ではなく今の曲の頭に戻す(音楽アプリ共通の作法) */
export const PREV_RESTART_SEC = 3;

/**
 * 次の曲。queue はいま見えている並び(絞り込み・並び替えの後)。
 * 今の曲が並びから外れている時(再生中に絞り込みを変えた・スターを外した等)は、絞る前の並び(order)で
 * 今の曲より後にある曲のうち、並びに残っている最初の曲。order が無い・見つからない時は並びの先頭。
 * 最後の曲の次は null(止まる。繰り返しはしない)
 */
export function nextTrackId(queue: readonly string[], currentId: string | null, order?: readonly string[]): string | null {
	if (!queue.length) return null;
	if (currentId == null) return queue[0];
	const i = queue.indexOf(currentId);
	if (i >= 0) return queue[i + 1] ?? null;
	const inQueue = new Set(queue);
	const at = order ? order.indexOf(currentId) : -1;
	if (at >= 0) {
		for (let k = at + 1; k < order!.length; k++) if (inQueue.has(order![k])) return order![k];
		return null;
	}
	return queue[0];
}

/**
 * 「前へ」。PREV_RESTART_SEC より先まで聴いていた時と、並びの先頭の曲の時は、今の曲の頭に戻す(restart)。
 * 今の曲が並びから外れている時は、絞る前の並び(order)で今の曲より前にある、並びに残っている曲
 */
export function prevTrack(
	queue: readonly string[],
	currentId: string | null,
	positionSec: number,
	order?: readonly string[]
): { id: string | null; restart: boolean } {
	if (currentId == null) return { id: queue[0] ?? null, restart: false };
	if (positionSec > PREV_RESTART_SEC) return { id: currentId, restart: true };
	const i = queue.indexOf(currentId);
	if (i > 0) return { id: queue[i - 1], restart: false };
	if (i === 0) return { id: currentId, restart: true };
	const inQueue = new Set(queue);
	const at = order ? order.indexOf(currentId) : -1;
	for (let k = at - 1; k >= 0 && order; k--) if (inQueue.has(order[k])) return { id: order[k], restart: false };
	return { id: currentId, restart: true };
}

// --- キー操作 ---

export type KeyAction = 'toggle' | 'back' | 'forward' | 'next' | 'prev' | 'mute' | 'search';

/** ← → で動かす秒数 */
export const SEEK_STEP_SEC = 5;

export interface KeyLike {
	key: string;
	shiftKey?: boolean;
	metaKey?: boolean;
	ctrlKey?: boolean;
	altKey?: boolean;
	/** 押した時にフォーカスがあった要素 */
	target?: {
		tagName?: string;
		type?: string;
		isContentEditable?: boolean;
		role?: string | null;
		/** 一覧の行の曲名のボタン(押すとその曲を再生)。ほかのボタンと同じく、Space はそのボタンを押す */
		rowMain?: boolean;
	} | null;
	/** フォーカスがキーボードで当てられた物か(:focus-visible)。マウスで押したボタンは false */
	focusVisible?: boolean;
}

/**
 * ページ全体のキー操作(YouTube・Spotify のウェブ版に共通する物)。
 * - Space / K: 再生・一時停止。ただしキーボードで選んだボタン・リンクの上では、その部品の操作を優先する
 *   (一覧の曲名のボタンの上の Space は、そのボタンを押す = その曲を再生。今の曲なら再生・一時停止)
 * - ← / →: SEEK_STEP_SEC 秒戻す・進める(シークバー・音量のつまみの上では、つまみの操作を優先する)
 * - Shift+N / Shift+P: 次の曲・前の曲
 * - M: 消音の切り替え
 * - /: 検索欄へ
 * 文字を打つ欄(検索欄・選択肢・contenteditable)にいる時と、⌘ / Ctrl / Alt を押している時は何もしない
 */
export function keyAction(e: KeyLike): KeyAction | null {
	if (e.metaKey || e.ctrlKey || e.altKey) return null;
	const tag = (e.target?.tagName ?? '').toLowerCase();
	const type = (e.target?.type ?? '').toLowerCase();
	const isRange = tag === 'input' && type === 'range';
	const typing =
		(tag === 'input' && !['range', 'checkbox', 'radio', 'button', 'submit', 'reset'].includes(type)) ||
		tag === 'textarea' ||
		tag === 'select' ||
		Boolean(e.target?.isContentEditable);
	if (typing) return null;
	const control = ['button', 'a', 'summary', 'input'].includes(tag) || e.target?.role === 'slider';
	switch (e.key) {
		case ' ':
		case 'Spacebar':
			return control && e.focusVisible ? null : 'toggle';
		case 'k':
		case 'K':
			return e.shiftKey ? null : 'toggle';
		case 'ArrowLeft':
			return isRange || e.target?.role === 'slider' || e.shiftKey ? null : 'back';
		case 'ArrowRight':
			return isRange || e.target?.role === 'slider' || e.shiftKey ? null : 'forward';
		case 'N':
		case 'n':
			return e.shiftKey ? 'next' : null;
		case 'P':
		case 'p':
			return e.shiftKey ? 'prev' : null;
		case 'm':
		case 'M':
			return e.shiftKey ? null : 'mute';
		case '/':
			return 'search';
		default:
			return null;
	}
}

// --- 表示 ---

export function fmtSec(sec: number | null | undefined): string {
	if (sec == null || !Number.isFinite(sec) || sec < 0) return '';
	const s = Math.floor(sec);
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** 一覧に出す長さ(フルの長さ。無ければ一番長い場面) */
export function lengthOf(t: Pick<BgmTrack, 'cues'>): number | null {
	const full = t.cues.mix?.sec;
	if (full != null) return full;
	const secs = Object.values(t.cues)
		.map((c) => c?.sec)
		.filter((s): s is number => s != null);
	return secs.length ? Math.max(...secs) : null;
}

// --- 一覧を少しずつ描く ---

/**
 * 一覧で一度に描く行の数。カタログは 2,157 曲(3,000 曲まで増える見込み)あり、全部を描くと
 * HTML が数 MB・要素が数万個になって、性能の低いスマホで重くなる。最初は先頭のこの数だけを描き、
 * 下へ進むと(または「さらに表示」を押すと)この数ずつ足す
 */
export const LIST_STEP = 100;

/** 描いている数と、それがどの絞り込み・並びの時の物か(key は listKey の値) */
export interface ListWindow {
	key: string;
	count: number;
}

/**
 * 絞り込み・並びを表す鍵。これが変わったら描く数を LIST_STEP に戻す(前の条件で足した数を持ち越さない)。
 * query は打ち終わって当てた方(debounce の後)を渡す。タグは選んでいない物('')を除き、並びに関係なく同じ鍵にする
 */
export function listKey(f: Pick<TrackFilter, 'query' | 'selected' | 'ai' | 'starredOnly'>, sort: SortKey): string {
	const tags = Object.entries(f.selected)
		.filter(([, v]) => v)
		.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
	// 検索語は filterTracks と同じ正規化にする(「Rock」と「rock」は同じ結果なので、描く数も戻さない)
	return JSON.stringify([normalizeQuery(f.query), tags, f.ai, f.starredOnly, sort]);
}

/**
 * 描く行の数。win が今の鍵の物ならその数、違う(条件が変わった・まだ足していない)なら LIST_STEP。
 * 0 〜 total に収める。サーバーとブラウザの最初の表示は、どちらも win が無いので同じ数になる
 * (端末に覚えた物で最初の数を変えない。変えるとハイドレーションで食い違う)
 */
export function rowsToRender(total: number, win: ListWindow | null, key: string, step = LIST_STEP): number {
	const n = win && win.key === key ? win.count : step;
	return Math.max(0, Math.min(total, n));
}

/**
 * 下へ進んだだけで(目印が画面に近づいただけで)自動で足すのは、描く数がこの数になるまで。その先はボタンを押した時だけ足す。
 * 際限なく自動で足すと、End キーやスクロールバーで一番下へ行くたびに行が足されてフッター(利用規約・削除対応・
 * 特定商取引法に基づく表記のリンク)が逃げ続け、全曲を読ませないと着けない。要素の数も際限なく増える
 */
export const AUTO_MORE_LIMIT = 500;

/** 目印が画面に近づいた時に、自動で足してよいか(まだ残りがあり、描く数が AUTO_MORE_LIMIT 未満) */
export function canAutoMore(rendered: number, total: number, limit = AUTO_MORE_LIMIT): boolean {
	return rendered < total && rendered < limit;
}

/** 「さらに表示」の後に描く数(total を超えない) */
export function moreRows(rendered: number, total: number, step = LIST_STEP): number {
	return Math.max(0, Math.min(total, rendered + step));
}

/**
 * 条件が変わった後の win。鍵が違えば捨てる(null)。rowsToRender は鍵が違えば LIST_STEP を返すが、
 * win を残したままだと、条件を元に戻した時(並びを替えて戻した等)に前に足した数がよみがえるため
 */
export function syncListWindow(win: ListWindow | null, key: string): ListWindow | null {
	return win && win.key === key ? win : null;
}
