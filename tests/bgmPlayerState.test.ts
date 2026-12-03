// BGM広場のプレーヤー本体(src/routes/bgm/player.svelte.ts の BgmPlayer)の状態の扱い。
// audio 要素と fetch(/bgm/file)を差し替えて試す。runes($state)はテストでは素の値として扱う
// (vitest は svelte のコンパイラを通さないので、$state をただの関数として置く)。
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { BgmTrack } from '$lib/bgm';
import { rowsToRender } from '$lib/bgmPlayer';

vi.setConfig({ testTimeout: 30_000 });

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** audio 要素の代わり。play / pause のイベントは、ブラウザと同じく後から(タスクで)届く */
class FakeAudio extends EventTarget {
	static last: FakeAudio | null = null;
	src = '';
	paused = true;
	ended = false;
	loop = false;
	volume = 1;
	muted = false;
	preload = '';
	duration = NaN;
	private _t = 0;
	seeks: number[] = [];
	playCalls = 0;
	constructor() {
		super();
		FakeAudio.last = this;
	}
	get currentTime() {
		return this._t;
	}
	set currentTime(v: number) {
		this._t = v;
		this.seeks.push(v);
	}
	play() {
		this.playCalls++;
		this.paused = false;
		this.ended = false;
		setTimeout(() => this.dispatchEvent(new Event('playing')), 0);
		return Promise.resolve();
	}
	pause() {
		if (this.paused) return;
		this.paused = true;
		setTimeout(() => this.dispatchEvent(new Event('pause')), 0);
	}
	load() {}
	removeAttribute(name: string) {
		if (name === 'src') this.src = '';
	}
	/** 外から止められた(OS・イヤホンを抜いた等) */
	externalPause() {
		this.paused = true;
		this.dispatchEvent(new Event('pause'));
	}
	finish() {
		this.paused = true;
		this.ended = true;
		this.dispatchEvent(new Event('pause'));
		this.dispatchEvent(new Event('ended'));
	}
	fail() {
		this.dispatchEvent(new Event('error'));
	}
}

const track = (id: string, cues: Record<string, { sec: number }> = { mix: { sec: 60 }, intro: { sec: 5 } }): BgmTrack =>
	({ id, title: id, aiGenerated: false, tags: [], tempo: null, cues }) as unknown as BgmTrack;

const A = track('trk_a');
const B = track('trk_b');
const C = track('trk_c', { intro: { sec: 5 } });
const ALL = [A, B, C];

type FetchCall = { track: string; cue: string };
let calls: FetchCall[] = [];
/** 曲ごとに応答を遅らせる(古い要求の結果が後から届く状況を作る) */
let delays: Record<string, Promise<void>> = {};
let mod: typeof import('../src/routes/bgm/player.svelte');

beforeAll(async () => {
	vi.stubGlobal('$state', <T>(v: T) => v);
	mod = await import('../src/routes/bgm/player.svelte');
});

beforeEach(() => {
	calls = [];
	delays = {};
	FakeAudio.last = null;
	vi.stubGlobal('Audio', FakeAudio);
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: string) => {
			const u = new URL(input, 'https://humming-studio.com');
			const id = u.searchParams.get('track')!;
			const cue = u.searchParams.get('cue')!;
			calls.push({ track: id, cue });
			if (delays[id]) await delays[id];
			return new Response(JSON.stringify({ url: `https://s3.example/${id}/${cue}.mp3?n=${calls.length}`, expiresIn: 900 }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		})
	);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.stubGlobal('$state', <T>(v: T) => v);
});

function makePlayer(queue: BgmTrack[] = ALL) {
	const byId = new Map(ALL.map((t) => [t.id, t]));
	return new mod.BgmPlayer({
		track: (id) => byId.get(id),
		queue: () => queue.map((t) => t.id),
		order: () => ALL.map((t) => t.id),
		siteName: 'test'
	});
}

/** 鳴り始めるまで待つ */
async function settle() {
	for (let i = 0; i < 5; i++) await tick(0);
}

describe('BgmPlayer', () => {
	test('古い要求の結果で、後から押した曲の表示・音が巻き戻らない', async () => {
		const p = makePlayer();
		let releaseA: () => void = () => {};
		delays[A.id] = new Promise((r) => (releaseA = r));
		const first = p.play(A);
		const second = p.play(B);
		await second;
		releaseA();
		await first;
		await settle();
		expect(p.currentId).toBe(B.id);
		expect(FakeAudio.last!.src).toContain(`/${B.id}/`);
		expect(p.playing).toBe(true);
	});

	test('並びの最後の曲が終わったら止まる(先頭に戻って鳴らさない)', async () => {
		const p = makePlayer([A, B]);
		await p.play(B);
		await settle();
		FakeAudio.last!.finish();
		await settle();
		expect(p.playing).toBe(false);
		expect(p.currentId).toBe(B.id);
		expect(calls).toHaveLength(1);
	});

	test('一覧で描いていない曲(101 曲目以降)へも、次の曲・曲の終わりで進む(並びは描いている行ではなく全件)', async () => {
		// /bgm は一覧の先頭 LIST_STEP 曲だけを描くが、queue には絞り込み後の全件を渡す
		const many = Array.from({ length: 150 }, (_, i) => track(`trk_${String(i + 1).padStart(3, '0')}`));
		const byId = new Map(many.map((t) => [t.id, t]));
		const rendered = many.slice(0, rowsToRender(many.length, null, 'k'));
		const p = new mod.BgmPlayer({
			track: (id) => byId.get(id),
			queue: () => many.map((t) => t.id),
			order: () => many.map((t) => t.id),
			siteName: 'test'
		});
		await p.play(rendered[rendered.length - 1]);
		await settle();
		expect(p.currentId).toBe('trk_100');
		p.next();
		await tick(400);
		await settle();
		expect(p.currentId).toBe('trk_101');
		expect(rendered.some((t) => t.id === p.currentId)).toBe(false);
		expect(p.track?.title).toBe('trk_101');
		FakeAudio.last!.finish();
		await settle();
		expect(p.currentId).toBe('trk_102');
		expect(FakeAudio.last!.src).toContain('/trk_102/');
	});

	test('曲の終わりで次の曲へ(待ちなし)', async () => {
		const p = makePlayer([A, B]);
		await p.play(A);
		await settle();
		FakeAudio.last!.finish();
		await settle();
		expect(p.currentId).toBe(B.id);
		expect(calls.map((c) => c.track)).toEqual([A.id, B.id]);
	});

	test('一時停止・再開は、期限内なら URL を取り直さない。期限が切れていたら取り直して止めた位置から', async () => {
		const p = makePlayer();
		await p.play(A);
		await settle();
		p.position = 12;
		p.toggle(); // 止める
		await settle();
		expect(p.playing).toBe(false);
		p.toggle(); // 再開(期限内)
		await settle();
		expect(calls).toHaveLength(1);
		expect(p.playing).toBe(true);
		p.toggle();
		await settle();
		// 期限(15 分 - 1 分)を過ぎた
		const now = Date.now();
		vi.spyOn(Date, 'now').mockReturnValue(now + 15 * 60 * 1000);
		p.toggle();
		await settle();
		expect(calls).toHaveLength(2);
		expect(p.position).toBe(12);
		vi.restoreAllMocks();
	});

	test('鳴らしている途中の読み込み失敗は 1 回取り直す。直後にまた失敗したら案内を出して止める', async () => {
		const p = makePlayer();
		await p.play(A);
		await settle();
		FakeAudio.last!.fail();
		await settle();
		expect(calls).toHaveLength(2);
		expect(p.playing).toBe(true);
		FakeAudio.last!.fail();
		await settle();
		expect(calls).toHaveLength(2);
		expect(p.playing).toBe(false);
		expect(p.notice).toContain('再生できませんでした');
	});

	test('時間をおいた 2 度目の失敗(長い再生で期限切れに 2 度当たる)は、また取り直す', async () => {
		const p = makePlayer();
		await p.play(A);
		await settle();
		FakeAudio.last!.fail();
		await settle();
		const now = Date.now();
		vi.spyOn(Date, 'now').mockReturnValue(now + mod.RETRY_INTERVAL_MS + 1000);
		FakeAudio.last!.fail();
		await settle();
		expect(calls).toHaveLength(3);
		expect(p.playing).toBe(true);
		vi.restoreAllMocks();
	});

	test('止めている間の読み込み失敗(一時停止中のシーク等)では、勝手に鳴らし直さない', async () => {
		const p = makePlayer();
		await p.play(A);
		await settle();
		p.toggle();
		await settle();
		FakeAudio.last!.fail();
		await settle();
		expect(p.playing).toBe(false);
		expect(calls).toHaveLength(1);
		// 次に再生を押した時に取り直す
		p.toggle();
		await settle();
		expect(calls).toHaveLength(2);
	});

	test('「次へ」を続けて押すと、止まった曲の分だけ URL をもらう', async () => {
		const p = makePlayer();
		await p.play(A);
		await settle();
		p.next();
		p.next();
		expect(p.currentId).toBe(C.id); // 名前はすぐ替わる
		await tick(mod.SKIP_SETTLE_MS + 100);
		await settle();
		expect(calls.map((c) => c.track)).toEqual([A.id, C.id]);
	});

	test('待っている間に別の曲を押したら、待っていた曲の URL はもらわない', async () => {
		const p = makePlayer();
		await p.play(A);
		await settle();
		p.next(); // B を待つ
		await p.play(C);
		await tick(mod.SKIP_SETTLE_MS + 100);
		await settle();
		expect(calls.map((c) => c.track)).toEqual([A.id, C.id]);
		expect(p.currentId).toBe(C.id);
	});

	test('「…」から場面だけを鳴らしても、選んだ場面は変えない(次に押した曲はフル)', async () => {
		const p = makePlayer();
		await p.playCue(A, 'intro');
		await settle();
		expect(p.cue).toBe('intro');
		expect(p.adhoc).toBe(true);
		expect(p.wantedCue).toBe('mix');
		await p.play(B);
		await settle();
		expect(p.cue).toBe('mix');
		expect(p.adhoc).toBe(false);
		// プレーヤーで場面を選んだ時だけ、次の曲へ引き継ぐ
		p.setCue('intro');
		await settle();
		await p.play(A);
		expect(p.cue).toBe('intro');
	});

	test('読み込みの途中で外から止められたら、再生中の表示のまま残さない', async () => {
		const p = makePlayer();
		await p.play(A);
		await settle();
		FakeAudio.last!.dispatchEvent(new Event('waiting'));
		expect(p.loading).toBe(true);
		FakeAudio.last!.externalPause();
		expect(p.playing).toBe(false);
		expect(p.loading).toBe(false);
	});

	test('曲を替える時に自分で止めた pause は、止まった扱いにしない', async () => {
		const p = makePlayer();
		await p.play(A);
		await settle();
		await p.play(B);
		await settle();
		expect(p.playing).toBe(true);
		expect(p.currentId).toBe(B.id);
	});
});
