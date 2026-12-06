// BGM広場のキュー($lib/bgmQueue.ts)と、再生の計測のためる側($lib/bgmStats.ts)の純関数。
import { describe, expect, test } from 'vitest';
import {
	HISTORY_MAX,
	QUEUE_MAX,
	chooseNext,
	choosePrev,
	pushHistory,
	queueAppend,
	queueInsertNext,
	queueMove,
	queueRemoveAt,
	sanitizeQueue,
	upcomingFromList
} from '$lib/bgmQueue';
import {
	COUNT_MIN_SEC,
	FLUSH_EVENTS,
	FLUSH_MS,
	STATS_MAX_PLAYS_PER_BEACON,
	STATS_MAX_PLAYS_PER_ITEM,
	StatsBuffer,
	completionRate,
	dropBucket,
	parseItem,
	type PlayedEntry
} from '$lib/bgmStats';

describe('キューの操作', () => {
	test('「次に再生」は先頭、「キューに追加」は末尾', () => {
		let q: string[] = [];
		q = queueAppend(q, 'a');
		q = queueAppend(q, 'b');
		q = queueInsertNext(q, 'c');
		expect(q).toEqual(['c', 'a', 'b']);
	});

	test('同じ曲を何度でも入れられる(続けて 2 回聴きたい人がいる)', () => {
		expect(queueAppend(queueAppend([], 'a'), 'a')).toEqual(['a', 'a']);
	});

	test('満杯なら「キューに追加」は入れない。「次に再生」は末尾を押し出して入れる', () => {
		const full = Array.from({ length: QUEUE_MAX }, (_, i) => `t${i}`);
		expect(queueAppend(full, 'x')).toEqual(full);
		const next = queueInsertNext(full, 'x');
		expect(next).toHaveLength(QUEUE_MAX);
		expect(next[0]).toBe('x');
		expect(next[QUEUE_MAX - 1]).toBe(`t${QUEUE_MAX - 2}`);
	});

	test('外す・並べ替え(範囲の外は何もしない・端に寄せる)', () => {
		expect(queueRemoveAt(['a', 'b', 'c'], 1)).toEqual(['a', 'c']);
		expect(queueRemoveAt(['a', 'b'], 5)).toEqual(['a', 'b']);
		expect(queueMove(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
		expect(queueMove(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
		expect(queueMove(['a', 'b', 'c'], 1, 99)).toEqual(['a', 'c', 'b']);
		expect(queueMove(['a', 'b'], 7, 0)).toEqual(['a', 'b']);
	});

	test('読み込み: 形の違う物・カタログから消えた曲を外す', () => {
		const has = (id: string) => id !== 'gone';
		expect(sanitizeQueue(['a', 3, null, 'gone', 'b', 'a'], has)).toEqual(['a', 'b', 'a']);
		expect(sanitizeQueue('a,b', has)).toEqual([]);
		expect(sanitizeQueue(null, has)).toEqual([]);
		expect(sanitizeQueue(Array.from({ length: QUEUE_MAX + 5 }, () => 'a'), has)).toHaveLength(QUEUE_MAX);
	});

	test('履歴は同じ曲が続く時は足さず、HISTORY_MAX を超えたら古い物から捨てる', () => {
		expect(pushHistory(['a'], 'a')).toEqual(['a']);
		let h: string[] = [];
		for (let i = 0; i < HISTORY_MAX + 3; i++) h = pushHistory(h, `t${i}`);
		expect(h).toHaveLength(HISTORY_MAX);
		expect(h[0]).toBe('t3');
	});
});

describe('次の曲・前の曲の決め方', () => {
	const visible = ['a', 'b', 'c', 'd'];
	const order = visible;

	test('キューに曲があれば先頭。空なら並びの「最後に並びから鳴らした曲」の次', () => {
		expect(chooseNext({ upNext: ['x', 'y'], visible, order, contextId: 'a', currentId: 'a' })).toEqual({ id: 'x', fromQueue: true });
		// キューの曲 x を鳴らしている間も、並びの続きは a の次(b)
		expect(chooseNext({ upNext: [], visible, order, contextId: 'a', currentId: 'x' })).toEqual({ id: 'b', fromQueue: false });
		expect(chooseNext({ upNext: [], visible, order, contextId: null, currentId: 'c' })).toEqual({ id: 'd', fromQueue: false });
		expect(chooseNext({ upNext: [], visible, order, contextId: 'd', currentId: 'd' })).toBeNull();
	});

	test('「前へ」: 3 秒より先なら頭へ。履歴があれば鳴らした順に戻る(消えた曲は飛ばす)。無ければ並びの前', () => {
		const has = (id: string) => id !== 'gone';
		expect(choosePrev({ history: ['a'], visible, order, currentId: 'c', positionSec: 10 }, has)).toEqual({ id: 'c', restart: true, popped: 0 });
		expect(choosePrev({ history: ['a', 'x'], visible, order, currentId: 'c', positionSec: 1 }, has)).toEqual({ id: 'x', restart: false, popped: 1 });
		expect(choosePrev({ history: ['a', 'gone'], visible, order, currentId: 'c', positionSec: 1 }, has)).toEqual({ id: 'a', restart: false, popped: 2 });
		expect(choosePrev({ history: [], visible, order, currentId: 'c', positionSec: 1 }, has)).toMatchObject({ id: 'b', restart: false });
	});

	test('キューの後に流れる曲の表示は、並びの続きを n 曲まで', () => {
		expect(upcomingFromList({ visible, order, contextId: 'a', currentId: 'x' }, 2)).toEqual(['b', 'c']);
		expect(upcomingFromList({ visible, order, contextId: 'c', currentId: 'c' }, 5)).toEqual(['d']);
	});
});

describe('再生の計測(ブラウザでためる側)', () => {
	const play = (over: Partial<PlayedEntry> = {}): PlayedEntry => ({
		track: 'trk_a',
		cue: 'mix',
		listenedSec: 30,
		completed: false,
		positionSec: 30,
		durationSec: 100,
		...over
	});

	test('3 秒未満は数えない。3 秒以上は再生数', () => {
		const b = new StatsBuffer();
		expect(b.add(play({ listenedSec: COUNT_MIN_SEC - 0.01 }))).toBe(false);
		expect(b.empty).toBe(true);
		expect(b.add(play({ listenedSec: COUNT_MIN_SEC }))).toBe(true);
		expect(b.take()?.items).toEqual([{ track: 'trk_a', cue: 'mix', plays: 1, completes: 1 - 1, drops: [0, 1, 0, 0] }]);
	});

	test('最後まで聴いた再生は完全視聴。途中で終わった再生は位置で 4 つに分ける', () => {
		const b = new StatsBuffer();
		b.add(play({ completed: true, positionSec: 100 }));
		b.add(play({ positionSec: 5 }));
		b.add(play({ positionSec: 25 }));
		b.add(play({ positionSec: 60 }));
		b.add(play({ positionSec: 99 }));
		b.add(play({ cue: 'bed', completed: true }));
		const items = b.take()!.items;
		expect(items).toContainEqual({ track: 'trk_a', cue: 'mix', plays: 5, completes: 1, drops: [1, 1, 1, 1] });
		expect(items).toContainEqual({ track: 'trk_a', cue: 'bed', plays: 1, completes: 1, drops: [0, 0, 0, 0] });
		expect(b.empty).toBe(true);
	});

	test('区切りの境目と、長さが分からない時', () => {
		expect([0, 24.9, 25, 49.9, 50, 75, 100, 120].map((p) => dropBucket(p, 100))).toEqual([0, 0, 1, 1, 2, 3, 3, 3]);
		expect(dropBucket(10, 0)).toBe(0);
		expect(dropBucket(NaN, 100)).toBe(0);
	});

	test('件数(FLUSH_EVENTS)か時間(FLUSH_MS)で送る目安に達する', () => {
		const b = new StatsBuffer();
		const t0 = 1_000_000;
		b.add(play(), t0);
		expect(b.due(t0 + 1000)).toBe(false);
		expect(b.due(t0 + FLUSH_MS)).toBe(true);
		const c = new StatsBuffer();
		for (let i = 0; i < FLUSH_EVENTS; i++) c.add(play(), t0);
		expect(c.due(t0)).toBe(true);
	});

	test('1 回に送るのは、サーバーが受け付ける形(1 行・合計の再生数の上限)に収まるだけ。残りは次に送る', () => {
		const b = new StatsBuffer();
		for (let i = 0; i < STATS_MAX_PLAYS_PER_BEACON + 3; i++) b.add(play({ track: `trk_${i}` }));
		const first = b.take()!;
		expect(first.items).toHaveLength(STATS_MAX_PLAYS_PER_BEACON);
		expect(first.items.every((it) => parseItem(it) != null)).toBe(true);
		expect(b.take()!.items).toHaveLength(3);
		expect(b.take()).toBeNull();
	});

	test('同じ曲が 1 行の上限を超えてたまったら、分けて送る(完全視聴・離脱の数も分ける)', () => {
		const b = new StatsBuffer();
		const n = STATS_MAX_PLAYS_PER_ITEM + 5;
		for (let i = 0; i < n; i++) b.add(play({ completed: i < 3, positionSec: 10 }));
		const parts = [b.take()!, b.take()!].flatMap((p) => p.items);
		expect(b.take()).toBeNull();
		expect(parts.every((it) => parseItem(it) != null)).toBe(true);
		expect(parts.map((it) => it.plays)).toEqual([STATS_MAX_PLAYS_PER_ITEM, 5]);
		expect(parts.reduce((s, it) => s + it.completes, 0)).toBe(3);
		expect(parts.reduce((s, it) => s + it.drops[0], 0)).toBe(n - 3);
	});

	test('保存した分を読み戻すと足し合わせる(形の違う物は捨てる)', () => {
		const a = new StatsBuffer();
		a.add(play());
		const saved = JSON.parse(JSON.stringify(a.toJSON()));
		const b = new StatsBuffer();
		b.add(play({ completed: true }));
		b.restore(saved);
		b.restore({ items: [{ track: 'trk_a', cue: 'nope', plays: 1, completes: 0, drops: [1, 0, 0, 0] }] });
		b.restore('junk');
		expect(b.take()!.items).toEqual([{ track: 'trk_a', cue: 'mix', plays: 2, completes: 1, drops: [0, 1, 0, 0] }]);
	});

	test('受け口の形の確かめ: 場面・数の範囲・完全視聴と離脱の合計が再生数を超えない', () => {
		const ok = { track: 'trk_a', cue: 'mix', plays: 2, completes: 1, drops: [1, 0, 0, 0] };
		expect(parseItem(ok)).toEqual(ok);
		expect(parseItem({ ...ok, cue: 'loop' })).toBeNull();
		expect(parseItem({ ...ok, plays: 0, completes: 0, drops: [0, 0, 0, 0] })).toBeNull();
		expect(parseItem({ ...ok, plays: 1.5 })).toBeNull();
		expect(parseItem({ ...ok, completes: 2 })).toBeNull();
		expect(parseItem({ ...ok, drops: [1, 0, 0] })).toBeNull();
		expect(parseItem({ ...ok, plays: STATS_MAX_PLAYS_PER_ITEM + 1, completes: 0, drops: [STATS_MAX_PLAYS_PER_ITEM + 1, 0, 0, 0] })).toBeNull();
		expect(parseItem({ ...ok, track: 'bad id' }, /^trk_[a-z0-9_]+$/)).toBeNull();
	});

	test('完全視聴の割合は表示の時に計算する', () => {
		expect(completionRate(4, 1)).toBe(0.25);
		expect(completionRate(0, 0)).toBeNull();
	});
});
