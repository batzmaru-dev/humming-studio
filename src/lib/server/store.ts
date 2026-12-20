import { Pool } from '@neondatabase/serverless';
import { env } from '$env/dynamic/private';

// Neon Postgres を JSONB ドキュメントストアとして使う。
// 読み書きは行単位で原子的。競合しうる更新(エピソード追加・メンバー変更・
// ストレージ計上)は mutateShow / mutateUser の行ロック(FOR UPDATE)で直列化する。
// 旧実装(Vercel Blob JSON)からは scripts/migrate-from-blob.mjs で移行済み。

export interface Chapter {
	start: number; // 秒
	title: string;
}

export interface Episode {
	id: string;
	title: string;
	/** ショーノート(Markdown / プレーンテキスト) */
	notes: string;
	audioURL: string;
	bytes: number;
	durationSec: number;
	mimeType: string;
	pubDate: string; // ISO8601
	chapters: Chapter[];
	/** 文字起こしファイルの公開URL(WebVTT等)。Podcasting 2.0 の podcast:transcript に載せる */
	transcriptURL?: string;
	/** 文字起こしの MIME(未指定なら text/vtt) */
	transcriptType?: string;
	status: 'published' | 'takedown';
	/** RSS インポート由来(音源は外部ホスティングを参照。ストレージ計上・Blob削除の対象外) */
	external?: boolean;
	/** つなぐホスティング(Castopod)側に同期済みの場合のエピソードID。編集時の更新先特定に使う */
	tsunaguEpisodeId?: number;
	/**
	 * 公開の時に つなぐホスティング へ送れなかった(通信の失敗など)。立っている回だけを、次の公開と
	 * 定期の送り直しで送る(印の無い未送信の回は、運営が Castopod の既存の回と突き合わせる物なので自動では送らない)。
	 */
	tsunaguSyncPending?: boolean;
	/** 送り直しに失敗した回数。上限(TSUNAGU_SYNC_MAX_ATTEMPTS)に達したら自動では送らず、運営が見る */
	tsunaguSyncAttempts?: number;
	/**
	 * 回は つなぐホスティング に送れたが、文字起こしを取り込めていない(Castopod が文字起こしのファイルを
	 * 取りに来た時の失敗)。立っている間は、定期の送り直しで取り込み直す。
	 * 日本語は Apple Podcasts が文字起こしを自動で作らないので、取り込めていないと配信先に文字起こしが出ない。
	 */
	tsunaguTranscriptPending?: boolean;
}

export interface Show {
	slug: string;
	ownerSub: string;
	title: string;
	description: string;
	author: string;
	category: string;
	language: string;
	explicit: boolean;
	artworkURL?: string;
	/** フィードの itunes:owner に載せる連絡先(Spotify 等の所有確認メールが届く) */
	ownerEmail?: string;
	radioKeizaiOptIn: boolean;
	/** つなぐホスティング(Castopod, podcast.radio-keizai.com)側のpodcast ID。最初の公開時に自動作成して控える */
	tsunaguPodcastId?: number;
	/** つなぐホスティング側のhandle(@に続く識別子)。視聴ページ/RSSのURL組み立てに使う */
	tsunaguPodcastHandle?: string;
	/**
	 * フィードの正本を Castopod に切り替えた時刻。これがある番組は /feed/<slug>.xml を
	 * Castopod のフィードへ 301 転送する。既存エピソードを送り終えてから立てる。
	 */
	tsunaguFeedMigratedAt?: string;
	/**
	 * 連絡先メールの変更を Castopod へ送れていない(通信の失敗など)。立っている間は、
	 * 次の番組情報の保存・エピソードの公開・運営の syncOwnerEmail で送り直す。
	 * (とくにアドレスを消したのに公開フィードに残り続けるのを防ぐため)
	 */
	tsunaguOwnerEmailPending?: boolean;
	/**
	 * 番組のアートワークを Castopod へ送れていない(通信の失敗・番組を既定のカバーで作った等)。
	 * 立っている間は、次のエピソードの公開・運営の syncCover で送り直す。
	 */
	tsunaguCoverPending?: boolean;
	/**
	 * カテゴリ・言語・露骨な表現の有無の変更を Castopod へ送れていない(送れていない項目の名前)。
	 * 立っている間は、次の番組情報の保存・エピソードの公開・定期の送り直しで送る。
	 */
	tsunaguMetaPending?: ('category' | 'language' | 'explicit')[];
	/**
	 * こちらでは消したが、Castopod からまだ消せていない回(通信の失敗など)。
	 * tsunaguEpisodeId が無い物は「送った結果を受け取れていなかった回」で、エピソード ID(slug)で探して消す。
	 * 消せるまで定期の送り直しで試す(配信先に残り続けるのを防ぐ)。
	 */
	tsunaguPendingDeletes?: { tsunaguEpisodeId?: number; episodeId: string }[];
	/** 回の送信の失敗を運営に知らせた時刻(同じ失敗で何度も知らせないため) */
	tsunaguSyncFailedAt?: string;
	createdAt: string;
	episodes: Episode[];
	/** チームメンバー(オーナー以外の sub)。エピソードの公開・削除ができる */
	members?: string[];
	/** 番組テンプレート(編集スタイル)。番組メンバー間で共有する。中身はアプリ側の構造をそのまま保持 */
	showTemplates?: ShowTemplate[];
}

/** 番組テンプレート = 編集スタイル(書き出し設定・絵づくり・画像)。サーバは中身を解釈しない */
export interface ShowTemplate {
	id: string;
	name: string;
	createdAt: string;
	/** 最終更新者の sub(表示用) */
	updatedBy?: string;
	videoExport?: unknown;
	videoDesign?: unknown;
	/** base64(埋め込み画像) */
	backgroundImage?: string | null;
	frameImage?: string | null;
}

/** 番組メタデータの編集・チーム管理はオーナーのみ、エピソード操作はメンバーも可 */
export function canPublish(show: Show, sub: string): boolean {
	return show.ownerSub === sub || (show.members ?? []).includes(sub);
}

export interface VoiceProfile {
	id: string;
	name: string;
	weights: number[]; // 周波数ビンごとの声の強さ
	createdAt: string;
}

/** 生放送(ラジオ経済への出演)の放送者オンボーディング状態。初回のみ運営が審査する。 */
export interface BroadcasterProfile {
	/** none=未申請 / pending=審査待ち / approved=承認済(以降の週次予約は自動確定) / rejected=却下 */
	status: 'none' | 'pending' | 'approved' | 'rejected';
	/** オンエア名(番組表・now playing に出す) */
	displayName?: string;
	/** 放送ガイドラインへの同意時刻 */
	guidelineAgreedAt?: string;
	appliedAt?: string;
	reviewedAt?: string;
	reviewNote?: string;
}

export interface User {
	sub: string;
	createdAt: string;
	storageUsed: number;
	shows: string[]; // slugs
	/** 「声を守る」ボイスプロファイル(端末間で共有) */
	voiceProfiles?: VoiceProfile[];
	/** 生放送の放送者審査状態(初回のみ) */
	broadcaster?: BroadcasterProfile;
	/**
	 * アカウント削除を申し込んだ日時(ISO8601)。あれば 30 日後に実際に消す(cron/account-purge)。
	 * 猶予期間中は今までどおり使え、取り消すとこの値が消える。
	 */
	deletionRequestedAt?: string;
}

/** 生放送予約(Pro ユーザーが週 1 で 30 分枠を予約) */
export type ReservationStatus = 'approved' | 'live' | 'completed' | 'cancelled';

export interface LiveReservation {
	id: string;
	sub: string;
	/** 枠開始(UTC ISO8601) */
	slotStart: string;
	durationMin: number;
	status: ReservationStatus;
	/** この生放送を紐づける番組(自分の show の slug)。ライブ中の now playing 表示に使う */
	showSlug: string | null;
	/** 番組タイトル(任意) */
	title: string | null;
	note: string | null;
	/** 承認時に発行した AzuraCast ストリーマー(P3 のアプリが接続情報を取得して使う) */
	azStreamerId: number | null;
	azUsername: string | null;
	/** Icecast SOURCE パスワード(自前生成の機械資格情報。所有者にのみ TLS 越しで返す) */
	azPassword: string | null;
	createdAt: string;
}

/** 規約に合わせた上限 */
export const LIMITS = {
	storagePerUser: 10 * 1024 * 1024 * 1024, // 10GB
	bytesPerEpisode: 500 * 1024 * 1024, // 500MB
	/** サブスク(Pro)のクラウド文字起こし上限(秒/月) */
	transcriptionSecondsPerMonth: 360 * 60,
	/** 生放送 1 枠の長さ(分) */
	liveSlotMinutes: 30,
	/** 予約を受け付ける先の日数(今日から) */
	liveBookingHorizonDays: 14,
	/** 予約可能な枠の時間帯(JST の時、その時台に 30 分刻みで開ける)。運営が広げられる。 */
	liveSlotOpenHoursJst: [19, 20, 21, 22],
	/** 予約開始まで最低これだけ先でないと取れない(分) */
	liveBookingLeadMinutes: 10,
	/** ストリーマー許可窓を枠の前後に広げる余白(分)。アプリの go-live 解禁(5分前)と揃える。 */
	liveStreamerWindowPadMinutes: 5,
	/** 番組テンプレートの最大数(番組ごと) */
	templatesPerShow: 40,
	/** 番組テンプレート全体の最大バイト数(番組ごと・DB 保護) */
	templatesTotalBytes: 8 * 1024 * 1024
};

export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,38})[a-z0-9]$/;

// --- 接続 ---

let _pool: Pool | null = null;

function pool(): Pool {
	if (!_pool) {
		const url = env.DATABASE_URL;
		if (!url) throw new Error('DATABASE_URL is not set');
		_pool = new Pool({ connectionString: url });
	}
	return _pool;
}

async function query<T = Record<string, unknown>>(
	text: string,
	params: unknown[] = []
): Promise<T[]> {
	const result = await pool().query(text, params);
	return result.rows as T[];
}

/** 行ロック付きの読み取り→変更→書き込み。mutator が null を返したら変更なし(ロック解放のみ) */
async function mutateDoc<T>(
	table: 'users' | 'shows',
	keyColumn: 'sub' | 'slug',
	key: string,
	mutator: (doc: T) => T | null
): Promise<T | null> {
	const client = await pool().connect();
	try {
		await client.query('BEGIN');
		const found = await client.query(
			`SELECT doc FROM ${table} WHERE ${keyColumn} = $1 FOR UPDATE`,
			[key]
		);
		if (found.rows.length === 0) {
			await client.query('ROLLBACK');
			return null;
		}
		const updated = mutator(found.rows[0].doc as T);
		if (updated === null) {
			await client.query('ROLLBACK');
			return found.rows[0].doc as T;
		}
		await client.query(`UPDATE ${table} SET doc = $2 WHERE ${keyColumn} = $1`, [
			key,
			JSON.stringify(updated)
		]);
		await client.query('COMMIT');
		return updated;
	} catch (e) {
		await client.query('ROLLBACK').catch(() => {});
		throw e;
	} finally {
		client.release();
	}
}

// --- User ---

export async function getUser(sub: string): Promise<User | null> {
	const rows = await query<{ doc: User }>('SELECT doc FROM users WHERE sub = $1', [sub]);
	return rows[0]?.doc ?? null;
}

export async function saveUser(user: User): Promise<void> {
	await query('INSERT INTO users (sub, doc) VALUES ($1, $2) ON CONFLICT (sub) DO UPDATE SET doc = $2', [
		user.sub,
		JSON.stringify(user)
	]);
}

export async function getOrCreateUser(sub: string): Promise<User> {
	const fresh: User = { sub, createdAt: new Date().toISOString(), storageUsed: 0, shows: [] };
	// 既存があればそのまま、無ければ作成(競合しても既存が勝つ)
	await query('INSERT INTO users (sub, doc) VALUES ($1, $2) ON CONFLICT (sub) DO NOTHING', [
		sub,
		JSON.stringify(fresh)
	]);
	return (await getUser(sub)) ?? fresh;
}

/**
 * ユーザードキュメントの原子的更新(行ロック)。
 * mutator が例外を投げるとロールバックされる(ストレージ上限チェックに使う)。
 */
export async function mutateUser(
	sub: string,
	mutator: (user: User) => User | null
): Promise<User | null> {
	await getOrCreateUser(sub);
	return mutateDoc<User>('users', 'sub', sub, mutator);
}

// --- アカウント削除 ---

/** 削除を申し込む。すでに申込み済みなら、最初の申込みの日時を保つ(猶予を延ばさない) */
export async function requestAccountDeletion(sub: string, now = new Date()): Promise<User> {
	const updated = await mutateUser(sub, (user) => {
		if (user.deletionRequestedAt) return null;
		user.deletionRequestedAt = now.toISOString();
		return user;
	});
	return updated as User;
}

/** 削除の申込みを取り消す */
export async function cancelAccountDeletion(sub: string): Promise<User> {
	const updated = await mutateUser(sub, (user) => {
		if (!user.deletionRequestedAt) return null;
		delete user.deletionRequestedAt;
		return user;
	});
	return updated as User;
}

/** 削除を申し込んでいる利用者(猶予中のものも含む。消してよいかは呼び出し側で判定する) */
export async function listUsersRequestingDeletion(): Promise<User[]> {
	const rows = await query<{ doc: User }>(
		"SELECT doc FROM users WHERE doc ? 'deletionRequestedAt' ORDER BY doc->>'deletionRequestedAt'"
	);
	return rows.map((r) => r.doc);
}

/** 番組の行と、その番組の招待コードを消す */
export async function deleteShowRow(slug: string): Promise<void> {
	await query('DELETE FROM invites WHERE slug = $1', [slug]);
	await query('DELETE FROM shows WHERE slug = $1', [slug]);
}

/** 利用者の番組一覧から slug を取り除く(番組が消えた時・メンバーから外れた時) */
export async function removeShowFromUser(sub: string, slug: string): Promise<void> {
	await mutateDoc<User>('users', 'sub', sub, (user) => {
		if (!user.shows.includes(slug)) return null;
		user.shows = user.shows.filter((s) => s !== slug);
		return user;
	});
}

/** テーブルがあるか(entitlements と unlock_codes は、初めて使う時に作られるので無いことがある) */
async function tableExists(name: string): Promise<boolean> {
	const rows = await query<{ t: string | null }>('SELECT to_regclass($1) AS t', [name]);
	return rows[0]?.t != null;
}

/**
 * 利用者に結び付いた行を消す(番組とファイルは、先に呼び出し側で消しておく)。
 * - プランの記録・利用量・放送の予約・アカウント情報は行ごと消す
 * - 解放コードは、アカウントとの結び付きだけ外す(コードと端末の記録は残す。買い切りの権利は端末に付くため)
 */
export async function deleteUserRows(sub: string): Promise<Record<string, number>> {
	const counts: Record<string, number> = {};
	const run = async (label: string, sql: string) => {
		const result = await pool().query(sql, [sub]);
		counts[label] = result.rowCount ?? 0;
	};
	if (await tableExists('entitlements')) await run('entitlements', 'DELETE FROM entitlements WHERE sub = $1');
	if (await tableExists('unlock_codes'))
		await run('unlock_codes_unlinked', 'UPDATE unlock_codes SET sub = NULL WHERE sub = $1');
	await run('ai_usage', 'DELETE FROM ai_usage WHERE sub = $1');
	// BGM/SE の AI 生成は 2026-12 に終了し、この表に書く処理は無くなった。表を落とすまでは消す行を残す
	await run('audio_gen_usage', 'DELETE FROM audio_gen_usage WHERE sub = $1');
	await run('live_reservations', 'DELETE FROM live_reservations WHERE sub = $1');
	await run('users', 'DELETE FROM users WHERE sub = $1');
	return counts;
}

// --- Show ---

export async function getShow(slug: string): Promise<Show | null> {
	const rows = await query<{ doc: Show }>('SELECT doc FROM shows WHERE slug = $1', [slug]);
	return rows[0]?.doc ?? null;
}

export async function saveShow(show: Show): Promise<void> {
	await query(
		'INSERT INTO shows (slug, doc) VALUES ($1, $2) ON CONFLICT (slug) DO UPDATE SET doc = $2',
		[show.slug, JSON.stringify(show)]
	);
}

/** 番組ドキュメントの原子的更新(行ロック)。番組が無ければ null */
/**
 * その URL のファイルを、どこかの番組(回の音声・文字起こし・アートワーク)が使っているか。
 * ファイルを消す前と、公開で URL を受け取る時に確かめる(他の番組のファイルを指す URL を渡して消させない)
 */
export async function blobReferenced(url: string): Promise<boolean> {
	const rows = await query('SELECT 1 FROM shows WHERE position($1 in doc::text) > 0 LIMIT 1', [url]);
	return rows.length > 0;
}

export async function mutateShow(
	slug: string,
	mutator: (show: Show) => Show | null
): Promise<Show | null> {
	return mutateDoc<Show>('shows', 'slug', slug, mutator);
}

// --- 全ショーの索引(ラジオ経済のディレクトリ用) ---

export async function listShowSlugs(): Promise<string[]> {
	const rows = await query<{ slug: string }>('SELECT slug FROM shows ORDER BY slug');
	return rows.map((r) => r.slug);
}

// --- チーム招待コード(一回限り。消費は DELETE RETURNING で原子的) ---

export async function createInvite(slug: string): Promise<string> {
	// 紛らわしい文字を除いた 8 文字コード
	const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
	const bytes = crypto.getRandomValues(new Uint8Array(8));
	const code = [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
	await query('INSERT INTO invites (code, slug) VALUES ($1, $2)', [code, slug]);
	return code;
}

export async function consumeInvite(code: string): Promise<string | null> {
	if (!/^[A-Z2-9]{8}$/.test(code)) return null;
	const rows = await query<{ slug: string }>(
		'DELETE FROM invites WHERE code = $1 RETURNING slug',
		[code]
	);
	return rows[0]?.slug ?? null;
}

// --- AI 使用量(サブスクのクラウド文字起こしメータリング) ---

/** 今月の使用秒数を加算して合計を返す(原子的 UPSERT) */
export async function addTranscriptionUsage(sub: string, seconds: number): Promise<number> {
	const month = new Date().toISOString().slice(0, 7); // YYYY-MM
	const rows = await query<{ seconds: number }>(
		`INSERT INTO ai_usage (sub, month, seconds) VALUES ($1, $2, $3)
		 ON CONFLICT (sub, month) DO UPDATE SET seconds = ai_usage.seconds + $3
		 RETURNING seconds`,
		[sub, month, seconds]
	);
	return Number(rows[0]?.seconds ?? seconds);
}

/** 今月の使用秒数 */
export async function getTranscriptionUsage(sub: string): Promise<number> {
	const month = new Date().toISOString().slice(0, 7);
	const rows = await query<{ seconds: number }>(
		'SELECT seconds FROM ai_usage WHERE sub = $1 AND month = $2',
		[sub, month]
	);
	return Number(rows[0]?.seconds ?? 0);
}

// --- 生放送: 放送者オンボーディング(ユーザー doc 上の審査状態) ---

export async function getBroadcaster(sub: string): Promise<BroadcasterProfile> {
	const user = await getUser(sub);
	return user?.broadcaster ?? { status: 'none' };
}

/** ガイドライン同意 + 放送者申請(→ pending)。既に approved ならそのまま返す。 */
export async function applyBroadcaster(
	sub: string,
	displayName: string
): Promise<BroadcasterProfile> {
	const updated = await mutateUser(sub, (u) => {
		const cur = u.broadcaster;
		if (cur?.status === 'approved') return null; // 変更なし
		const now = new Date().toISOString();
		u.broadcaster = {
			status: 'pending',
			displayName: displayName || cur?.displayName,
			guidelineAgreedAt: now,
			appliedAt: now
		};
		return u;
	});
	return updated?.broadcaster ?? { status: 'pending' };
}

/** 運営による放送者審査(承認 / 却下)。 */
export async function reviewBroadcaster(
	sub: string,
	approve: boolean,
	note?: string
): Promise<BroadcasterProfile | null> {
	const updated = await mutateUser(sub, (u) => {
		if (!u.broadcaster) u.broadcaster = { status: 'none' };
		u.broadcaster.status = approve ? 'approved' : 'rejected';
		u.broadcaster.reviewedAt = new Date().toISOString();
		if (note) u.broadcaster.reviewNote = note;
		return u;
	});
	return updated?.broadcaster ?? null;
}

/** 審査待ちの放送者一覧(運営 UI 用)。JSONB を直接クエリ。 */
export async function listPendingBroadcasters(): Promise<
	{ sub: string; broadcaster: BroadcasterProfile }[]
> {
	const rows = await query<{ sub: string; broadcaster: BroadcasterProfile }>(
		`SELECT sub, doc->'broadcaster' AS broadcaster FROM users
		 WHERE doc->'broadcaster'->>'status' = 'pending'
		 ORDER BY doc->'broadcaster'->>'appliedAt'`
	);
	return rows;
}

// --- 生放送: 予約(専用テーブル。枠の重複は部分 UNIQUE INDEX で原子的に防ぐ) ---

function rowToReservation(r: Record<string, unknown>): LiveReservation {
	return {
		id: r.id as string,
		sub: r.sub as string,
		slotStart: new Date(r.slot_start as string).toISOString(),
		durationMin: Number(r.duration_min),
		status: r.status as ReservationStatus,
		showSlug: (r.show_slug as string | null) ?? null,
		title: (r.title as string | null) ?? null,
		note: (r.note as string | null) ?? null,
		azStreamerId: r.az_streamer_id == null ? null : Number(r.az_streamer_id),
		azUsername: (r.az_username as string | null) ?? null,
		azPassword: (r.az_password as string | null) ?? null,
		createdAt: new Date(r.created_at as string).toISOString()
	};
}

export async function getReservation(id: string): Promise<LiveReservation | null> {
	const rows = await query('SELECT * FROM live_reservations WHERE id = $1', [id]);
	return rows[0] ? rowToReservation(rows[0]) : null;
}

export async function listReservationsBySub(sub: string): Promise<LiveReservation[]> {
	const rows = await query(
		'SELECT * FROM live_reservations WHERE sub = $1 ORDER BY slot_start DESC',
		[sub]
	);
	return rows.map(rowToReservation);
}

/** アクティブ(承認済/放送中)な予約を時間範囲で取得。空き枠計算に使う。 */
export async function listActiveReservations(
	fromUTC: Date,
	toUTC: Date
): Promise<LiveReservation[]> {
	const rows = await query(
		`SELECT * FROM live_reservations
		 WHERE status IN ('approved','live') AND slot_start >= $1 AND slot_start < $2
		 ORDER BY slot_start`,
		[fromUTC.toISOString(), toUTC.toISOString()]
	);
	return rows.map(rowToReservation);
}

/** 運営 UI 用: これから放送されるアクティブな予約一覧。 */
export async function listUpcomingReservations(): Promise<LiveReservation[]> {
	const rows = await query(
		`SELECT * FROM live_reservations
		 WHERE status IN ('approved','live') AND slot_start >= now() - interval '1 hour'
		 ORDER BY slot_start`
	);
	return rows.map(rowToReservation);
}

/** 今まさに放送枠の時間内にあるアクティブ予約(前後 pad 分の余白込み)。/live/now 用。 */
export async function getActiveLiveReservationNow(padMinutes = 5): Promise<LiveReservation | null> {
	const rows = await query(
		`SELECT * FROM live_reservations
		 WHERE status IN ('approved','live')
		   AND now() >= slot_start - ($1 || ' minutes')::interval
		   AND now() <= slot_start + ((duration_min + $1) || ' minutes')::interval
		 ORDER BY slot_start DESC
		 LIMIT 1`,
		[padMinutes]
	);
	return rows[0] ? rowToReservation(rows[0]) : null;
}

/** 枠の終了時刻を過ぎたのにまだアクティブな予約(cron の後始末対象)。 */
export async function getEndedActiveReservations(): Promise<LiveReservation[]> {
	const rows = await query(
		`SELECT * FROM live_reservations
		 WHERE status IN ('approved','live')
		   AND now() > slot_start + (duration_min || ' minutes')::interval
		 ORDER BY slot_start`
	);
	return rows.map(rowToReservation);
}

export class SlotTakenError extends Error {}
export class WeeklyLimitError extends Error {}

/**
 * 予約を作成(status=approved)。
 * - 同一枠の二重予約は部分 UNIQUE INDEX 違反 → SlotTakenError。
 * - 同一 ISO 週(JST)に既存のアクティブ予約があれば WeeklyLimitError(週 1 回)。
 * ストリーマー発行は呼び出し側(API)が承認後に行い attachStreamer で紐づける。
 */
export async function createReservation(params: {
	id: string;
	sub: string;
	slotStartUTC: Date;
	durationMin: number;
	showSlug: string | null;
	title: string | null;
	note: string | null;
}): Promise<LiveReservation> {
	// 週 1 回制限: 同じ JST の ISO 週にアクティブ予約があれば拒否
	const weekKey = isoWeekKeyJst(params.slotStartUTC);
	const existing = await query<{ slot_start: string }>(
		`SELECT slot_start FROM live_reservations
		 WHERE sub = $1 AND status IN ('approved','live')`,
		[params.sub]
	);
	for (const e of existing) {
		if (isoWeekKeyJst(new Date(e.slot_start)) === weekKey) {
			throw new WeeklyLimitError('この週は既に予約があります(予約は週 1 回まで)');
		}
	}
	try {
		const rows = await query(
			`INSERT INTO live_reservations (id, sub, slot_start, duration_min, status, show_slug, title, note)
			 VALUES ($1, $2, $3, $4, 'approved', $5, $6, $7)
			 RETURNING *`,
			[
				params.id,
				params.sub,
				params.slotStartUTC.toISOString(),
				params.durationMin,
				params.showSlug,
				params.title,
				params.note
			]
		);
		return rowToReservation(rows[0]);
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		if (msg.includes('live_reservations_slot_uniq') || msg.includes('duplicate key')) {
			throw new SlotTakenError('この枠は既に予約されています');
		}
		throw e;
	}
}

export async function attachStreamer(
	id: string,
	s: { azStreamerId: number; azUsername: string; azPassword: string }
): Promise<void> {
	await query(
		`UPDATE live_reservations
		 SET az_streamer_id = $2, az_username = $3, az_password = $4
		 WHERE id = $1`,
		[id, s.azStreamerId, s.azUsername, s.azPassword]
	);
}

export async function setReservationStatus(
	id: string,
	status: ReservationStatus
): Promise<void> {
	await query('UPDATE live_reservations SET status = $2 WHERE id = $1', [id, status]);
}

/** ISO 週キー(JST 基準)。"2026-W29" 形式。週 1 回制限の判定に使う。 */
function isoWeekKeyJst(dateUTC: Date): string {
	const jst = new Date(dateUTC.getTime() + 9 * 60 * 60 * 1000);
	// ISO week: 木曜日を含む週の年・週番号
	const d = new Date(Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate()));
	const day = d.getUTCDay() === 0 ? 7 : d.getUTCDay();
	d.setUTCDate(d.getUTCDate() + 4 - day);
	const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
	const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
	return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

// --- スキーマ(初期化スクリプトと移行スクリプトから使う) ---

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
	sub  text PRIMARY KEY,
	doc  jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS shows (
	slug text PRIMARY KEY,
	doc  jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS invites (
	code       text PRIMARY KEY,
	slug       text NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ai_usage (
	sub     text NOT NULL,
	month   text NOT NULL,
	seconds double precision NOT NULL DEFAULT 0,
	PRIMARY KEY (sub, month)
);
-- BGM/SE の AI 生成(2026-12 終了)の利用量。もう書かない。本番の表を落とすのは別の判断(件数を確かめてから)
CREATE TABLE IF NOT EXISTS audio_gen_usage (
	sub   text NOT NULL,
	month text NOT NULL,
	count integer NOT NULL DEFAULT 0,
	PRIMARY KEY (sub, month)
);
CREATE TABLE IF NOT EXISTS live_reservations (
	id             text PRIMARY KEY,
	sub            text NOT NULL,
	slot_start     timestamptz NOT NULL,
	duration_min   integer NOT NULL DEFAULT 30,
	status         text NOT NULL DEFAULT 'approved',
	show_slug      text,
	title          text,
	note           text,
	az_streamer_id integer,
	az_username    text,
	az_password    text,
	created_at     timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE live_reservations ADD COLUMN IF NOT EXISTS show_slug text;
-- 同一枠はアクティブな予約 1 件だけ(二重予約を DB レベルで防ぐ)
CREATE UNIQUE INDEX IF NOT EXISTS live_reservations_slot_uniq
	ON live_reservations (slot_start) WHERE status IN ('approved','live');
CREATE INDEX IF NOT EXISTS live_reservations_sub_idx ON live_reservations (sub);
`;
