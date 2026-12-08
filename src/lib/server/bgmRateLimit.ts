import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { Pool } from '@neondatabase/serverless';
import { env } from '$env/dynamic/private';
import type { Queryable } from './unlockCodes';
import type { BgmFormat } from './bgmCatalog';

// BGM カタログのファイル(期限つき URL の発行)の回数制限。
//
// 公開ページ /bgm/file は誰でも叩けるので、IP ごとに数える。アプリ向けの /api/v1/bgm/file は
// サインインした利用者(sub)ごとに同じ上限で数える。
//
// - 生の IP / sub は保存しない。HMAC-SHA256(BGM_PUBLIC_API_SECRET, 用途の印 + 値)の先頭 32 桁だけを持つ。
//   ただのハッシュだと IPv4 は 43 億通りしかなく総当たりで戻せるので、秘密の鍵を混ぜる
// - IPv6 は /64 にまとめて数える(1 回線に /64 が割り当てられるのが普通で、
//   末尾を変えるだけで別人になれてしまうため)。加えて /48 でも数える(BGM_IPV6_PREFIX48_FACTOR)
// - 全員分を合わせた上限は置いていない(超えた時に全員を止めることになるため。要判断として川上に確認中)
// - IP は SvelteKit の event.getClientAddress() から受け取る(Vercel が付けた値)。
//   利用者が書き換えられる X-Forwarded-For などのヘッダーをここで読まない
// - 記録は Neon(DATABASE_URL)。表は初めて使う時に作る(unlockDb と同じやり方)
// - DB が使えない時は「制限なしで通す」のではなく、止める(BgmRateLimitUnavailable → 503)。
//   例外は開発時(vite dev)に DATABASE_URL が無い時だけで、その時はメモリで数える

/**
 * 上限(1 か所にまとめる)。数えるのは「期限つき URL を発行した回数」= 試聴 1 回・ダウンロード 1 回ごとに 1。
 * 上限を超えた後の呼び出しも数える(叩き続ける相手は窓が切り替わるまで止まったまま)。
 *
 * 2026-12-03 見直し(BGM広場を「音楽アプリのように続けて聴く」形にしたため):
 *   mp3 は 1 時間 120 回・1 日 400 回 → 1 時間 300 回・1 日 600 回。wav は据え置き(緩めない)。
 *
 * 根拠:
 * - 続けて聴く使い方では、曲が終わるたび・「次へ」を押すたびに 1 回ずつ数える。
 *   ページは同じ曲・同じ場面の URL を期限(15 分)のうちは取り直さず、「次へ」を続けて押した時は
 *   止まってから(0.3 秒)だけ URL をもらう。なので数が増えるのは「実際に鳴らした曲・場面」の数だけ
 * - mp3 の 300 回/時: 全 299 曲を 1 時間で頭から順に送り続けても当たらない(1 曲 12 秒ずつ送り続ける計算)。
 *   ふつうに聴く人は 1 時間に 20〜40 曲、場面を切り替えながら選ぶ人でも 100 回前後。
 *   同じ回線(家族・職場の NAT)で 2〜3 人が同時に聴いても当たらない
 * - mp3 の 600 回/日: 全曲を 1 日に 2 周できる。mp3 の全ファイル(299 曲 × 5 場面 = 1,495 本)を 1 つの回線で抜く速さは
 *   次のとおり(2026-12-03 のレビューで数え直した。窓の境目と IPv6 の /48 を含めた、いちばん速い場合):
 *   - IPv4 1 本: 時の上限 300 本で、日の窓(日本時間 0 時で切り替え)の前後 2 時間ずつ = 4 時間で 600 + 600 = 1,200 本が通る。
 *     残り 295 本は次の日の窓。全部で暦の 3 日・実時間で約 25 時間
 *   - IPv6 の /48(家庭でも割り当てられることがある): /64 を 5 つ以上使い分けると /48 の枠まで通る。
 *     /48 の枠は mp3 だけ /64 の 2 倍(BGM_IPV6_PREFIX48_FACTOR_BY_KIND)= 1 時間 600 本・1 日 1,200 本。
 *     日の窓の境目をまたぐと 4 時間で 2,400 本まで通るので、1,495 本は 0 時をまたいで約 2.5 時間で取れる
 *     (前は /48 が 1 時間 1,200 本で約 1.3 時間)。境目をまたがなければ 1 日 1,200 本で、暦の 2 日かかる
 *   → この上限は「1 回線から一晩でまとめて抜かれるのを、数時間〜1 日単位に遅らせる」もので、
 *     止めるものではない。止めるにはポータル側の転送量の上限が要る(下の「限界」)
 * - wav(30 回/時・100 回/日)は据え置き。1 本が mp3 の 5〜10 倍の大きさで、試聴には使わない(試聴は mp3)。
 *   番組に使う数曲 × 5 場面でも 1 時間に 30 本あれば足りる。全 1,495 本を抜くには IPv4 1 本で 15 日、
 *   IPv6 の /48(1 日 400 本)で約 4 日かかる(/48 の倍数は 4 のまま。前からの数字)
 * - スター(star)は「付ける・外す」の操作の回数。1 時間 60 回・1 日 300 回(気に入った曲に付けて回る人でも
 *   当たらず、スクリプトで付けたり外したりを繰り返して DB を叩き続けることはできない数)
 * - 数字を変える時はここだけを変える(ページの文言は数字を書かない)
 *
 * 限界(わかっていて受け入れているもの):
 * - 数えているのは「URL の発行回数」で、転送量ではない。発行した URL(S3 の期限つき URL・15 分)は、
 *   期限内なら何度でも・どの端末からでも取れる。なので、この上限は S3 の転送量(費用)の上限としては働かない。
 *   期限を縮める・CloudFront の署名つき URL と転送量の上限を付ける、はポータル側の仕事(2026-12-03 時点で未依頼)
 * - 窓は固定(時は UTC の毎正時、日は日本時間の 0 時で切り替え)。窓の境目をまたぐと、短い間に上限の 2 倍まで通る
 *   (例: 0:59 に 300 回 + 1:00 に 300 回)。いまの数字なら実害は小さいので、スライディング窓にはしていない
 * - IP を何本も持つ相手(IPv6 の別の /48・多数の回線)は止められない。止められるのは「1 つの回線からの一括取得」
 */
export const BGM_DOWNLOAD_LIMITS: Record<BgmFormat, { perHour: number; perDay: number }> = {
	mp3: { perHour: 300, perDay: 600 },
	wav: { perHour: 30, perDay: 100 }
};

/** スターを付ける・外す操作の上限(根拠は BGM_DOWNLOAD_LIMITS のコメント) */
export const BGM_STAR_LIMITS = { perHour: 60, perDay: 300 };

/**
 * 再生の計測の送信(POST /bgm/stats)の上限。ブラウザは、ページを離れる・隠れる時(ためた分がある時だけ)と、
 * 20 件・10 分ごとにまとめて送る。普通に聴く人は 1 時間に数回〜10 回ほど。タブを 2 分おきに替え続ける人は
 * 超えることがあり、その分は捨てる(数の水増しを抑えるのを優先し、取りこぼしは許す)。
 * 1 回の送信は 1 行 STATS_MAX_PLAYS_PER_ITEM・合計 STATS_MAX_PLAYS_PER_BEACON 回まで($lib/bgmStats.ts)なので、
 * IP 1 つで足せる数は 1 日に 1 曲・1 場面あたり 200 × 20 回まで
 */
export const BGM_STATS_LIMITS = { perHour: 30, perDay: 200 };

/** 数える種類。ファイルは形式ごと、スターは操作ごとに、別々の窓で数える(同じ表 bgm_download_counts の bucket で分ける) */
export type BgmLimitKind = BgmFormat | 'star' | 'stats';

const LIMITS: Record<BgmLimitKind, { perHour: number; perDay: number }> = {
	...BGM_DOWNLOAD_LIMITS,
	star: BGM_STAR_LIMITS,
	stats: BGM_STATS_LIMITS
};

/**
 * IPv6 は /64 の枠に加えて、/48 でもう 1 本数える。/48 の上限は /64 の上限のこの倍数(種類ごとの値は
 * BGM_IPV6_PREFIX48_FACTOR_BY_KIND。これは種類を指定しない時の既定)。
 * 家庭の回線でも /56(/64 が 256 個)・/48 が割り当てられることがあり、/64 を変えながら叩くと
 * /64 だけの枠では 1 回線で何百倍も通ってしまうため。倍数を 1 にしないのは、
 * 大学や会社のように 1 つの /48 を大勢で使う所で、ふつうの利用者が巻き添えにならないようにするため。
 */
export const BGM_IPV6_PREFIX48_FACTOR = 4;

/**
 * 種類ごとの /48 の倍数。mp3 は 1 時間の上限そのものを 300 に上げたので、/48 まで 4 倍にすると
 * 1 回線(/48)から 1 時間 1,200 本 = 全 1,495 本を 1 時間あまりで取れてしまう。mp3 だけ 2 倍にとどめる
 * (/48 で 1 時間 600 本・1 日 1,200 本。1 つの /48 を大勢で使う所でも、20〜30 人が同時に聴く程度なら当たらない)
 */
export const BGM_IPV6_PREFIX48_FACTOR_BY_KIND: Record<BgmLimitKind, number> = {
	mp3: 2,
	wav: BGM_IPV6_PREFIX48_FACTOR,
	star: BGM_IPV6_PREFIX48_FACTOR,
	stats: BGM_IPV6_PREFIX48_FACTOR
};

/** 古い行を消す確率(1 回の呼び出しあたり)。毎回 DELETE を流すと DB の仕事が倍になるため、ときどきにする */
export const CLEANUP_PROBABILITY = 0.02;

/** 表の作成文。1 文ずつ流す(1 回の query に複数の文を入れない。準備済みの文では通らない接続があるため) */
export const BGM_RATE_LIMIT_SCHEMA: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS bgm_download_counts (
	key_hash   text NOT NULL,
	bucket     text NOT NULL,
	count      integer NOT NULL DEFAULT 0,
	expires_at timestamptz NOT NULL,
	PRIMARY KEY (key_hash, bucket)
)`,
	'CREATE INDEX IF NOT EXISTS bgm_download_counts_expires ON bgm_download_counts (expires_at)'
];

export async function ensureBgmRateLimitSchema(db: Queryable): Promise<void> {
	for (const sql of BGM_RATE_LIMIT_SCHEMA) await db.query(sql);
}

export type BgmRateIdentity = { ip: string } | { sub: string };

export interface BgmRateResult {
	allowed: boolean;
	/** どちらの窓で止まったか(allowed のときは null) */
	scope: 'hour' | 'day' | null;
	/** 次に使えるまでの秒数(Retry-After に入れる)。allowed のときは 0 */
	retryAfterSec: number;
}

/** DB が使えないので数えられない(本番では制限なしで通さず、503 にする) */
export class BgmRateLimitUnavailable extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'BgmRateLimitUnavailable';
	}
}

// --- IP のまとめ方とハッシュ ---

function expandIpv6(ip: string): number[] | null {
	let s = ip.split('%')[0]; // ゾーン ID は捨てる
	// 末尾が IPv4 の書き方(64:ff9b::1.2.3.4 など)なら 16 進 2 つに直す
	const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
	if (v4) {
		const p = v4[1].split('.').map(Number);
		s = s.slice(0, -v4[1].length) + `${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
	}
	const [head, tail, extra] = s.split('::');
	if (extra !== undefined) return null;
	const h = head ? head.split(':') : [];
	const t = tail !== undefined ? (tail ? tail.split(':') : []) : [];
	const fill = tail !== undefined ? 8 - h.length - t.length : 0;
	if (fill < 0) return null;
	const parts = [...h, ...Array(fill).fill('0'), ...t];
	if (parts.length !== 8) return null;
	const nums = parts.map((x) => parseInt(x, 16));
	return nums.some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff) ? null : nums;
}

function cleanIp(raw: unknown): string {
	let ip = String(raw ?? '').trim().toLowerCase();
	if (ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4) ip = ip.slice(7);
	return ip;
}

/** IPv6 なら先頭の 16 ビットの組を n 個(n=4 で /64、n=3 で /48)。IPv6 でなければ null */
function ipv6Prefix(ip: string, groups: number): string | null {
	if (isIP(ip.split('%')[0]) !== 6) return null;
	const nums = expandIpv6(ip);
	return nums ? nums.slice(0, groups).map((n) => n.toString(16)).join(':') : null;
}

/** 数える単位にそろえる。IPv4 はそのまま、IPv4 射影の IPv6 は IPv4 に、IPv6 は /64 に */
export function normalizeIp(raw: string): string {
	const ip = cleanIp(raw);
	if (isIP(ip.split('%')[0]) === 4) return ip;
	const p64 = ipv6Prefix(ip, 4);
	if (p64) return `${p64}::/64`;
	// 形の分からない値(開発時など)。そのまま 1 人として数える
	return `other:${ip.slice(0, 80)}`;
}

/**
 * スターの「1 人」に使う単位。IPv4 はそのまま、IPv6 は /56(家庭の回線 1 本に割り当てられる大きさの目安)。
 * /64 にすると、/56・/48 を持つ家庭の回線から /64 を変えるだけで 1 曲に何百も付けられてしまうため
 */
export function normalizeIpForStar(raw: string): string {
	const ip = cleanIp(raw);
	if (isIP(ip.split('%')[0]) === 4) return ip;
	const nums = isIP(ip.split('%')[0]) === 6 ? expandIpv6(ip) : null;
	if (nums) return `${[nums[0], nums[1], nums[2], nums[3] & 0xff00].map((n) => n.toString(16)).join(':')}::/56`;
	return normalizeIp(raw);
}

/** IPv6 の /48(IPv4 や形の分からない値は null) */
export function ipv6Prefix48(raw: string): string | null {
	const p = ipv6Prefix(cleanIp(raw), 3);
	return p ? `${p}::/48` : null;
}

/** 保存する鍵。秘密つきの HMAC なので、表から IP や sub を戻せない */
export function hashIdentity(secret: string, identity: BgmRateIdentity): string {
	const label = 'ip' in identity ? `ip\0${normalizeIp(identity.ip)}` : `sub\0${identity.sub}`;
	return createHmac('sha256', secret).update(`bgm-download-limit\0${label}`).digest('hex').slice(0, 32);
}

/** 数える鍵 1 本。factor は上限の倍数(/64 や sub は 1、IPv6 の /48 は BGM_IPV6_PREFIX48_FACTOR) */
export interface BgmRateKey {
	hash: string;
	factor: number;
}

/** 1 回の呼び出しで数える鍵の一覧。IPv6 は /64 と /48 の 2 本、それ以外は 1 本 */
export function rateKeysFor(secret: string, identity: BgmRateIdentity, kind?: BgmLimitKind): BgmRateKey[] {
	const keys: BgmRateKey[] = [{ hash: hashIdentity(secret, identity), factor: 1 }];
	if ('ip' in identity) {
		const p48 = ipv6Prefix48(identity.ip);
		if (p48) {
			const hash = createHmac('sha256', secret).update(`bgm-download-limit\0ip48\0${p48}`).digest('hex').slice(0, 32);
			keys.push({ hash, factor: kind ? BGM_IPV6_PREFIX48_FACTOR_BY_KIND[kind] : BGM_IPV6_PREFIX48_FACTOR });
		}
	}
	return keys;
}

// --- 窓 ---

const HOUR = 60 * 60 * 1000;
const JST = 9 * HOUR;

/** 時の窓(UTC の毎正時で切り替え)と日の窓(日本時間の 0 時で切り替え) */
export function windowsFor(fmt: BgmLimitKind, now: Date) {
	const t = now.getTime();
	const hourStart = Math.floor(t / HOUR) * HOUR;
	const hourEnd = hourStart + HOUR;
	const dayStart = Math.floor((t + JST) / (24 * HOUR)) * 24 * HOUR - JST;
	const dayEnd = dayStart + 24 * HOUR;
	return {
		hour: { bucket: `${fmt}:h:${new Date(hourStart).toISOString().slice(0, 13)}`, end: hourEnd },
		day: { bucket: `${fmt}:d:${new Date(dayStart + JST).toISOString().slice(0, 10)}`, end: dayEnd }
	};
}

type Counted = { factor: number; hour: number; day: number };

/** 鍵ごとの数を上限(× factor)と比べる。どれか 1 本でも超えていれば止める。日の窓を先に見る */
function judge(fmt: BgmLimitKind, counted: Counted[], w: ReturnType<typeof windowsFor>, now: Date): BgmRateResult {
	const limit = LIMITS[fmt];
	const t = now.getTime();
	if (counted.some((c) => c.day > limit.perDay * c.factor)) {
		return { allowed: false, scope: 'day', retryAfterSec: Math.max(1, Math.ceil((w.day.end - t) / 1000)) };
	}
	if (counted.some((c) => c.hour > limit.perHour * c.factor)) {
		return { allowed: false, scope: 'hour', retryAfterSec: Math.max(1, Math.ceil((w.hour.end - t) / 1000)) };
	}
	return { allowed: true, scope: null, retryAfterSec: 0 };
}

const asKeys = (keys: string | BgmRateKey[]): BgmRateKey[] => (typeof keys === 'string' ? [{ hash: keys, factor: 1 }] : keys);

/** 1 回数えて、上限を超えたかを返す(鍵ごとの時と日の窓を 1 本の文で原子的に足す) */
export async function consumeBgmDownload(
	db: Queryable,
	keyHashes: string | BgmRateKey[],
	fmt: BgmLimitKind,
	now = new Date(),
	random: () => number = Math.random
): Promise<BgmRateResult> {
	const keys = asKeys(keyHashes);
	const w = windowsFor(fmt, now);
	const values: string[] = [];
	const params: unknown[] = [w.hour.bucket, new Date(w.hour.end).toISOString(), w.day.bucket, new Date(w.day.end).toISOString()];
	for (const k of keys) {
		params.push(k.hash);
		const i = params.length;
		values.push(`($${i}, $1, 1, $2)`, `($${i}, $3, 1, $4)`);
	}
	const { rows } = await db.query(
		`INSERT INTO bgm_download_counts (key_hash, bucket, count, expires_at)
		 VALUES ${values.join(', ')}
		 ON CONFLICT (key_hash, bucket) DO UPDATE SET count = bgm_download_counts.count + 1
		 RETURNING key_hash, bucket, count`,
		params
	);
	const countOf = (hash: string, bucket: string) =>
		Number(rows.find((r) => r.key_hash === hash && r.bucket === bucket)?.count ?? 1);
	// 古い行の掃除: 窓が終わった行は判定に使わないので、ときどきまとめて消す
	if (random() < CLEANUP_PROBABILITY) {
		await db
			.query('DELETE FROM bgm_download_counts WHERE expires_at < $1', [now.toISOString()])
			.catch((e) => console.warn('bgm rate limit cleanup failed', (e as Error).message));
	}
	return judge(
		fmt,
		keys.map((k) => ({ factor: k.factor, hour: countOf(k.hash, w.hour.bucket), day: countOf(k.hash, w.day.bucket) })),
		w,
		now
	);
}

// --- 開発時だけのメモリの数え方 ---

const memory = new Map<string, { count: number; end: number }>();

function consumeInMemory(keys: BgmRateKey[], fmt: BgmLimitKind, now: Date): BgmRateResult {
	const w = windowsFor(fmt, now);
	const add = (hash: string, bucket: string, end: number) => {
		const k = `${hash}|${bucket}`;
		const cur = memory.get(k);
		const next = { count: (cur && cur.end > now.getTime() ? cur.count : 0) + 1, end };
		memory.set(k, next);
		return next.count;
	};
	return judge(
		fmt,
		keys.map((k) => ({ factor: k.factor, hour: add(k.hash, w.hour.bucket, w.hour.end), day: add(k.hash, w.day.bucket, w.day.end) })),
		w,
		now
	);
}

/** テスト用: メモリの記録を捨てる */
export function resetBgmRateLimitMemory(): void {
	memory.clear();
}

// --- DB の接続 ---

let _pool: Pool | null = null;
let _ready: Promise<void> | null = null;

async function rateLimitDb(): Promise<Queryable> {
	if (!_pool) _pool = new Pool({ connectionString: env.DATABASE_URL });
	const db: Queryable = {
		query: async (text, params = []) => {
			const result = await _pool!.query(text, params);
			return { rows: result.rows as Record<string, unknown>[] };
		}
	};
	if (!_ready) {
		_ready = ensureBgmRateLimitSchema(db).catch((e) => {
			_ready = null; // 次のリクエストでやり直せるようにする
			throw e;
		});
	}
	await _ready;
	return db;
}

/** テスト用: 接続と「表を作った」記録を捨てる */
export function resetBgmRateLimitDb(): void {
	_pool = null;
	_ready = null;
}

/**
 * ファイルの口から呼ぶ。数えたうえで、通してよいかを返す。
 * 数えられない時(秘密が無い・本番で DB が無い・DB の失敗)は BgmRateLimitUnavailable を投げる。
 */
export function limitBgmDownload(identity: BgmRateIdentity, fmt: BgmFormat, now = new Date()): Promise<BgmRateResult> {
	return limitBgmAction(identity, fmt, now);
}

/** 種類(mp3 / wav / star / stats)を指定して数える。数えられない時の扱いは limitBgmDownload と同じ */
export async function limitBgmAction(
	identity: BgmRateIdentity,
	fmt: BgmLimitKind,
	now = new Date()
): Promise<BgmRateResult> {
	const secret = env.BGM_PUBLIC_API_SECRET;
	if (!secret) throw new BgmRateLimitUnavailable('BGM_PUBLIC_API_SECRET is not set');
	// IP が取れない環境(Vercel 以外の前段で getClientAddress が空を返す等)では、数えられないので止める
	// (全員を 1 人として数えたり、型の崩れで 500 にしたりしない)
	if ('ip' in identity && (typeof identity.ip !== 'string' || identity.ip.trim() === '')) {
		throw new BgmRateLimitUnavailable('client address is not available');
	}
	if ('sub' in identity && (typeof identity.sub !== 'string' || identity.sub === '')) {
		throw new BgmRateLimitUnavailable('subject is not available');
	}
	const keys = rateKeysFor(secret, identity, fmt);
	if (!env.DATABASE_URL) {
		// vite dev で DB を用意していない手元だけ。本番のビルドでは import.meta.env.DEV が false になり、ここは通らない
		if (import.meta.env.DEV) return consumeInMemory(keys, fmt, now);
		throw new BgmRateLimitUnavailable('DATABASE_URL is not set');
	}
	try {
		return await consumeBgmDownload(await rateLimitDb(), keys, fmt, now);
	} catch (e) {
		throw new BgmRateLimitUnavailable(`rate limit store failed: ${(e as Error)?.message ?? String(e)}`);
	}
}
