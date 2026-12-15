import { createHash } from 'node:crypto';
import { env } from '$env/dynamic/private';
import { prepareCover, type PreparedCover } from './podcastCover';

// Humming Studio → つなぐホスティング（Castopod / podcast.radio-keizai.com）。
// 番組ホストは Castopod へのログインを一切意識しない設計（2026-08-24 決定）。
// Humming Studio 側は RadioSystem と同じ共有 REST API クレデンシャルでサーバー間通信のみ行う。
//
// 2026-11-25: RSS 配信を Castopod へ一本化する方針に変更(川上決定)。Castopod 側に番組の
// 作成・更新・削除 API を追加したので(castopod-overrides/PodcastController.php)、番組は
// 公開の時点で自動作成する。フィードの正本は Castopod になり、Humming Studio の
// /feed/<slug>.xml は移行済みの番組について Castopod のフィードへ 301 転送する。
//
// azuracast.ts / asc.ts と同じ conventions: cfg() が env 不足で null を返す(=機能ごと無効)。

function cfg() {
	const base = env.TSUNAGU_HOSTING_BASE_URL;
	const username = env.TSUNAGU_HOSTING_USERNAME;
	const password = env.TSUNAGU_HOSTING_PASSWORD;
	const userIdRaw = env.TSUNAGU_HOSTING_USER_ID;
	const userId = userIdRaw ? Number(userIdRaw) : NaN;
	if (!base || !username || !password || !Number.isFinite(userId)) return null;
	return { base, username, password, userId };
}

/** つなぐホスティング連携が構成済みか(env未設定なら公開時の自動同期をスキップ) */
export function tsunaguHostingConfigured(): boolean {
	return cfg() !== null;
}

/** つなぐホスティングが 2xx 以外を返したとき。status で 409(重複)や 400(検証エラー)を見分ける */
export class TsunaguHostingError extends Error {
	constructor(
		public status: number,
		body: string
	) {
		super(`つなぐホスティング ${status}: ${body.slice(0, 300)}`);
	}
}

async function th<T>(
	path: string,
	init: { method: string; body?: FormData | URLSearchParams; timeoutMs?: number }
): Promise<T> {
	const c = cfg();
	if (!c) {
		throw new Error(
			'つなぐホスティングが未設定です (TSUNAGU_HOSTING_BASE_URL / _USERNAME / _PASSWORD / _USER_ID)'
		);
	}
	const auth = 'Basic ' + Buffer.from(`${c.username}:${c.password}`).toString('base64');
	const res = await fetch(`${c.base}/api/rest/v1${path}`, {
		method: init.method,
		headers: { Authorization: auth },
		body: init.body,
		signal: AbortSignal.timeout(init.timeoutMs ?? 60_000)
	});
	if (!res.ok) {
		const text = await res.text().catch(() => '');
		throw new TsunaguHostingError(res.status, text);
	}
	return res.json() as Promise<T>;
}

export interface TsunaguEpisode {
	id: number;
	slug: string;
	/** 文字起こしが付いているか(transcript_url の取り込みの結果)。2026-12-15 に Castopod 側へ追加。古い版は返さない */
	has_transcript?: boolean;
	title: string;
	audio_url: string;
	cover_url: string;
}

/** 番組の視聴ページURL(@handle)。env未設定でも既定ホストで組み立てる(表示用途のフォールバック) */
export function tsunaguListenUrl(handle: string): string {
	const base = cfg()?.base ?? 'https://podcast.radio-keizai.com';
	return `${base}/@${handle}`;
}

/** 番組のRSSフィードURL */
export function tsunaguRssUrl(handle: string): string {
	const base = cfg()?.base ?? 'https://podcast.radio-keizai.com';
	return `${base}/@${handle}/feed.xml`;
}

export interface TsunaguPodcast {
	id: number;
	handle: string;
	title: string;
	feed_url: string;
	cover_url: string;
	/** フィードに連絡先メール(itunes:email)を出しているか。2026-12-03 に Castopod 側へ追加 */
	owner_email_in_feed?: boolean;
}

const DEFAULT_COVER_URL = 'https://humming-studio.com/default-cover.png';
export const FALLBACK_OWNER_EMAIL = 'info@tsunagu-hito.com';

/**
 * メールアドレスの形か。Castopod(CodeIgniter の valid_email = PHP の FILTER_VALIDATE_EMAIL)が
 * 受け付ける範囲より狭めにとる(ここを通したのに Castopod で 400 になると番組の作成ごと失敗するため)。
 * ASCII のみ・ローカル部 64 文字以内・全体 254 文字以内・ドメインはドット区切りでトップレベルは英字 2 文字以上。
 * ドメインのラベルで 3・4 文字目が "--" のもの(xn-- を除く)も弾く。CodeIgniter の valid_email は
 * ドメインを idn_to_ascii(UTS46)に通してから検査し、ICU はこの形を誤り(HYPHEN_3_4)として返すため。
 * (xn-- の punycode が正しいかまではここで確かめない。作成時に弾かれた場合は createPodcast が
 *  アドレス無しで作り直す)
 */
const EMAIL_PATTERN =
	/^[A-Za-z0-9!#$%&'*+\/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+\/=?^_`{|}~-]+)*@(?:(?!(?![xX][nN])[A-Za-z0-9]{2}--)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

/**
 * 利用者が自分で入れた連絡先メールか。そうなら前後の空白を除いたアドレスを、違えば null を返す。
 * 予備のアドレス(FALLBACK_OWNER_EMAIL)と同じ文字列でも、利用者が入れたものなら利用者のものとして扱う。
 */
export function userOwnerEmail(raw: string | null | undefined): string | null {
	if (typeof raw !== 'string') return null;
	const email = raw.trim();
	if (email === '' || email.length > 254) return null;
	if (email.indexOf('@') > 64) return null;
	return EMAIL_PATTERN.test(email) ? email : null;
}

/**
 * Castopod に送る連絡先メールの項目(owner_email / owner_email_in_feed)。
 * 利用者が入れた番組だけフィードに出す(Spotify 等の所有確認に要る)。入れていない番組は
 * 予備のアドレスを owner_email に入れ(Castopod の必須項目のため)、フィードには出さない
 * (運営のアドレスを利用者の番組のフィードに載せない)。
 */
function ownerEmailFields(raw: string | null | undefined): {
	owner_email: string;
	owner_email_in_feed: 'yes' | 'no';
} {
	const email = userOwnerEmail(raw);
	return email
		? { owner_email: email, owner_email_in_feed: 'yes' }
		: { owner_email: FALLBACK_OWNER_EMAIL, owner_email_in_feed: 'no' };
}

/**
 * ログ・応答に出す失敗の理由から、メールアドレスらしい部分を伏せる。
 * Castopod の応答本文(JSON や HTML でエスケープされていることがある)がそのまま入るため、
 * 元のアドレスとの一致ではなく「@ を含む空白区切りのまとまり」をまるごと伏せる。
 */
export function redactEmails(message: string): string {
	return message.replace(/\S*@\S*/g, '<email>');
}

/**
 * Humming Studio の slug([a-z0-9-]{3,40})から Castopod の handle([a-zA-Z0-9_]{1,32})を作る。
 * handle はフィード URL の一部になり、作成後は変えられない。
 */
export function tsunaguHandleFromSlug(slug: string): string {
	return slug.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 32);
}

/**
 * フィードの正本が Castopod に移った番組か。移行済みなら /feed/<slug>.xml は転送し、
 * API が返す feedURL も Castopod のものにする。
 * (番組を Castopod に作っただけでは true にしない。既存エピソードを送り終えてから
 *  tsunaguFeedMigratedAt を立てる。途中で切り替えると購読者から見て話数が減るため)
 */
export function tsunaguFeedMigrated(show: {
	tsunaguPodcastHandle?: string;
	tsunaguFeedMigratedAt?: string;
}): boolean {
	return Boolean(show.tsunaguPodcastHandle && show.tsunaguFeedMigratedAt);
}

/** 利用者に見せるフィード URL(移行済みなら Castopod、未移行なら Humming Studio) */
export function publicFeedUrl(show: {
	slug: string;
	tsunaguPodcastHandle?: string;
	tsunaguFeedMigratedAt?: string;
}): string {
	return tsunaguFeedMigrated(show)
		? tsunaguRssUrl(show.tsunaguPodcastHandle!)
		: `https://humming-studio.com/feed/${show.slug}.xml`;
}

/** 番組のカテゴリ・言語・露骨な表現の有無(配信先の必須項目。Castopod の既定は Arts / ja / なし) */
export interface PodcastMeta {
	/** Apple のカテゴリ名(例: Society & Culture) */
	category?: string;
	/** 言語コード(ja・en など) */
	language?: string;
	explicit?: boolean;
}

function setMeta(form: FormData, meta: PodcastMeta) {
	if (meta.category?.trim()) form.set('category', meta.category.trim());
	if (meta.language?.trim()) form.set('language', meta.language.trim().slice(0, 2).toLowerCase());
	if (meta.explicit !== undefined) form.set('explicit', meta.explicit ? 'yes' : 'no');
}

async function fetchBlob(url: string, timeoutMs = 60_000): Promise<Blob> {
	const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
	if (!res.ok) throw new Error(`ファイルの取得に失敗しました: ${res.status} ${url}`);
	return res.blob();
}

/**
 * 番組のアートワークを取ってきて、Castopod が受け付ける形(1400〜3000px の正方形 jpg / png)に整える。
 * 取れない・画像として読めない時は例外
 */
export async function fetchCover(url: string, format?: 'jpeg' | 'png'): Promise<PreparedCover> {
	return prepareCover(await fetchBlob(url), { format });
}

/** Castopod のカバーの URL の拡張子から形式を決める(分からなければ undefined) */
export function coverFormatOf(url: string | undefined | null): 'jpeg' | 'png' | undefined {
	const ext = (url ?? '').split('?')[0].split('.').pop()?.toLowerCase();
	return ext === 'png' ? 'png' : ext === 'jpg' || ext === 'jpeg' ? 'jpeg' : undefined;
}

/** Castopod の scheduled_publication_date 用(Y-m-d H:i、UTC) */
function castopodDate(iso: string): string {
	return new Date(iso).toISOString().slice(0, 16).replace('T', ' ');
}

/**
 * Castopod 側の回の slug。Humming Studio のエピソード ID(UUID)はそのまま使う。
 * RSS から取り込んだ番組の ID は元のフィードの GUID(URL など)で、Castopod の slug に使えない文字や
 * 長さ(128 字まで)のことがあるので、その時は ID から決まる短い名前にする(同じ ID なら毎回同じ)。
 */
export function tsunaguEpisodeSlug(episodeId: string): string {
	if (/^[A-Za-z0-9_-]{1,128}$/.test(episodeId)) return episodeId;
	return `ep-${createHash('sha256').update(episodeId).digest('hex').slice(0, 32)}`;
}

/** 番組の中から、エピソード ID に対応する slug の回を探す(未公開の回も含む) */
async function findEpisodeBySlug(podcastId: number, episodeId: string): Promise<TsunaguEpisode | null> {
	const slug = tsunaguEpisodeSlug(episodeId);
	const PAGE = 100;
	for (let offset = 0; offset < 5000; offset += PAGE) {
		const page = await th<TsunaguEpisode[]>(`/episodes?podcastIds=${podcastId}&limit=${PAGE}&offset=${offset}`, {
			method: 'GET'
		});
		const hit = page.find((e) => e.slug === slug);
		if (hit) return hit;
		if (page.length < PAGE) break;
	}
	return null;
}

export const tsunaguHosting = {
	/** 番組の中から、エピソード ID(slug)の一致する回を探す。無ければ null */
	findEpisode: findEpisodeBySlug,

	configured: tsunaguHostingConfigured,
	listenUrl: tsunaguListenUrl,
	rssUrl: tsunaguRssUrl,

	/**
	 * 番組を Castopod に作る。handle は slug から作り、既に使われていれば(409)
	 * 末尾に _2, _3… を付けて取り直す。
	 * カバーは Castopod の要件(1400px 以上の正方形 jpg/png)を満たさないと 400 になるので、
	 * 番組のアートワークを先に整えて(小さい物は拡大・正方形でない物は中央を切り抜き。podcastCover.ts)送る。
	 * アートワークが無い・取れない・それでも弾かれた時だけ既定のカバーで作る(番組を作れないよりよい)。
	 * 既定のカバーで作った時は usedDefaultCover が true(後でアートワークを送り直せるよう、呼び出し側が覚える)
	 */
	createPodcast: async (params: {
		slug: string;
		title: string;
		description: string;
		author: string;
		ownerEmail?: string;
		artworkURL?: string;
		meta?: PodcastMeta;
	}): Promise<TsunaguPodcast & { usedDefaultCover: boolean }> => {
		const c = cfg();
		if (!c) throw new Error('つなぐホスティングが未設定です');

		const base = tsunaguHandleFromSlug(params.slug);
		const covers: string[] = [];
		if (params.artworkURL) covers.push(params.artworkURL);
		covers.push(DEFAULT_COVER_URL);

		const attempt = async (
			owner: ReturnType<typeof ownerEmailFields>
		): Promise<TsunaguPodcast & { usedDefaultCover: boolean }> => {
			let lastError: unknown;
			for (const coverURL of covers) {
				const isDefault = coverURL === DEFAULT_COVER_URL;
				let cover: PreparedCover;
				try {
					cover = await fetchCover(coverURL);
				} catch (e) {
					lastError = e;
					console.error(
						`[tsunagu-hosting] cover unusable for slug=${params.slug} (${isDefault ? 'default' : 'show artwork'}): ${(e as Error)?.message ?? String(e)}`
					);
					continue;
				}
				if (cover.changed) console.log(`[tsunagu-hosting] cover adjusted for slug=${params.slug}: ${cover.changed}`);
				for (let n = 1; n <= 5; n++) {
					const suffix = n === 1 ? '' : `_${n}`;
					const handle = base.slice(0, 32 - suffix.length) + suffix;
					const form = new FormData();
					form.set('created_by', String(c.userId));
					// 連絡先メールは title / description より前に置く(FrankenPHP の multipart は、
					// 日本語を含む長い値の後ろにある項目を読み落とすことがあるため)
					form.set('owner_email', owner.owner_email);
					form.set('owner_email_in_feed', owner.owner_email_in_feed);
					// カテゴリ・言語・露骨な表現も、同じ理由で title / description より前に置く
					setMeta(form, params.meta ?? {});
					form.set('title', params.title.slice(0, 128));
					form.set('handle', handle);
					// Castopod は説明が必須
					form.set('description', params.description.trim() || params.title);
					form.set('owner_name', params.author || params.title);
					// Castopod は publisher をフィードの itunes:author に出す。番組の発信者名を入れる
					form.set('publisher', params.author || params.title);
					form.set('cover', cover.blob, cover.filename);
					try {
						const created = await th<TsunaguPodcast>('/podcasts', {
							method: 'POST',
							body: form,
							timeoutMs: 120_000
						});
						if (isDefault && params.artworkURL) {
							console.error(`[tsunagu-hosting] podcast created with the default cover (show artwork was not usable): slug=${params.slug}`);
						}
						return { ...created, usedDefaultCover: isDefault };
					} catch (e) {
						lastError = e;
						if (e instanceof TsunaguHostingError && e.status === 409) continue; // handle 重複 → 次の候補
						break; // 400(カバー不適合など)→ 次のカバーで試す
					}
				}
				if (!(lastError instanceof TsunaguHostingError && lastError.status === 400)) break;
			}
			throw lastError instanceof Error ? lastError : new Error('番組を作成できませんでした');
		};

		const owner = ownerEmailFields(params.ownerEmail);
		try {
			return await attempt(owner);
		} catch (e) {
			// 利用者のアドレスを Castopod の valid_email が受け付けなかった場合(こちらの検査との差)も、
			// 既定のカバーまで 400 になる。番組の作成(=初回公開)ごと失敗させず、アドレス無しで作り直す。
			// フィードにはアドレスが出ないので、運営が気づけるようログに残す(アドレスそのものは出さない)
			if (owner.owner_email_in_feed === 'yes' && e instanceof TsunaguHostingError && e.status === 400) {
				console.error(
					`[tsunagu-hosting] podcast create rejected (400) with owner email; retrying without it: slug=${params.slug} (${redactEmails(e.message)})`
				);
				return attempt(ownerEmailFields(undefined));
			}
			throw e;
		}
	},

	/** 番組の情報(今のカバーの URL など) */
	getPodcast: async (podcastId: number): Promise<TsunaguPodcast> =>
		th<TsunaguPodcast>(`/podcasts/${podcastId}`, { method: 'GET' }),

	/**
	 * 番組のタイトル・説明・発信者名・連絡先メール・カバーを Castopod 側にも反映する(送った項目だけ更新)。
	 * ownerEmail: undefined なら触らない。利用者のアドレスならそれをフィードに出す。
	 * 空文字(またはメールの形でない値)なら予備のアドレスを入れてフィードには出さない。
	 * cover: fetchCover で整えた画像。渡した時だけカバーを差し替える
	 */
	updatePodcast: async (params: {
		podcastId: number;
		title?: string;
		description?: string;
		author?: string;
		ownerEmail?: string;
		cover?: PreparedCover;
		meta?: PodcastMeta;
	}): Promise<TsunaguPodcast> => {
		const c = cfg();
		if (!c) throw new Error('つなぐホスティングが未設定です');
		const form = new FormData();
		form.set('updated_by', String(c.userId));
		// 連絡先メールは title / description より前に置く(createPodcast と同じ理由)
		if (params.ownerEmail !== undefined) {
			const owner = ownerEmailFields(params.ownerEmail);
			form.set('owner_email', owner.owner_email);
			form.set('owner_email_in_feed', owner.owner_email_in_feed);
		}
		if (params.meta) setMeta(form, params.meta);
		if (params.title !== undefined) form.set('title', params.title.slice(0, 128));
		if (params.description !== undefined && params.description.trim() !== '')
			form.set('description', params.description);
		if (params.author !== undefined && params.author !== '') {
			form.set('owner_name', params.author);
			form.set('publisher', params.author);
		}
		// 画像は最後に置く(大きな項目の後ろの項目を読み落とす FrankenPHP の不具合を避ける)
		if (params.cover) form.set('cover', params.cover.blob, params.cover.filename);
		return th<TsunaguPodcast>(`/podcasts/${params.podcastId}`, {
			method: 'POST',
			body: form,
			timeoutMs: params.cover ? 120_000 : undefined
		});
	},

	/**
	 * エピソードを作成して公開する(Castopod REST API は create → publish の2段階)。
	 *
	 * 音声は Castopod 側が audioURL(Vercel Blob の公開 URL)へ直接取りに行く(audio_url。
	 * 2026-11-25 に Castopod へ追加)。この関数を経由して転送しないので、大きな音声でも
	 * こちらのメモリ・実行時間に乗らない。
	 * slug と guid には Humming Studio 側のエピソード UUID を使う。guid を揃えておくと、
	 * フィードを Castopod へ切り替えたときに購読アプリが同じ回として扱う(新着の重複を防ぐ)。
	 * ファイルを添付しないので application/x-www-form-urlencoded で送る
	 * (multipart で日本語の説明文を送ると URL 系の項目を読み落とす既知の不具合を避ける)。
	 */
	createAndPublishEpisode: async (params: {
		podcastId: number;
		episodeId: string;
		title: string;
		description: string;
		audioURL: string;
		transcriptURL?: string;
		/** チャプター(podcast:chapters の JSON)の公開 URL。Castopod のフィードに URL のまま載る */
		chaptersURL?: string;
		/** 元の公開日時(ISO8601)。過去のエピソードを移すとき、公開日を保つために渡す */
		pubDate?: string;
		/** 作成(Castopod が音声を取りに行く)を待つ上限。呼び出し元の残り時間に合わせて縮める */
		timeoutMs?: number;
	}): Promise<TsunaguEpisode> => {
		const c = cfg();
		if (!c) throw new Error('つなぐホスティングが未設定です');

		const create = new URLSearchParams();
		create.set('title', params.title);
		create.set('slug', tsunaguEpisodeSlug(params.episodeId));
		// GUID は元の ID のまま(購読アプリが同じ回として扱う)。Castopod の上限は 255 字
		create.set('guid', params.episodeId.slice(0, 255));
		create.set('podcast_id', String(params.podcastId));
		// Castopod は description が無いと 500 になる
		create.set('description', params.description.trim() || params.title);
		create.set('type', 'full');
		create.set('created_by', String(c.userId));
		create.set('updated_by', String(c.userId));
		create.set('audio_url', params.audioURL);
		// 文字起こし(WebVTT)も Castopod 側が取りに行って実ファイルとして保存する(transcript_url)。
		// Castopod のフィードは URL 参照(transcript_remote_url)の文字起こしを出力しないため。
		if (params.transcriptURL) create.set('transcript_url', params.transcriptURL);
		// 音量(ラウドネス)を配信先の推奨(-16 LUFS)に整えてから保存させる(2026-12-15 川上の決定で既定オン。
		// Humming Studio から出した回は -25〜-33 LUFS で、配信先でかなり小さく聞こえていた)。
		// 止める時は環境変数 TSUNAGU_NORMALIZE_LOUDNESS=0。Castopod 側は、推奨の範囲に入っている音声には手を加えず、
		// 整えられなかった時(長い回の時間切れなど)は元の音声のまま公開する
		if (env.TSUNAGU_NORMALIZE_LOUDNESS !== '0') create.set('normalize_loudness', 'yes');
		if (params.chaptersURL) {
			create.set('chapters-choice', 'remote-url');
			create.set('chapters_remote_url', params.chaptersURL);
		}

		let created: TsunaguEpisode;
		try {
			created = await th<TsunaguEpisode>('/episodes', {
				method: 'POST',
				body: create,
				timeoutMs: params.timeoutMs ?? 280_000
			});
		} catch (e) {
			// 前回「作成は済んだが公開の手前で落ちた(時間切れなど)」回は、同じ slug が残っていて 409 になる。
			// そのままだと何度送り直しても 409 で永久に詰まるので、残っている回を探して公開から続ける
			if (!(e instanceof TsunaguHostingError && e.status === 409)) throw e;
			const existing = await findEpisodeBySlug(params.podcastId, params.episodeId);
			if (!existing) throw e;
			created = existing;
		}

		const publish = new URLSearchParams();
		publish.set('created_by', String(c.userId));
		// 10分以上前の公開日時は、その日時で公開する(過去日時の schedule は即時公開扱いになる)
		const backdated =
			params.pubDate && Date.now() - new Date(params.pubDate).getTime() > 10 * 60_000;
		if (backdated) {
			publish.set('publication_method', 'schedule');
			publish.set('scheduled_publication_date', castopodDate(params.pubDate!));
			publish.set('client_timezone', 'UTC');
		} else {
			publish.set('publication_method', 'now');
		}
		try {
			return await th<TsunaguEpisode>(`/episodes/${created.id}/publish`, { method: 'POST', body: publish });
		} catch (e) {
			// 既に公開済み(409)なら、送信済みとして扱う
			if (e instanceof TsunaguHostingError && e.status === 409) return created;
			throw e;
		}
	},

	/**
	 * エピソードを Castopod から消す(非公開化+削除。2026-11-25 に Castopod へ追加)。
	 * 取り違え防止のため、Castopod 側は slug(= Humming Studio のエピソード UUID)の一致を確かめる。
	 * 既に無い(404)場合は成功として扱う。
	 */
	deleteEpisode: async (params: { tsunaguEpisodeId: number; episodeId: string }): Promise<void> => {
		const body = new URLSearchParams();
		body.set('slug', tsunaguEpisodeSlug(params.episodeId));
		try {
			await th<unknown>(`/episodes/${params.tsunaguEpisodeId}/delete`, {
				method: 'POST',
				body,
				timeoutMs: 120_000
			});
		} catch (e) {
			if (e instanceof TsunaguHostingError && e.status === 404) return;
			throw e;
		}
	},

	/**
	 * 既存エピソードの部分更新。Castopod本体には無い機能で、2026-08-24に自前で追加した
	 * `POST /episodes/{id}` エンドポイント(EpisodeController::attemptUpdate)を呼ぶ。
	 * エピソードの公開後編集(PATCH /shows/<slug>/episodes/<id>)から呼ぶ。
	 * ファイルを添付しないので application/x-www-form-urlencoded で送る(multipart で日本語の長い値の
	 * 後ろの項目を読み落とす FrankenPHP の不具合を避ける)。
	 */
	updateEpisode: async (params: {
		tsunaguEpisodeId: number;
		title?: string;
		description?: string;
		/** 説明を空にされた時に代わりに入れる題名(今の題名) */
		fallbackTitle?: string;
		/** チャプター(podcast:chapters の JSON)の URL。空文字で外す */
		chaptersURL?: string;
		/** 文字起こし(.vtt / .srt)の URL。Castopod が取り直して差し替える。結果は応答の has_transcript */
		transcriptURL?: string;
	}): Promise<TsunaguEpisode> => {
		const c = cfg();
		if (!c) throw new Error('つなぐホスティングが未設定です');
		const form = new URLSearchParams();
		form.set('updated_by', String(c.userId));
		if (params.title !== undefined) form.set('title', params.title);
		// Castopod は説明が空だと受け付けないので、空にされた時は題名で代える(作成時と同じ)
		if (params.description !== undefined)
			form.set('description', params.description.trim() || params.title || params.fallbackTitle || '-');
		if (params.chaptersURL !== undefined) form.set('chapters_remote_url', params.chaptersURL);
		if (params.transcriptURL) form.set('transcript_url', params.transcriptURL);
		return th<TsunaguEpisode>(`/episodes/${params.tsunaguEpisodeId}`, { method: 'POST', body: form });
	}
};
