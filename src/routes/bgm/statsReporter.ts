// BGM広場の再生の計測を、ブラウザでためて送る係(数え方の決まりは $lib/bgmStats.ts)。
//
// - プレーヤーが締めた 1 回の再生を record() で受け、COUNT_MIN_SEC 以上鳴った物だけをためる
// - 送るのは、ページを離れる時(pagehide)・隠れた時(visibilitychange で hidden)と、ためた件数(FLUSH_EVENTS)
//   か時間(FLUSH_MS)に達した時。sendBeacon でまとめて 1 回(Neon を起こす回数を抑える)
// - ためた分は localStorage にも控える。送る前にページが閉じられた(iOS でタブが消された等)分は、次に開いた時に送る
// - 隠れた時に鳴っている・止めている再生は、その時点で終わったとした記録(締めずに)を控えておく。そのまま戻らずに
//   ページが消えたら、次に開いた時に「その位置で離れた」として数える。戻って続きを聴いて締めた時は控えを消す
//
// タブを 2 つ以上開いても二重に数えないように、控えはタブごとのキー(…:<タブの ID>)に置く。
// 他のタブの控えを引き取るのは、そのタブが閉じたと確かめられた時だけ: 各タブは自分の ID の Web Lock を持ち続け、
// 引き取る側はそのロックが取れた(= 持ち主がいない)時だけ読む。ロックを持ったまま読んで消すので、2 つのタブが
// 同時に開いても引き取るのは 1 回。Web Lock の無いブラウザでは他のタブの控えは引き取らない(取りこぼしは許す)
import { FLUSH_MS, StatsBuffer, type PlayedEntry, type StatsPayload } from '$lib/bgmStats';

const LS_PENDING = 'bgm-hiroba:stats-pending:';
const LS_OPEN = 'bgm-hiroba:stats-open:';
const LOCK_PREFIX = 'bgm-hiroba:stats-tab:';
const ENDPOINT = '/bgm/stats';

type Locks = {
	request(name: string, cb: (lock: unknown) => Promise<unknown> | unknown): Promise<unknown>;
	request(name: string, opts: { ifAvailable: boolean }, cb: (lock: unknown) => Promise<unknown> | unknown): Promise<unknown>;
};
const locks = (): Locks | null =>
	typeof navigator !== 'undefined' && (navigator as unknown as { locks?: Locks }).locks ? (navigator as unknown as { locks: Locks }).locks : null;

function newTabId(): string {
	try {
		return crypto.randomUUID();
	} catch {
		return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
	}
}

export class StatsReporter {
	private buf = new StatsBuffer();
	private timer: ReturnType<typeof setTimeout> | null = null;
	private readonly id = newTabId();
	private releaseLock: (() => void) | null = null;

	/**
	 * 開いた時に呼ぶ。自分のタブのロックを取り、閉じた他のタブが残した控え(送れなかった分・聴きかけの再生)を
	 * 引き取って送る
	 */
	async load(): Promise<void> {
		const l = locks();
		if (!l) return;
		// 自分のロック(ページを閉じるまで持ち続ける)
		void l.request(LOCK_PREFIX + this.id, () => new Promise<void>((resolve) => (this.releaseLock = resolve))).catch(() => {});
		for (const tab of otherTabs(this.id)) {
			try {
				await l.request(LOCK_PREFIX + tab, { ifAvailable: true }, (lock) => {
					if (!lock) return; // 持ち主のタブがまだ開いている
					this.adopt(tab);
				});
			} catch {
				/* 引き取れなくてもよい */
			}
		}
		if (!this.buf.empty) this.flush();
	}

	/** 閉じたタブの控えを、自分の分に足して消す */
	private adopt(tab: string) {
		try {
			const pending = localStorage.getItem(LS_PENDING + tab);
			if (pending) this.buf.restore(JSON.parse(pending));
			const open = localStorage.getItem(LS_OPEN + tab);
			if (open) {
				const e = JSON.parse(open) as PlayedEntry;
				if (e && typeof e.track === 'string' && typeof e.cue === 'string') this.buf.add(e);
			}
		} catch {
			/* 読めない控えは捨てる */
		}
		removeItem(LS_PENDING + tab);
		removeItem(LS_OPEN + tab);
		this.save();
	}

	/** 1 回の再生が終わった(プレーヤーの onPlayed から) */
	record(e: PlayedEntry) {
		this.clearOpen();
		if (!this.buf.add(e)) return;
		this.save();
		if (this.buf.due()) this.flush();
		else this.schedule();
	}

	/** 隠れた時の、今の再生の控え(null なら消す) */
	saveOpen(e: PlayedEntry | null) {
		try {
			if (e) localStorage.setItem(LS_OPEN + this.id, JSON.stringify(e));
			else localStorage.removeItem(LS_OPEN + this.id);
		} catch {
			/* 控えられなくてもよい */
		}
	}

	clearOpen() {
		this.saveOpen(null);
	}

	/** ためた分を送る(空なら何もしない)。1 回に送れる量を超えていたら、何回かに分けて送る */
	flush() {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		for (let i = 0; i < 5; i++) {
			const payload = this.buf.take();
			if (!payload) break;
			if (!send(payload)) {
				// 送れなかった(ブラウザが受け付けなかった)分は戻して、次の機会に送る
				this.buf.restore(payload);
				break;
			}
		}
		this.save();
	}

	/** ページを離れる時(ロックを手放す。控えはこのタブの分だけ残る) */
	destroy() {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		this.releaseLock?.();
		this.releaseLock = null;
	}

	private schedule() {
		if (this.timer || this.buf.firstAt == null) return;
		const wait = Math.max(1000, this.buf.firstAt + FLUSH_MS - Date.now());
		this.timer = setTimeout(() => {
			this.timer = null;
			this.flush();
		}, wait);
	}

	private save() {
		try {
			if (this.buf.empty) localStorage.removeItem(LS_PENDING + this.id);
			else localStorage.setItem(LS_PENDING + this.id, JSON.stringify(this.buf.toJSON()));
		} catch {
			/* 保存できなくてもよい(送れなかった分を次に送れないだけ) */
		}
	}
}

/** 控えを残している他のタブの ID */
function otherTabs(self: string): string[] {
	const ids = new Set<string>();
	try {
		for (let i = 0; i < localStorage.length; i++) {
			const k = localStorage.key(i) ?? '';
			for (const p of [LS_PENDING, LS_OPEN]) if (k.startsWith(p) && k.length > p.length) ids.add(k.slice(p.length));
		}
	} catch {
		/* 読めない環境 */
	}
	ids.delete(self);
	return [...ids];
}

function removeItem(k: string) {
	try {
		localStorage.removeItem(k);
	} catch {
		/* 消せなくてもよい */
	}
}

/** sendBeacon で送る(無い・受け付けない時は fetch の keepalive)。ブラウザが受け付けたら true */
function send(payload: StatsPayload): boolean {
	const body = JSON.stringify(payload);
	try {
		// text/plain にする(sendBeacon は CORS の許す型でないと送れないブラウザがあるため。サーバーは両方受ける)
		if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
			if (navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'text/plain' }))) return true;
		}
		void fetch(ENDPOINT, { method: 'POST', body, keepalive: true, headers: { 'content-type': 'text/plain' } }).catch(() => {});
		return true;
	} catch {
		return false;
	}
}
