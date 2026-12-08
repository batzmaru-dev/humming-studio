// BGM広場の再生の計測を、ブラウザでためて送る係(src/routes/bgm/statsReporter.ts)。
// localStorage・navigator.sendBeacon・navigator.locks(Web Locks)を差し替えて試す。
// 同じ localStorage を共有する 2 つの StatsReporter を、同じブラウザの 2 つのタブとみなす。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FLUSH_EVENTS, FLUSH_MS, STATS_MAX_PLAYS_PER_BEACON, type PlayedEntry } from '$lib/bgmStats';
import { StatsReporter } from '../src/routes/bgm/statsReporter';

let store: Map<string, string>;
let sent: { url: string; body: { v: number; items: { plays: number; completes: number; drops: number[] }[] }; type: string }[];
let accept = true;
/** 持たれているロックの名前 */
let held: Set<string>;

beforeEach(() => {
	store = new Map();
	sent = [];
	accept = true;
	held = new Set();
	vi.stubGlobal('localStorage', {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => void store.set(k, v),
		removeItem: (k: string) => void store.delete(k),
		key: (i: number) => [...store.keys()][i] ?? null,
		get length() {
			return store.size;
		}
	});
	const locks = {
		async request(name: string, a: unknown, b?: unknown) {
			const opts = (typeof a === 'function' ? {} : a) as { ifAvailable?: boolean };
			const cb = (typeof a === 'function' ? a : b) as (lock: unknown) => unknown;
			if (held.has(name)) {
				if (opts.ifAvailable) return cb(null);
				throw new Error('test: waiting for a held lock is not modeled');
			}
			held.add(name);
			const r = cb({ name });
			if (r instanceof Promise) {
				void r.finally(() => held.delete(name));
				return undefined;
			}
			held.delete(name);
			return r;
		}
	};
	vi.stubGlobal('navigator', {
		locks,
		sendBeacon: (url: string, blob: Blob) => {
			if (!accept) return false;
			const entry = { url, body: null as never, type: blob.type };
			sent.push(entry);
			void blob.text().then((t) => (entry.body = JSON.parse(t)));
			return true;
		}
	});
	vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const play = (over: Partial<PlayedEntry> = {}): PlayedEntry => ({
	track: 'trk_a',
	cue: 'mix',
	listenedSec: 30,
	completed: false,
	positionSec: 30,
	durationSec: 100,
	...over
});
const settle = () => new Promise((r) => setTimeout(r, 0));
const totalPlays = () => sent.reduce((n, s) => n + s.body.items.reduce((m, it) => m + it.plays, 0), 0);
/** タブを開く(load まで) */
async function openTab() {
	const r = new StatsReporter();
	await r.load();
	await settle();
	return r;
}
/** タブが消された(pagehide も来ない。ロックだけが外れる) */
async function killTab(r: StatsReporter) {
	r.destroy();
	await settle();
}

describe('StatsReporter', () => {
	test('ためて、flush で sendBeacon(text/plain)を 1 回。送ったら控えを消す', async () => {
		const r = await openTab();
		r.record(play());
		r.record(play({ completed: true }));
		r.record(play({ listenedSec: 1 })); // 3 秒未満は数えない
		expect(sent).toHaveLength(0);
		expect([...store.keys()].some((k) => k.startsWith('bgm-hiroba:stats-pending:'))).toBe(true);
		r.flush();
		await settle();
		expect(sent).toHaveLength(1);
		expect(sent[0].url).toBe('/bgm/stats');
		expect(sent[0].type).toBe('text/plain');
		expect(sent[0].body).toEqual({ v: 1, items: [{ track: 'trk_a', cue: 'mix', plays: 2, completes: 1, drops: [0, 1, 0, 0] }] });
		expect([...store.keys()].some((k) => k.startsWith('bgm-hiroba:stats-pending:'))).toBe(false);
		r.flush(); // 空なら送らない
		expect(sent).toHaveLength(1);
		r.destroy();
	});

	test('FLUSH_EVENTS 件たまったら、ページを離れなくても送る', async () => {
		const r = await openTab();
		for (let i = 0; i < FLUSH_EVENTS; i++) r.record(play());
		expect(sent).toHaveLength(1);
		r.destroy();
	});

	test('最初にためてから FLUSH_MS たったら送る', () => {
		vi.useFakeTimers();
		const r = new StatsReporter();
		r.record(play());
		vi.advanceTimersByTime(FLUSH_MS - 1000);
		expect(sent).toHaveLength(0);
		vi.advanceTimersByTime(2000);
		expect(sent).toHaveLength(1);
		r.destroy();
	});

	test('1 回に送れる量を超えてためていたら、分けて全部送る', async () => {
		const r = await openTab();
		r.saveOpen(null);
		for (let i = 0; i < STATS_MAX_PLAYS_PER_BEACON + 5; i++) (r as unknown as { buf: { add(e: PlayedEntry): void } }).buf.add(play({ track: `trk_${i}` }));
		r.flush();
		await settle();
		expect(sent).toHaveLength(2);
		expect(totalPlays()).toBe(STATS_MAX_PLAYS_PER_BEACON + 5);
		r.destroy();
	});

	test('ブラウザが受け付けなかった分は控え、タブが消えた後に開いたタブが送る', async () => {
		accept = false;
		vi.stubGlobal('fetch', undefined);
		const a = await openTab();
		a.record(play());
		a.flush();
		expect(sent).toHaveLength(0);
		await killTab(a);
		accept = true;
		const b = await openTab();
		expect(sent).toHaveLength(1);
		expect(totalPlays()).toBe(1);
		b.destroy();
	});

	test('隠れた時の控え(聴きかけ)は、タブが戻らずに消えたら「その位置で離れた」として 1 回数える', async () => {
		const a = await openTab();
		a.saveOpen(play({ positionSec: 80 }));
		await killTab(a);
		const b = await openTab();
		expect(sent[0].body).toEqual({ v: 1, items: [{ track: 'trk_a', cue: 'mix', plays: 1, completes: 0, drops: [0, 0, 0, 1] }] });
		expect([...store.keys()].some((k) => k.startsWith('bgm-hiroba:stats-open:'))).toBe(false);
		const c = await openTab(); // 3 つ目のタブは、もう引き取らない
		expect(sent).toHaveLength(1);
		b.destroy();
		c.destroy();
	});

	test('戻って続きを聴いて締めた時は、控えを消す(二重に数えない)', async () => {
		const a = await openTab();
		a.saveOpen(play({ positionSec: 20 }));
		a.record(play({ completed: true, positionSec: 100 }));
		a.flush();
		await killTab(a);
		const b = await openTab();
		expect(sent).toHaveLength(1); // a の 1 回だけ
		b.destroy();
	});

	test('2 つのタブ: 開いているタブがためている分を、もう 1 つのタブは送らない', async () => {
		const a = await openTab();
		a.record(play());
		const b = await openTab();
		expect(sent).toHaveLength(0);
		a.flush();
		b.flush();
		await settle();
		expect(totalPlays()).toBe(1);
		a.destroy();
		b.destroy();
	});

	test('2 つのタブ: 裏で鳴らしているタブの控えを、もう 1 つのタブは数えない。消すこともしない', async () => {
		const a = await openTab();
		a.saveOpen(play({ positionSec: 40 })); // a が隠れた
		const b = await openTab();
		b.record(play({ track: 'trk_b' })); // b の再生(a の控えを消さない)
		b.flush();
		a.record(play({ completed: true })); // a は裏で最後まで鳴った
		a.flush();
		await settle();
		expect(totalPlays()).toBe(2);
		expect(sent.flatMap((s) => s.body.items).find((it) => (it as unknown as { track: string }).track === 'trk_a')).toMatchObject({ completes: 1 });
		a.destroy();
		b.destroy();
	});

	test('Web Lock の無いブラウザでは、他のタブの控えを引き取らない(二重に数えるより取りこぼしを選ぶ)', async () => {
		const a = await openTab();
		a.saveOpen(play());
		await killTab(a);
		vi.stubGlobal('navigator', { sendBeacon: () => true });
		const b = new StatsReporter();
		await b.load();
		expect(sent).toHaveLength(0);
	});
});
