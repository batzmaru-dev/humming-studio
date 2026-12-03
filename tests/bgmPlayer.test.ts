// BGM広場の並び・絞り込み・再生の順番・キー操作(src/lib/bgmPlayer.ts の純関数)の確認。
import { describe, expect, test } from 'vitest';
import type { BgmTrack } from '$lib/bgm';
import {
	DEFAULT_SORT,
	EMPTY_FILTER,
	PREV_RESTART_SEC,
	filterTracks,
	interleaveByAi,
	keyAction,
	mainTags,
	nextTrackId,
	prevTrack,
	resolveCue,
	sortTracks
} from '$lib/bgmPlayer';

function track(id: string, over: Partial<BgmTrack> = {}): BgmTrack {
	return {
		id,
		title: id,
		tags: [],
		tempo: null,
		key: null,
		mode: null,
		aiGenerated: false,
		cues: { mix: { sec: 60, loopSec: null }, intro: { sec: 8, loopSec: null }, bed: { sec: 32, loopSec: 32 } },
		...over
	};
}

/** 本番と同じ形: 新しい順に、後から入った AI 生成の 99 曲が先頭に固まり、その後に 200 曲 */
const CATALOG: BgmTrack[] = [
	...Array.from({ length: 99 }, (_, i) => track(`ai_${i}`, { aiGenerated: true })),
	...Array.from({ length: 200 }, (_, i) => track(`hu_${i}`))
];

describe('既定の並び(おすすめ順)', () => {
	test('既定はおすすめ順', () => {
		expect(DEFAULT_SORT).toBe('mix');
	});

	test('先頭が AI 生成の曲ばかりにならない(先頭は AI 生成ではない曲。どこを切っても AI 生成は全体の割合に近い)', () => {
		const list = sortTracks(CATALOG, DEFAULT_SORT);
		expect(list).toHaveLength(299);
		expect(new Set(list.map((t) => t.id)).size).toBe(299);
		expect(list[0].aiGenerated).toBe(false);
		const first20 = list.slice(0, 20).filter((t) => t.aiGenerated).length;
		expect(first20).toBeGreaterThanOrEqual(5);
		expect(first20).toBeLessThanOrEqual(8); // 99/299 ≒ 33% → 20 曲中 6〜7 曲
		// AI 生成の曲が 2 曲続かない(人数の多い方が間に入る)
		for (let i = 1; i < list.length; i++) expect(list[i].aiGenerated && list[i - 1].aiGenerated).toBe(false);
	});

	test('それぞれの中の順番(新しい順)は保つ', () => {
		const list = sortTracks(CATALOG, 'mix');
		const ai = list.filter((t) => t.aiGenerated).map((t) => t.id);
		const hu = list.filter((t) => !t.aiGenerated).map((t) => t.id);
		expect(ai).toEqual(CATALOG.filter((t) => t.aiGenerated).map((t) => t.id));
		expect(hu).toEqual(CATALOG.filter((t) => !t.aiGenerated).map((t) => t.id));
	});

	test('片方しか無い時は、そのまま', () => {
		const onlyAi = CATALOG.slice(0, 3);
		expect(interleaveByAi(onlyAi).map((t) => t.id)).toEqual(['ai_0', 'ai_1', 'ai_2']);
		expect(interleaveByAi([])).toEqual([]);
	});

	test('元の配列は変えない', () => {
		const before = CATALOG.map((t) => t.id);
		sortTracks(CATALOG, 'mix');
		sortTracks(CATALOG, 'title');
		expect(CATALOG.map((t) => t.id)).toEqual(before);
	});
});

describe('ほかの並び', () => {
	const list = [
		track('a', { title: 'う', tempo: 120 }),
		track('b', { title: 'あ', tempo: null }),
		track('c', { title: 'い', tempo: 80 }),
		track('d', { title: 'え', tempo: 120 })
	];
	test('新しい順はカタログのまま', () => {
		expect(sortTracks(list, 'new').map((t) => t.id)).toEqual(['a', 'b', 'c', 'd']);
	});
	test('テンポ順。テンポの無い曲は最後、同じテンポはカタログの順', () => {
		expect(sortTracks(list, 'slow').map((t) => t.id)).toEqual(['c', 'a', 'd', 'b']);
		expect(sortTracks(list, 'fast').map((t) => t.id)).toEqual(['a', 'd', 'c', 'b']);
	});
	test('スターの多い順。同じ数はカタログの順', () => {
		expect(sortTracks(list, 'stars', { c: 3, d: 3, b: 1 }).map((t) => t.id)).toEqual(['c', 'd', 'b', 'a']);
	});
	test('曲名順', () => {
		expect(sortTracks(list, 'title').map((t) => t.id)).toEqual(['b', 'c', 'a', 'd']);
	});
});

describe('絞り込み', () => {
	const list = [
		track('a', { title: '朝のラジオ', tags: [{ key: '雰囲気', value: '明るい' }], aiGenerated: true }),
		track('b', { title: '夜のカフェ', tags: [{ key: '雰囲気', value: '落ち着いた' }] }),
		track('c', { title: '昼の散歩', tags: [{ key: '雰囲気', value: '明るい' }, { key: '用途', value: 'エンディング' }] })
	];
	const ids = (l: BgmTrack[]) => l.map((t) => t.id);

	test('検索は曲名とタグ。並びは保つ', () => {
		expect(ids(filterTracks(list, { ...EMPTY_FILTER, query: 'カフェ' }))).toEqual(['b']);
		expect(ids(filterTracks(list, { ...EMPTY_FILTER, query: '明るい' }))).toEqual(['a', 'c']);
	});
	test('タグ・作り方・スターを付けた曲だけ', () => {
		expect(ids(filterTracks(list, { ...EMPTY_FILTER, selected: { 雰囲気: '明るい', 用途: '' } }))).toEqual(['a', 'c']);
		expect(ids(filterTracks(list, { ...EMPTY_FILTER, ai: 'other' }))).toEqual(['b', 'c']);
		expect(ids(filterTracks(list, { ...EMPTY_FILTER, ai: 'ai' }))).toEqual(['a']);
		expect(ids(filterTracks(list, { ...EMPTY_FILTER, starredOnly: true, starred: new Set(['c', 'zzz']) }))).toEqual(['c']);
		expect(ids(filterTracks(list, { ...EMPTY_FILTER, starredOnly: false, starred: new Set(['c']) }))).toEqual(['a', 'b', 'c']);
	});
	test('行に出す主なタグは 雰囲気 → 用途 の順で、「生成」は出さない', () => {
		const t = track('x', {
			tags: [
				{ key: '生成', value: 'AI(ACE-Step)' },
				{ key: 'ジャンル', value: 'ジャズ' },
				{ key: '用途', value: 'オープニング' },
				{ key: '雰囲気', value: '明るい' }
			]
		});
		expect(mainTags(t)).toEqual(['明るい', 'オープニング']);
	});
});

describe('再生の順番', () => {
	const order = ['a', 'b', 'c', 'd', 'e'];

	test('次の曲・前の曲は、いま見えている並びに従う', () => {
		const queue = ['a', 'c', 'e']; // b と d は絞り込みで消えている
		expect(nextTrackId(queue, 'a', order)).toBe('c');
		expect(nextTrackId(queue, 'c', order)).toBe('e');
		expect(prevTrack(queue, 'e', 0, order)).toEqual({ id: 'c', restart: false });
	});

	test('最後の曲の次は無い(止まる)。何も選んでいなければ先頭から', () => {
		expect(nextTrackId(order, 'e', order)).toBeNull();
		expect(nextTrackId(order, null, order)).toBe('a');
		expect(nextTrackId([], 'a', order)).toBeNull();
	});

	test('今の曲が絞り込みで外れたら、絞る前の並びで今の曲より後にある、残っている曲へ', () => {
		const queue = ['a', 'd', 'e']; // 再生中の c が外れた
		expect(nextTrackId(queue, 'c', order)).toBe('d');
		expect(prevTrack(queue, 'c', 0, order)).toEqual({ id: 'a', restart: false });
		expect(nextTrackId(['a', 'b'], 'c', order)).toBeNull(); // 後ろに残っている曲が無い
		expect(nextTrackId(queue, 'zzz', order)).toBe('a'); // どこにも無い曲(カタログから消えた等)は先頭へ
	});

	test(`前へ: ${PREV_RESTART_SEC} 秒より先まで聴いていたら、前の曲ではなく今の曲の頭へ。先頭の曲でも頭へ`, () => {
		expect(prevTrack(order, 'c', PREV_RESTART_SEC + 0.1, order)).toEqual({ id: 'c', restart: true });
		expect(prevTrack(order, 'c', PREV_RESTART_SEC, order)).toEqual({ id: 'b', restart: false });
		expect(prevTrack(order, 'a', 0, order)).toEqual({ id: 'a', restart: true });
	});

	test('並び替えの後の並びに従う(既定の並びで次へ進むと AI 生成と交互になる)', () => {
		const queue = sortTracks(CATALOG, 'mix').map((t) => t.id);
		const first = queue[0];
		const second = nextTrackId(queue, first, queue);
		expect(second).toBe(queue[1]);
	});
});

describe('その曲に無い場面を選んだ時', () => {
	test('選んだ場面があればそれ、無ければ フル → オープニング → トーク用ループ → エンディング → コーナー転換 の順で代わり', () => {
		const full = track('a');
		expect(resolveCue(full, 'bed')).toBe('bed');
		const noBed = track('b', { cues: { mix: { sec: 60, loopSec: null }, sting: { sec: 3, loopSec: null } } });
		expect(resolveCue(noBed, 'bed')).toBe('mix');
		const onlySting = track('c', { cues: { sting: { sec: 3, loopSec: null } } });
		expect(resolveCue(onlySting, 'intro')).toBe('sting');
		const noMix = track('d', { cues: { outro: { sec: 12, loopSec: null }, intro: { sec: 8, loopSec: null } } });
		expect(resolveCue(noMix, 'mix')).toBe('intro');
	});
	test('再生できるファイルが 1 つも無い曲は null', () => {
		expect(resolveCue(track('e', { cues: {} }), 'mix')).toBeNull();
	});
});

describe('キー操作', () => {
	const body = { tagName: 'BODY' };
	test('Space / K で再生・一時停止、← → で戻す・進める、Shift+N / P で次・前、M で消音、/ で検索', () => {
		expect(keyAction({ key: ' ', target: body })).toBe('toggle');
		expect(keyAction({ key: 'k', target: body })).toBe('toggle');
		expect(keyAction({ key: 'ArrowLeft', target: body })).toBe('back');
		expect(keyAction({ key: 'ArrowRight', target: body })).toBe('forward');
		expect(keyAction({ key: 'N', shiftKey: true, target: body })).toBe('next');
		expect(keyAction({ key: 'P', shiftKey: true, target: body })).toBe('prev');
		expect(keyAction({ key: 'n', target: body })).toBeNull();
		expect(keyAction({ key: 'm', target: body })).toBe('mute');
		expect(keyAction({ key: '/', target: body })).toBe('search');
	});
	test('文字を打っている時(検索欄・選択肢・contenteditable)は何もしない', () => {
		for (const target of [
			{ tagName: 'INPUT', type: 'search' },
			{ tagName: 'INPUT', type: 'text' },
			{ tagName: 'TEXTAREA' },
			{ tagName: 'SELECT' },
			{ tagName: 'DIV', isContentEditable: true }
		]) {
			for (const key of [' ', 'k', 'ArrowLeft', 'm', '/']) expect(keyAction({ key, target })).toBeNull();
		}
	});
	test('⌘ / Ctrl / Alt を押している時は、ブラウザの操作に任せる', () => {
		expect(keyAction({ key: 'ArrowLeft', metaKey: true, target: body })).toBeNull();
		expect(keyAction({ key: ' ', ctrlKey: true, target: body })).toBeNull();
		expect(keyAction({ key: 'k', altKey: true, target: body })).toBeNull();
	});
	test('キーボードで選んだボタンの上の Space はボタンを押す。マウスで押した後のボタンでは再生・一時停止', () => {
		expect(keyAction({ key: ' ', target: { tagName: 'BUTTON' }, focusVisible: true })).toBeNull();
		expect(keyAction({ key: ' ', target: { tagName: 'BUTTON' }, focusVisible: false })).toBe('toggle');
		// 曲名のボタンの上の Space は、そのボタンを押す(= その曲を再生。今の曲の一時停止にしない)
		expect(keyAction({ key: ' ', target: { tagName: 'BUTTON', rowMain: true }, focusVisible: true })).toBeNull();
	});
	test('シークバー・音量のつまみの上の ← → はつまみに任せる', () => {
		expect(keyAction({ key: 'ArrowLeft', target: { tagName: 'INPUT', type: 'range' } })).toBeNull();
		expect(keyAction({ key: 'ArrowRight', target: { tagName: 'DIV', role: 'slider' } })).toBeNull();
		expect(keyAction({ key: ' ', target: { tagName: 'INPUT', type: 'range' }, focusVisible: false })).toBe('toggle');
	});
});
