// BGM広場のプレーヤー(音を鳴らす部分)。画面の部品は +page.svelte と PlayerBar.svelte。
//
// - 音声は押した時だけ /bgm/file から期限つき URL(15 分)をもらう。最初の表示では何も読み込まない
// - 同じ曲・同じ場面の URL は、期限の 1 分前までは取り直さない(回数制限を無駄に使わない)
// - 「次へ」「前へ」を続けて押した時は、止まってから SKIP_SETTLE_MS 待って URL をもらう
//   (押した曲の名前はすぐ出す。途中で飛ばした曲の分は数えない)
// - 曲が終わったら、キュー(upNext)に曲があればその先頭へ。空なら、いま見えている並び(絞り込み・並び替えの後)で
//   並びから最後に鳴らした曲の次へ。最後の曲で止まる(決め方は $lib/bgmQueue.ts)
// - 「前へ」は鳴らした順の履歴で戻る(キューの曲も含む)
// - 再生の計測: 1 回の再生(曲を鳴らし始めてから、別の曲へ移る・ページを離れるまで)の終わりに deps.onPlayed へ渡す
//   (数えるかどうか・送り方は $lib/bgmStats.ts と statsReporter.ts)
// - トーク用ループ(bed)はつなぎ目を聴けるように繰り返し、LOOP_PASSES 回まわったら次の曲へ
// - OS のメディアキー・ロック画面(Media Session API)に曲名と操作を出す
import type { BgmCue, BgmTrack } from '$lib/bgm';
import { SEEK_STEP_SEC, cueLabel, resolveCue } from '$lib/bgmPlayer';
import {
	chooseNext,
	choosePrev,
	pushHistory,
	queueAppend,
	queueInsertNext,
	queueMove,
	queueRemoveAt
} from '$lib/bgmQueue';
import type { PlayedEntry } from '$lib/bgmStats';

/** 「次へ」「前へ」を押してから URL をもらうまでの待ち */
export const SKIP_SETTLE_MS = 300;
/** トーク用ループを何回まわしたら次の曲へ進むか */
export const LOOP_PASSES = 2;
/** 読み込みに失敗した時に URL を取り直して再試行する間隔(これより短い間に続けて失敗したら止める) */
export const RETRY_INTERVAL_MS = 60_000;

/** 音の出ない短い WAV。iOS Safari などで「押した瞬間」に一度鳴らして、後の play() を許してもらうために使う */
const SILENT_WAV =
	'data:audio/wav;base64,UklGRnQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YVAAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgA==';

/** /bgm/file が返した、利用者に見せてよい日本語の失敗(ブラウザ内部の英語のメッセージと区別する) */
export class FileLinkError extends Error {}

export function fileHref(id: string, cue: BgmCue, fmt: 'mp3' | 'wav') {
	return `/bgm/file?${new URLSearchParams({ track: id, cue, fmt })}`;
}

export async function fileLink(id: string, cue: BgmCue, fmt: 'mp3' | 'wav'): Promise<{ url: string; expiresIn: number }> {
	let res: Response;
	try {
		res = await fetch(fileHref(id, cue, fmt), { headers: { accept: 'application/json' } });
	} catch {
		throw new FileLinkError('通信できませんでした。接続を確かめて、もう一度お試しください。');
	}
	const body = (await res.json().catch(() => null)) as { url?: string; expiresIn?: number; message?: string } | null;
	if (!res.ok || !body?.url) {
		throw new FileLinkError(body?.message ?? 'ファイルを用意できませんでした。しばらくしてから、もう一度お試しください。');
	}
	return { url: body.url, expiresIn: body.expiresIn ?? 900 };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface PlayerDeps {
	track(id: string): BgmTrack | undefined;
	/** いま見えている並び(絞り込み・並び替えの後)の曲 ID */
	queue(): string[];
	/** 絞る前の並び(並び替えの後)の曲 ID。今の曲が絞り込みで外れた時の次・前を決めるのに使う */
	order(): string[];
	/** 一覧の名前(ロック画面の「アルバム」欄に出す) */
	siteName: string;
	/** 1 回の再生が終わった時(数えるかどうかは受け取った側が決める) */
	onPlayed?(e: PlayedEntry): void;
}

/** どこから鳴らしたか。list = 一覧(並び)・queue = キュー・history = 「前へ」の履歴 */
export type PlayFrom = 'list' | 'queue' | 'history';

/** 計測中の 1 回の再生 */
interface Session {
	track: string;
	cue: BgmCue;
	listened: number;
	completed: boolean;
}

export class BgmPlayer {
	currentId = $state<string | null>(null);
	/** 利用者が選んだ場面。次の曲でも、その曲にあればこれを鳴らす */
	wantedCue = $state<BgmCue>('mix');
	/** 実際に鳴らしている場面(選んだ場面が無い曲では代わりの物) */
	cue = $state<BgmCue | null>(null);
	/** 今の場面が、行の「…」からその場面だけを選んで鳴らした物か(選んだ場面 wantedCue は変えていない) */
	adhoc = $state(false);
	/** 再生のつもりか(一時停止のボタンを出すか)。読み込み中も true */
	playing = $state(false);
	loading = $state(false);
	position = $state(0);
	duration = $state(0);
	volume = $state(0.8);
	muted = $state(false);
	notice = $state<string | null>(null);
	/** キュー(利用者が組んだ「次に流す曲」の列)。保存・読み込みは画面(+page.svelte)が行う */
	upNext = $state<string[]>([]);

	/** 並びから最後に鳴らした曲(キューの曲を挟んだ後に、並びのどこへ戻るか) */
	private contextId = $state<string | null>(null);
	/** 鳴らした順の履歴(「前へ」で戻る) */
	private history: string[] = [];
	private session: Session | null = null;

	private el: HTMLAudioElement | null = null;
	private unlocked = false;
	private seq = 0;
	private lastRetryAt = 0;
	/** こちらで呼んだ el.pause() の数(その pause イベントは「外から止められた」と読まない) */
	private selfPauses = 0;
	private loops = 0;
	private lastTime = 0;
	private pendingSeek: number | null = null;
	private urls = new Map<string, { url: string; until: number }>();

	constructor(private deps: PlayerDeps) {}

	get track(): BgmTrack | undefined {
		return this.currentId ? this.deps.track(this.currentId) : undefined;
	}

	// --- 操作 ---

	/** 曲を鳴らす。cue を渡すと、選んだ場面もそれに変える。押した操作の中で(await の前に)呼ぶこと */
	async play(t: BgmTrack, opts: { cue?: BgmCue; settleMs?: number; startAt?: number; from?: PlayFrom } = {}) {
		if (opts.cue) this.wantedCue = opts.cue;
		const cue = resolveCue(t, this.wantedCue);
		if (!cue) {
			this.notice = 'この曲には再生できるファイルがありません。';
			return;
		}
		this.moveTo(t.id, opts.from ?? 'list');
		return this.start(t, cue, false, opts);
	}

	/** 別の曲へ移る時の、履歴と「並びのどこにいるか」の付け替え */
	private moveTo(id: string, from: PlayFrom) {
		if (this.currentId && this.currentId !== id && from !== 'history') this.history = pushHistory(this.history, this.currentId);
		if (from === 'list' || (from === 'history' && this.deps.queue().includes(id))) this.contextId = id;
	}

	/**
	 * その曲のその場面だけを 1 回鳴らす(行の「…」から)。選んだ場面(wantedCue)は変えないので、
	 * 次に行を押した曲・次の曲は、プレーヤーで選んでいる場面で鳴る
	 */
	async playCue(t: BgmTrack, cue: BgmCue) {
		if (!t.cues[cue]) return this.play(t);
		this.moveTo(t.id, 'list');
		return this.start(t, cue, true);
	}

	private async start(t: BgmTrack, cue: BgmCue, adhoc: boolean, opts: { settleMs?: number; startAt?: number; resume?: boolean } = {}) {
		const seq = ++this.seq;
		// 新しい再生なら、前の再生を締めて計測を始め直す(止めた位置から鳴らし直す・URL の取り直しは同じ再生の続き)
		if (!opts.resume || !this.session) {
			this.endSession();
			this.session = { track: t.id, cue, listened: 0, completed: false };
		}
		const el = this.ensure();
		this.unlock(el);
		this.currentId = t.id;
		this.cue = cue;
		this.adhoc = adhoc;
		this.playing = true;
		this.loading = true;
		this.notice = null;
		this.position = opts.startAt ?? 0;
		this.duration = t.cues[cue]?.sec ?? 0;
		if (!opts.resume) this.loops = 0; // URL の取り直し(同じ再生の続き)では、トーク用ループの周回数を数え直さない
		this.lastTime = 0;
		this.pendingSeek = opts.startAt ?? null;
		this.updateMetadata(t, cue);
		this.pauseEl(el); // 前の音はすぐ止める
		if (opts.settleMs) {
			await sleep(opts.settleMs);
			if (seq !== this.seq) return; // 待っている間に別の曲が選ばれた
		}
		try {
			const url = await this.urlFor(t.id, cue);
			if (seq !== this.seq) return;
			el.src = url;
			el.loop = cue === 'bed'; // トーク用ループはつなぎ目なしで繰り返す前提の素材
			el.volume = this.volume;
			el.muted = this.muted;
			await el.play();
		} catch (e) {
			if (seq !== this.seq) return; // 後から押した曲に割り込まれた古い呼び出し(AbortError など)は黙って捨てる
			if (e instanceof Error && e.name === 'AbortError') return;
			this.urls.delete(`${t.id}:${cue}`);
			this.loading = false;
			this.playing = false;
			this.notice = e instanceof FileLinkError ? e.message : '再生できませんでした。もう一度お試しください。';
		}
	}

	/** 再生・一時停止。何も選んでいなければ、いま見えている並びの先頭から */
	toggle() {
		const t = this.track;
		if (!t) {
			const r = chooseNext({ upNext: this.upNext, visible: this.deps.queue(), order: this.deps.order(), contextId: null, currentId: null });
			const ft = r ? this.deps.track(r.id) : undefined;
			if (r?.fromQueue) this.upNext = this.upNext.slice(1);
			if (ft) void this.play(ft, { from: r?.fromQueue ? 'queue' : 'list' });
			return;
		}
		const el = this.ensure();
		if (this.playing) {
			this.seq++; // 読み込み中の呼び出しも止める
			this.playing = false;
			this.loading = false;
			this.pauseEl(el);
			this.setPlaybackState();
			return;
		}
		const key = `${t.id}:${this.cue}`;
		const cached = this.urls.get(key);
		if (cached && cached.until > Date.now() && el.src === cached.url) {
			this.unlock(el);
			this.playing = true;
			// 最後まで鳴って止まった曲(並びの最後)をもう一度鳴らす時は、新しい再生として数える
			if (!this.session && this.cue) this.session = { track: t.id, cue: this.cue, listened: 0, completed: false };
			el.play().catch(() => {
				this.playing = false;
			});
		} else if (this.cue) {
			// URL の期限が切れた・まだ読み込んでいない → 取り直して、止めた位置から(場面はそのまま)
			void this.start(t, this.cue, this.adhoc, { startAt: this.position, resume: true });
		} else {
			void this.play(t, { startAt: this.position });
		}
	}

	next(auto = false) {
		// キューの先頭がカタログから消えていたら飛ばす
		while (this.upNext.length && !this.deps.track(this.upNext[0])) this.upNext = this.upNext.slice(1);
		const r = chooseNext(this.nextInput());
		const t = r ? this.deps.track(r.id) : undefined;
		if (!r || !t) {
			if (auto) this.stopAtEnd();
			return;
		}
		if (r.fromQueue) this.upNext = this.upNext.slice(1);
		void this.play(t, { settleMs: auto ? 0 : SKIP_SETTLE_MS, from: r.fromQueue ? 'queue' : 'list' });
	}

	prev() {
		const r = choosePrev(
			{ history: this.history, visible: this.deps.queue(), order: this.deps.order(), currentId: this.currentId, positionSec: this.position },
			(id) => !!this.deps.track(id)
		);
		if (r.popped) this.history = this.history.slice(0, this.history.length - r.popped);
		if (!r.id) return;
		if (r.restart) {
			this.seek(0);
			return;
		}
		const t = this.deps.track(r.id);
		if (t) void this.play(t, { settleMs: SKIP_SETTLE_MS, from: 'history' });
	}

	hasNext(): boolean {
		// next() と同じく、キューの中でカタログから消えた曲は飛ばして考える
		return chooseNext({ ...this.nextInput(), upNext: this.upNext.filter((id) => !!this.deps.track(id)) }) != null;
	}

	private nextInput() {
		return {
			upNext: this.upNext,
			visible: this.deps.queue(),
			order: this.deps.order(),
			contextId: this.contextId,
			currentId: this.currentId
		};
	}

	/** キューを使い切った後に流れる並びの続きを決める入力(表示用) */
	listContext(): { visible: string[]; order: string[]; contextId: string | null; currentId: string | null } {
		return { visible: this.deps.queue(), order: this.deps.order(), contextId: this.contextId, currentId: this.currentId };
	}

	// --- キュー ---

	/** 「次に再生」(キューの先頭に入れる) */
	enqueueNext(id: string) {
		this.upNext = queueInsertNext(this.upNext, id);
	}
	/** 「キューに追加」(末尾に入れる)。満杯で入らなかった時は false */
	enqueue(id: string): boolean {
		const before = this.upNext.length;
		this.upNext = queueAppend(this.upNext, id);
		return this.upNext.length > before;
	}
	removeQueued(i: number) {
		this.upNext = queueRemoveAt(this.upNext, i);
	}
	moveQueued(from: number, to: number) {
		this.upNext = queueMove(this.upNext, from, to);
	}
	clearQueue() {
		this.upNext = [];
	}
	/** キューの i 番目をすぐ鳴らす(その曲はキューから外す。前にある曲は残す) */
	playQueued(i: number) {
		const id = this.upNext[i];
		const t = id ? this.deps.track(id) : undefined;
		this.upNext = queueRemoveAt(this.upNext, i);
		if (t) void this.play(t, { from: 'queue' });
	}

	// --- 計測 ---

	/** 今の再生を締める(ページを離れる時にも呼ぶ)。数えるかどうかは deps.onPlayed が決める */
	endSession() {
		const s = this.session;
		this.session = null;
		if (!s || !this.deps.onPlayed) return;
		const sameTrack = this.currentId === s.track && this.cue === s.cue;
		this.deps.onPlayed({
			track: s.track,
			cue: s.cue,
			listenedSec: s.listened,
			completed: s.completed,
			positionSec: sameTrack ? this.position : 0,
			durationSec: sameTrack ? this.duration : 0
		});
	}

	/** 今の再生がここで終わったとした時の記録(締めずに見るだけ。ページが隠れた時に控えておくため) */
	sessionSnapshot(): PlayedEntry | null {
		const s = this.session;
		if (!s) return null;
		return {
			track: s.track,
			cue: s.cue,
			listenedSec: s.listened,
			completed: s.completed,
			positionSec: this.position,
			durationSec: this.duration
		};
	}

	/** 場面を切り替える。今の曲があれば、その場面を頭から鳴らす */
	setCue(cue: BgmCue) {
		this.wantedCue = cue;
		const t = this.track;
		if (t && t.cues[cue] && cue !== this.cue) void this.play(t, { cue });
		else this.adhoc = false; // 「…」で鳴らしている場面を、そのまま選んだ場面にした
	}

	seek(sec: number) {
		const max = this.duration || Infinity;
		const to = Math.max(0, Math.min(sec, max));
		this.position = to;
		this.lastTime = to;
		const el = this.el;
		if (!el || !el.src || el.src === SILENT_WAV || this.loading) {
			this.pendingSeek = to;
			return;
		}
		try {
			el.currentTime = to;
		} catch {
			this.pendingSeek = to;
		}
	}

	seekBy(delta: number) {
		if (!this.track) return;
		this.seek(this.position + delta);
	}

	setVolume(v: number) {
		this.volume = Math.max(0, Math.min(1, v));
		if (this.volume > 0) this.muted = false;
		if (this.el) {
			this.el.volume = this.volume;
			this.el.muted = this.muted;
		}
	}

	toggleMute() {
		this.muted = !this.muted;
		if (this.el) this.el.muted = this.muted;
	}

	/**
	 * ページを離れる時に呼ぶ。audio 要素は DOM の外にあるので、止めないとページを移っても鳴り続ける
	 * (サイトの他のページへ移った時・開発時の差し替え)
	 */
	destroy() {
		this.endSession();
		this.seq++;
		this.playing = false;
		this.loading = false;
		const el = this.el;
		if (el) {
			el.pause();
			el.removeAttribute('src');
			el.load();
		}
		this.el = null;
		this.unlocked = false;
		this.selfPauses = 0;
		if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
			for (const a of ['play', 'pause', 'nexttrack', 'previoustrack', 'seekbackward', 'seekforward', 'seekto'] as const) {
				try {
					navigator.mediaSession.setActionHandler(a, null);
				} catch {
					/* 対応していない操作 */
				}
			}
			navigator.mediaSession.metadata = null;
		}
	}

	// --- 中身 ---

	/** 並びの最後の曲が終わった時。止めて、その曲の頭に戻す(繰り返しはしない) */
	private stopAtEnd() {
		this.endSession();
		this.seq++;
		this.playing = false;
		this.loading = false;
		this.position = 0;
		this.loops = 0;
		this.lastTime = 0;
		if (this.el) {
			this.pauseEl(this.el); // トーク用ループは loop のまま鳴り続けるので、止める
			try {
				this.el.currentTime = 0;
			} catch {
				/* 読み込み前は動かせない */
			}
		}
		this.setPlaybackState();
	}

	/** こちらから止める(その pause イベントを、外から止められたと読まないように数えておく) */
	private pauseEl(el: HTMLAudioElement) {
		if (el.paused) return;
		this.selfPauses++;
		el.pause();
	}

	private async urlFor(id: string, cue: BgmCue): Promise<string> {
		const key = `${id}:${cue}`;
		const cached = this.urls.get(key);
		if (cached && cached.until > Date.now()) return cached.url;
		const link = await fileLink(id, cue, 'mp3');
		// 期限の 1 分前までは使い回す
		this.urls.set(key, { url: link.url, until: Date.now() + Math.max(0, link.expiresIn - 60) * 1000 });
		return link.url;
	}

	/**
	 * 押した瞬間(await の前)に呼ぶ。iOS Safari は、利用者の操作から await を挟んだ後の play() を拒むことがあるので、
	 * 最初の 1 回だけ同じ audio 要素で無音を鳴らして許可を取っておく(以後は同じ要素の play() が通る)
	 */
	private unlock(el: HTMLAudioElement) {
		if (this.unlocked) return;
		this.unlocked = true;
		el.src = SILENT_WAV;
		el.play().catch(() => {});
		// 【未確認】iOS Safari の実機で、この直後に start() が pauseEl() で止めても、後の play() が許されるかは
		// 確かめていない(Chromium では問題ない)。実機で、最初のタップと、曲の終わりで次へ進む時に音が出るかを見ること
	}

	private ensure(): HTMLAudioElement {
		if (this.el) return this.el;
		const el = new Audio();
		el.preload = 'none';
		el.volume = this.volume;
		this.el = el;
		const mine = () => el.src && el.src !== SILENT_WAV;
		el.addEventListener('loadedmetadata', () => {
			if (!mine()) return;
			if (Number.isFinite(el.duration)) this.duration = el.duration;
			if (this.pendingSeek != null) {
				const to = Math.min(this.pendingSeek, el.duration || this.pendingSeek);
				this.pendingSeek = null;
				try {
					el.currentTime = to;
				} catch {
					/* 動かせない時は頭から */
				}
			}
		});
		el.addEventListener('durationchange', () => {
			if (mine() && Number.isFinite(el.duration)) this.duration = el.duration;
		});
		el.addEventListener('playing', () => {
			if (!mine()) return;
			this.loading = false;
			this.playing = true;
			this.setPlaybackState();
		});
		el.addEventListener('waiting', () => {
			if (mine() && this.playing) this.loading = true;
		});
		el.addEventListener('pause', () => {
			// こちらで止めた pause(曲を替える途中・一時停止のボタン)は数えてあるので、それを読み捨てる。
			// それ以外(OS・イヤホンを抜いた・ロック画面の操作等)は、読み込み中でも止まったことを画面に出す
			if (this.selfPauses > 0) {
				this.selfPauses--;
				return;
			}
			if (!mine() || el.ended) return;
			if (!this.playing && !this.loading) return;
			this.seq++; // 読み込みの途中なら、その後の play() で勝手に鳴らさない
			this.playing = false;
			this.loading = false;
			this.setPlaybackState();
		});
		el.addEventListener('timeupdate', () => {
			if (!mine() || this.loading) return;
			const t = el.currentTime;
			// 実際に音が出ていた時間を足す(シーク・ループの巻き戻り・止まっていた間の飛びは足さない)
			const dt = t - this.lastTime;
			if (this.session && !el.paused && dt > 0 && dt < 1.5) this.session.listened += dt;
			if (el.loop && t + 0.5 < this.lastTime) {
				// トーク用ループが頭に戻った(1 周を最後まで聴いたとみなす)
				if (this.session) this.session.completed = true;
				this.loops++;
				if (this.loops >= LOOP_PASSES) {
					this.lastTime = 0;
					this.next(true);
					return;
				}
			}
			this.lastTime = t;
			this.position = t;
			this.setPositionState();
		});
		el.addEventListener('ended', () => {
			if (!mine()) return;
			if (this.session) this.session.completed = true;
			this.position = this.duration;
			this.next(true);
		});
		el.addEventListener('error', () => {
			if (!mine() || !this.currentId || !this.cue) return;
			const t = this.track;
			if (!t) return;
			// 読めなかった URL(期限切れなど)は捨てる。止めている間(一時停止中のシーク等)は鳴らし直さない
			// (次に再生を押した時に取り直す)
			this.urls.delete(`${t.id}:${this.cue}`);
			if (!this.playing) return;
			// 鳴らしている途中なら、URL を取り直して同じ位置から。ただし直前(RETRY_INTERVAL_MS 以内)にも
			// 取り直していたら、同じ失敗を繰り返さないよう案内を出して止める(長い再生で期限切れに 2 度当たるのは許す)
			const now = Date.now();
			if (now - this.lastRetryAt > RETRY_INTERVAL_MS) {
				this.lastRetryAt = now;
				void this.start(t, this.cue, this.adhoc, { startAt: this.position, resume: true });
				return;
			}
			this.seq++;
			this.loading = false;
			this.playing = false;
			this.notice = '再生できませんでした。もう一度お試しください。';
		});
		this.setupMediaSession();
		return el;
	}

	// --- OS のメディアキー・ロック画面 ---

	private setupMediaSession() {
		if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
		const ms = navigator.mediaSession;
		const set = (action: MediaSessionAction, fn: MediaSessionActionHandler) => {
			try {
				ms.setActionHandler(action, fn);
			} catch {
				/* その操作に対応していないブラウザ */
			}
		};
		set('play', () => {
			if (!this.playing) this.toggle();
		});
		set('pause', () => {
			if (this.playing) this.toggle();
		});
		set('nexttrack', () => this.next());
		set('previoustrack', () => this.prev());
		set('seekbackward', (d) => this.seekBy(-(d.seekOffset ?? SEEK_STEP_SEC)));
		set('seekforward', (d) => this.seekBy(d.seekOffset ?? SEEK_STEP_SEC));
		set('seekto', (d) => {
			if (d.seekTime != null) this.seek(d.seekTime);
		});
	}

	private updateMetadata(t: BgmTrack, cue: BgmCue) {
		if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
		navigator.mediaSession.metadata = new MediaMetadata({
			title: t.title,
			artist: `${cueLabel(cue)}${t.aiGenerated ? '・AI生成' : ''}`,
			album: this.deps.siteName,
			artwork: [{ src: '/podblock-icon.png', sizes: '512x512', type: 'image/png' }]
		});
		this.setPlaybackState();
	}

	private setPlaybackState() {
		if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
		navigator.mediaSession.playbackState = this.playing ? 'playing' : 'paused';
	}

	private lastPositionReport = 0;
	private setPositionState() {
		if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
		const now = Date.now();
		if (now - this.lastPositionReport < 1000) return;
		this.lastPositionReport = now;
		const d = this.duration;
		if (!Number.isFinite(d) || d <= 0) return;
		try {
			navigator.mediaSession.setPositionState({
				duration: d,
				position: Math.min(this.position, d),
				playbackRate: 1
			});
		} catch {
			/* 対応していないブラウザ */
		}
	}
}
