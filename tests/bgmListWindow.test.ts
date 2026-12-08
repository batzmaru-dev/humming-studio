// BGM広場の一覧を少しずつ描く数の決め方(src/lib/bgmPlayer.ts の listKey・rowsToRender・moreRows・syncListWindow)の確認。
import { describe, expect, test } from 'vitest';
import { AUTO_MORE_LIMIT, canAutoMore, LIST_STEP, listKey, moreRows, rowsToRender, syncListWindow } from '$lib/bgmPlayer';

const base = { query: '', selected: {}, ai: 'all' as const, starredOnly: false };

describe('rowsToRender', () => {
	test('最初は LIST_STEP(100)曲。サーバーとブラウザで同じ数になるよう、win が無い時は必ずこれ', () => {
		expect(LIST_STEP).toBe(100);
		expect(rowsToRender(3000, null, listKey(base, 'mix'))).toBe(100);
	});

	test('曲が LIST_STEP より少ない時は全部、0 曲なら 0', () => {
		expect(rowsToRender(42, null, 'k')).toBe(42);
		expect(rowsToRender(0, null, 'k')).toBe(0);
		expect(rowsToRender(0, { key: 'k', count: 300 }, 'k')).toBe(0);
	});

	test('今の条件で足した数を使う。全件を超えない', () => {
		expect(rowsToRender(3000, { key: 'k', count: 300 }, 'k')).toBe(300);
		expect(rowsToRender(250, { key: 'k', count: 300 }, 'k')).toBe(250);
	});

	test('条件が違う(鍵が違う)時は LIST_STEP に戻す', () => {
		expect(rowsToRender(3000, { key: 'old', count: 900 }, 'new')).toBe(100);
	});
});

describe('moreRows', () => {
	test('LIST_STEP ずつ足し、全件で止まる', () => {
		expect(moreRows(100, 3000)).toBe(200);
		expect(moreRows(2950, 3000)).toBe(3000);
		expect(moreRows(3000, 3000)).toBe(3000);
	});
});

describe('listKey', () => {
	test('検索・タグ・作り方・スターだけ・並びのどれが変わっても違う鍵になる', () => {
		const k = listKey(base, 'mix');
		expect(listKey({ ...base, query: '夜' }, 'mix')).not.toBe(k);
		expect(listKey({ ...base, selected: { 雰囲気: '明るい' } }, 'mix')).not.toBe(k);
		expect(listKey({ ...base, ai: 'ai' }, 'mix')).not.toBe(k);
		expect(listKey({ ...base, starredOnly: true }, 'mix')).not.toBe(k);
		expect(listKey(base, 'title')).not.toBe(k);
	});

	test('選んでいないタグ・前後の空白・タグを選んだ順では変わらない', () => {
		const k = listKey(base, 'mix');
		expect(listKey({ ...base, selected: { 雰囲気: '' } }, 'mix')).toBe(k);
		expect(listKey({ ...base, query: '  ' }, 'mix')).toBe(k);
		// 絞り込み(filterTracks)は大文字・小文字を区別しないので、鍵も区別しない(結果が同じなのに 100 に戻さない)
		expect(listKey({ ...base, query: 'Rock' }, 'mix')).toBe(listKey({ ...base, query: 'rock ' }, 'mix'));
		expect(listKey({ ...base, selected: { 雰囲気: '明るい', 用途: 'OP' } }, 'mix')).toBe(
			listKey({ ...base, selected: { 用途: 'OP', 雰囲気: '明るい' } }, 'mix')
		);
	});
});

describe('syncListWindow', () => {
	test('鍵が同じなら残し、違えば捨てる(条件を元に戻した時に前の数がよみがえらない)', () => {
		const win = { key: 'a', count: 500 };
		expect(syncListWindow(win, 'a')).toBe(win);
		expect(syncListWindow(win, 'b')).toBeNull();
		expect(syncListWindow(null, 'a')).toBeNull();
		// a で 500 まで足す → b に替える(捨てる)→ a に戻す: 100 から
		const afterB = syncListWindow(win, 'b');
		expect(rowsToRender(3000, syncListWindow(afterB, 'a'), 'a')).toBe(100);
	});
});

describe('canAutoMore', () => {
	test('自動で足すのは AUTO_MORE_LIMIT 曲まで。その先はボタンだけ(End キーでフッターに着けるように)', () => {
		expect(AUTO_MORE_LIMIT).toBeGreaterThanOrEqual(LIST_STEP);
		expect(canAutoMore(100, 3000)).toBe(true);
		expect(canAutoMore(AUTO_MORE_LIMIT - LIST_STEP, 3000)).toBe(true);
		expect(canAutoMore(AUTO_MORE_LIMIT, 3000)).toBe(false);
		// ボタンで先まで出した後も、自動では足さない
		expect(canAutoMore(AUTO_MORE_LIMIT + LIST_STEP, 3000)).toBe(false);
	});

	test('出し切ったら足さない', () => {
		expect(canAutoMore(375, 375)).toBe(false);
		expect(canAutoMore(0, 0)).toBe(false);
	});

	test('100 曲ずつ自動で足していくと、AUTO_MORE_LIMIT でちょうど止まる', () => {
		let n = rowsToRender(3000, null, 'k');
		while (canAutoMore(n, 3000)) n = moreRows(n, 3000);
		expect(n).toBe(AUTO_MORE_LIMIT);
	});
});
