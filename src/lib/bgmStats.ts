// BGM広場(/bgm)の再生の計測。ブラウザ(プレーヤー)とサーバー(POST /bgm/stats)の両方から使う決まりと純関数。
//
// 数えるもの(1 回の再生 = 曲を鳴らし始めてから、別の曲へ移る・ページを離れるまで):
// - 再生数: 実際に音が出て COUNT_MIN_SEC(3 秒)以上鳴った再生だけ。続けて飛ばした曲・すぐ止めた曲は数えない
// - 完全視聴: 最後まで鳴った再生(トーク用ループ bed は 1 周を最後までとみなす)
// - 離脱位置: 途中で終わった再生を、曲の長さに対する位置で 4 つ(0–25% / 25–50% / 50–75% / 75–100%)に分けて数える
// - 完全視聴の割合(完全視聴 ÷ 再生数)は表示する時に計算する(保存しない)
// 個人を特定する物(IP・利用者・端末の ID)は持たない。送るのは曲・場面ごとの数だけ。
// 送り方: ブラウザでためて、ページを離れる時(pagehide / visibilitychange で hidden)に sendBeacon でまとめて 1 回。
// 長く聴き続ける人のために、ためた件数(FLUSH_EVENTS)か時間(FLUSH_MS)でも送る(Neon を起こす回数を抑えるため)
import type { BgmCue } from './bgm';

/** これより短い再生は数えない(秒。実際に音が出ていた時間) */
export const COUNT_MIN_SEC = 3;
/** この件数たまったら送る */
export const FLUSH_EVENTS = 20;
/** 最初にためてからこの時間たったら送る */
export const FLUSH_MS = 10 * 60 * 1000;
/** 1 回に送る(受け付ける)行の数 */
export const STATS_MAX_ITEMS = 100;
/** 1 行(曲・場面)あたりの再生数の上限。1 回の送信は長くても数十分ぶんなので、これを超えるのは作り物 */
export const STATS_MAX_PLAYS_PER_ITEM = 20;
/** 1 回の送信の再生数の合計の上限 */
export const STATS_MAX_PLAYS_PER_BEACON = 40;
/** 場面 */
export const STATS_CUES: readonly BgmCue[] = ['intro', 'bed', 'sting', 'outro', 'mix'];
/** 送信の形の版 */
export const STATS_VERSION = 1;

/** 離脱位置の区切り(0–25% / 25–50% / 50–75% / 75–100%) */
export type DropBucket = 0 | 1 | 2 | 3;

export function dropBucket(positionSec: number, durationSec: number): DropBucket {
	if (!(durationSec > 0) || !Number.isFinite(positionSec)) return 0;
	const r = Math.max(0, positionSec) / durationSec;
	if (r < 0.25) return 0;
	if (r < 0.5) return 1;
	if (r < 0.75) return 2;
	return 3;
}

/** 曲・場面ごとの数(送信の 1 行) */
export interface StatsItem {
	track: string;
	cue: BgmCue;
	plays: number;
	completes: number;
	/** 離脱位置 4 つ(0–25 / 25–50 / 50–75 / 75–100%) */
	drops: [number, number, number, number];
}

export interface StatsPayload {
	v: number;
	items: StatsItem[];
}

/** 終わった 1 回の再生 */
export interface PlayedEntry {
	track: string;
	cue: BgmCue;
	/** 実際に音が出ていた秒数 */
	listenedSec: number;
	completed: boolean;
	/** 終わった時の位置(秒)と曲の長さ(秒)。離脱位置に使う */
	positionSec: number;
	durationSec: number;
}

/**
 * ブラウザでためておく数。add() で 1 回の再生を足し、take() で送る分を取り出す(取り出したら空になる)。
 * 数えない再生(COUNT_MIN_SEC 未満)は add() が false を返して何もしない
 */
export class StatsBuffer {
	private items = new Map<string, StatsItem>();
	/** ためた再生の数(送る目安) */
	events = 0;
	/** 最初にためた時刻(送る目安)。空なら null */
	firstAt: number | null = null;

	add(e: PlayedEntry, now = Date.now()): boolean {
		if (!(e.listenedSec >= COUNT_MIN_SEC)) return false;
		const key = `${e.track}\0${e.cue}`;
		const it = this.items.get(key) ?? { track: e.track, cue: e.cue, plays: 0, completes: 0, drops: [0, 0, 0, 0] };
		it.plays++;
		if (e.completed) it.completes++;
		else it.drops[dropBucket(e.positionSec, e.durationSec)]++;
		this.items.set(key, it);
		this.events++;
		this.firstAt ??= now;
		return true;
	}

	/** 送る目安に達したか */
	due(now = Date.now()): boolean {
		return this.events >= FLUSH_EVENTS || (this.firstAt != null && now - this.firstAt >= FLUSH_MS);
	}

	get empty(): boolean {
		return this.items.size === 0;
	}

	/**
	 * 送る分を取り出す。サーバーが受け付ける形(STATS_MAX_ITEMS 行・1 行 STATS_MAX_PLAYS_PER_ITEM 回・
	 * 合計 STATS_MAX_PLAYS_PER_BEACON 回まで)に収まるだけ取り、残りは次に送る。空なら null
	 */
	take(): StatsPayload | null {
		if (!this.items.size) return null;
		const items: StatsItem[] = [];
		let total = 0;
		for (const [key, it] of this.items) {
			if (items.length >= STATS_MAX_ITEMS || total >= STATS_MAX_PLAYS_PER_BEACON) break;
			const n = Math.min(it.plays, STATS_MAX_PLAYS_PER_ITEM, STATS_MAX_PLAYS_PER_BEACON - total);
			const part = splitItem(it, n);
			items.push(part);
			total += part.plays;
			if (it.plays === 0) this.items.delete(key);
		}
		this.events = [...this.items.values()].reduce((n, it) => n + it.plays, 0);
		if (!this.items.size) this.firstAt = null;
		return { v: STATS_VERSION, items };
	}

	/** 保存用(localStorage)。送れなかった分を次に開いた時に送るため */
	toJSON(): { items: StatsItem[]; firstAt: number | null } {
		return { items: [...this.items.values()], firstAt: this.firstAt };
	}

	/** 保存しておいた分を足す(形の違う物は捨てる) */
	restore(raw: unknown, now = Date.now()): void {
		const r = raw as { items?: unknown; firstAt?: unknown } | null;
		if (!r || !Array.isArray(r.items)) return;
		for (const x of r.items) {
			const it = parseItem(x);
			if (!it) continue;
			const key = `${it.track}\0${it.cue}`;
			const cur = this.items.get(key);
			if (cur) {
				cur.plays += it.plays;
				cur.completes += it.completes;
				for (let i = 0; i < 4; i++) cur.drops[i] += it.drops[i];
			} else {
				this.items.set(key, it);
			}
			this.events += it.plays;
		}
		if (this.items.size) this.firstAt ??= typeof r.firstAt === 'number' ? Math.min(r.firstAt, now) : now;
	}
}

/** it から n 回分を切り出して返す(it からはその分を引く)。完全視聴から先に、次に離脱の早い方から */
function splitItem(it: StatsItem, n: number): StatsItem {
	const part: StatsItem = { track: it.track, cue: it.cue, plays: n, completes: 0, drops: [0, 0, 0, 0] };
	let left = n;
	const c = Math.min(it.completes, left);
	part.completes = c;
	it.completes -= c;
	left -= c;
	for (let i = 0; i < 4 && left > 0; i++) {
		const d = Math.min(it.drops[i], left);
		part.drops[i] = d;
		it.drops[i] -= d;
		left -= d;
	}
	it.plays -= n;
	return part;
}

const isCount = (n: unknown, max: number): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= max;

/**
 * 1 行の形を確かめる(サーバーの受け口と、保存した分の読み込みで使う)。
 * 完全視聴と離脱の合計が再生数を超える物・再生数が上限を超える物は捨てる
 */
export function parseItem(x: unknown, trackPattern?: RegExp): StatsItem | null {
	const r = x as Record<string, unknown> | null;
	if (!r || typeof r.track !== 'string' || r.track.length > 128 || (trackPattern && !trackPattern.test(r.track))) return null;
	if (typeof r.cue !== 'string' || !(STATS_CUES as readonly string[]).includes(r.cue)) return null;
	if (!isCount(r.plays, STATS_MAX_PLAYS_PER_ITEM) || r.plays === 0 || !isCount(r.completes, STATS_MAX_PLAYS_PER_ITEM)) return null;
	if (!Array.isArray(r.drops) || r.drops.length !== 4 || !r.drops.every((d) => isCount(d, STATS_MAX_PLAYS_PER_ITEM))) return null;
	const drops = r.drops as [number, number, number, number];
	if (r.completes + drops[0] + drops[1] + drops[2] + drops[3] > r.plays) return null;
	return { track: r.track, cue: r.cue as BgmCue, plays: r.plays, completes: r.completes, drops: [...drops] };
}

/** 完全視聴の割合(0〜1)。再生数が 0 なら null */
export function completionRate(plays: number, completes: number): number | null {
	return plays > 0 ? completes / plays : null;
}
