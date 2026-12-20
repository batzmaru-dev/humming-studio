import { getShow, mutateShow, type Episode, type Show } from '$lib/server/store';
import {
	coverFormatOf,
	fetchCover,
	redactEmails,
	tsunaguFeedMigrated,
	tsunaguHosting,
	type TsunaguPodcast
} from '$lib/server/tsunagu-hosting';
import { notifySlack } from '$lib/server/pro';
import { chaptersJson, notesWithChapters } from '$lib/podcastChapters';

// Humming Studio の番組・エピソードを つなぐホスティング(Castopod)へ送る手順をまとめる。
// 公開時の自動同期(episodes POST)と、運営による既存番組の移行(admin API)の両方がここを使う。

/**
 * この番組の回を つなぐホスティング(Castopod)へ送るか。
 * - 「ラジオ経済で番組を紹介」がオンの番組
 * - オフでも、フィードの正本が既に Castopod にある番組(/feed/<slug>.xml が Castopod へ転送されている)。
 *   配信先(Apple・Spotify)は Castopod のフィードだけを見ているので、送らないと新しい回がどこにも出なくなる
 *   (2026-12-15 川上の決定: オフは「ラジオ経済のサイトで紹介しない」の意味にし、配信は続ける)。
 * オフで、まだ自前のフィードで配信している番組は送らない(これまでどおり)。
 */
export function distributesViaTsunagu(show: Show): boolean {
	return show.radioKeizaiOptIn || tsunaguFeedMigrated(show);
}

/** Castopod に送る対象か(公開中のものだけ。takedown は送らない) */
function syncable(e: Episode): boolean {
	return e.status === 'published';
}

/** 自動の送り直しを試す回数の上限(音声が消えている・Castopod が受け付けない等、何度送っても通らない回で毎日知らせ続けないため) */
export const TSUNAGU_SYNC_MAX_ATTEMPTS = 5;

/** 公開の時に送れなかった印のある回(自動の送り直しの対象。上限に達した回は含めない) */
function failedEpisodes(show: Show): Episode[] {
	return show.episodes.filter(
		(e) => syncable(e) && !e.tsunaguEpisodeId && e.tsunaguSyncPending && (e.tsunaguSyncAttempts ?? 0) < TSUNAGU_SYNC_MAX_ATTEMPTS
	);
}

/** 回に「送れなかった」印を付ける */
export async function markSyncPending(slug: string, episodeId: string): Promise<void> {
	await mutateShow(slug, (s) => {
		const ep = s.episodes.find((e) => e.id === episodeId);
		if (!ep || ep.tsunaguEpisodeId || ep.tsunaguSyncPending) return null;
		ep.tsunaguSyncPending = true;
		return s;
	});
}

function pending(show: Show): Episode[] {
	return show.episodes.filter((e) => syncable(e) && !e.tsunaguEpisodeId);
}

/**
 * 番組が Castopod にまだ無ければ作り、ID と handle を控える。
 * 公開中のエピソードが1つも無い番組(=新しい番組)は、その場でフィードの正本を
 * Castopod に切り替える。既存エピソードがある番組は syncPendingEpisodes が送り終えてから切り替える。
 */
export async function ensureTsunaguPodcast(slug: string): Promise<Show | null> {
	const show = await getShow(slug);
	if (!show) return null;
	if (show.tsunaguPodcastId) {
		// 連絡先メールの変更を送れていない番組は、公開のついでに送り直す(失敗しても公開は止めない)
		if (show.tsunaguOwnerEmailPending) {
			try {
				await pushOwnerEmail(show);
			} catch (e) {
				console.error(
					`[tsunagu-hosting] owner email retry failed for show=${slug}: ${redactEmails(e instanceof Error ? e.message : String(e))}`
				);
			}
		}
		if (show.tsunaguMetaPending?.length) {
			try {
				const fresh = (await getShow(slug)) ?? show;
				await pushMeta(fresh, fresh.tsunaguMetaPending ?? []);
			} catch (e) {
				console.error(`[tsunagu-hosting] meta retry failed for show=${slug}: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		// アートワークを送れていない番組も、公開のついでに送り直す(失敗しても公開は止めない)
		if (show.tsunaguCoverPending) {
			try {
				await pushCover((await getShow(slug)) ?? show);
			} catch (e) {
				console.error(`[tsunagu-hosting] cover retry failed for show=${slug}: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		return (await getShow(slug)) ?? show;
	}

	const podcast = await tsunaguHosting.createPodcast({
		slug: show.slug,
		title: show.title,
		description: show.description,
		author: show.author,
		ownerEmail: show.ownerEmail,
		artworkURL: show.artworkURL,
		meta: metaOf(show)
	});

	return mutateShow(slug, (s) => {
		// 同時公開で二重に作られた場合は先に入った方を残す(後発の番組は Castopod に空で残るのでログに出す)
		if (s.tsunaguPodcastId && s.tsunaguPodcastId !== podcast.id) {
			console.error(
				`[tsunagu-hosting] duplicate podcast created for show=${slug}: kept=${s.tsunaguPodcastId} orphan=${podcast.id}`
			);
			return s;
		}
		s.tsunaguPodcastId = podcast.id;
		s.tsunaguPodcastHandle = podcast.handle;
		// アートワークがあるのに既定のカバーで作った(取れない・読めない等)。次の公開・運営の syncCover で送り直す
		if (podcast.usedDefaultCover && s.artworkURL) s.tsunaguCoverPending = true;
		if (s.episodes.filter(syncable).length === 0) s.tsunaguFeedMigratedAt = new Date().toISOString();
		return s;
	});
}

/**
 * 番組の連絡先メールを Castopod へ送る(meta を渡せばタイトル・説明・発信者名も同じ呼び出しで送る)。
 * 成功したら「未反映」の印(tsunaguOwnerEmailPending)を消し、失敗したら印を立てて例外を投げ直す。
 * 印が立っている間は、次の保存・公開・運営の syncOwnerEmail で送り直す。
 * 印を新しく立てたときだけ運営に Slack で知らせる(アドレスそのものは書かない)。
 */
export async function pushOwnerEmail(
	show: Show,
	meta?: { title: string; description: string; author: string }
): Promise<TsunaguPodcast> {
	if (!show.tsunaguPodcastId) throw new Error('not linked to castopod');
	const sentEmail = show.ownerEmail ?? '';
	try {
		const podcast = await tsunaguHosting.updatePodcast({
			podcastId: show.tsunaguPodcastId,
			...(meta ?? {}),
			ownerEmail: sentEmail
		});
		if (show.tsunaguOwnerEmailPending) {
			await mutateShow(show.slug, (s) => {
				// 送っている間に利用者がアドレスを変えていたら、印は残す(そちらの保存が送り直す)
				if (!s.tsunaguOwnerEmailPending || (s.ownerEmail ?? '') !== sentEmail) return null;
				delete s.tsunaguOwnerEmailPending;
				return s;
			});
		}
		return podcast;
	} catch (e) {
		if (!show.tsunaguOwnerEmailPending) {
			await mutateShow(show.slug, (s) => {
				s.tsunaguOwnerEmailPending = true;
				return s;
			});
			await notifySlack(
				`⚠️ 番組の連絡先メールを つなぐホスティング に反映できませんでした(show=${show.slug})。次の保存・公開で自動で送り直します。続く場合は admin API の syncOwnerEmail を slug 指定で実行してください。`
			);
		}
		throw e;
	}
}

/**
 * 番組のアートワークを Castopod のカバーに送る(Castopod が受け付ける形に整えてから。podcastCover.ts)。
 * アートワークが無い番組は何も送らない(Castopod のカバーはそのまま残す)。
 * 成功したら「未反映」の印(tsunaguCoverPending)を消し、失敗したら印を立てて例外を投げ直す。
 * 印を新しく立てたときだけ運営に Slack で知らせる。
 */
export async function pushCover(show: Show): Promise<{ sent: boolean; changed: string | null }> {
	if (!show.tsunaguPodcastId) throw new Error('not linked to castopod');
	const artworkURL = show.artworkURL;
	if (!artworkURL) {
		if (show.tsunaguCoverPending) {
			await mutateShow(show.slug, (s) => {
				if (!s.tsunaguCoverPending || s.artworkURL) return null;
				delete s.tsunaguCoverPending;
				return s;
			});
		}
		return { sent: false, changed: null };
	}
	try {
		// Castopod はカバーを差し替えても前の URL(拡張子)を使い続けるので、今のカバーと同じ形式で送る
		// (拡張子と中身の形式を合わせる。取れなければ形式は任せる)
		let format: 'jpeg' | 'png' | undefined;
		try {
			format = coverFormatOf((await tsunaguHosting.getPodcast(show.tsunaguPodcastId)).cover_url);
		} catch (e) {
			console.error(`[tsunagu-hosting] could not read current cover for show=${show.slug}: ${e instanceof Error ? e.message : String(e)}`);
		}
		const cover = await fetchCover(artworkURL, format);
		if (cover.changed) console.log(`[tsunagu-hosting] cover adjusted for show=${show.slug}: ${cover.changed}`);
		await tsunaguHosting.updatePodcast({ podcastId: show.tsunaguPodcastId, cover });
		if (show.tsunaguCoverPending) {
			await mutateShow(show.slug, (s) => {
				// 送っている間に利用者がアートワークを変えていたら、印は残す(そちらの保存が送り直す)
				if (!s.tsunaguCoverPending || s.artworkURL !== artworkURL) return null;
				delete s.tsunaguCoverPending;
				return s;
			});
		}
		return { sent: true, changed: cover.changed };
	} catch (e) {
		if (!show.tsunaguCoverPending) {
			await mutateShow(show.slug, (s) => {
				s.tsunaguCoverPending = true;
				return s;
			});
			await notifySlack(
				`⚠️ 番組のアートワークを つなぐホスティング に反映できませんでした(show=${show.slug})。次の公開で自動で送り直します。続く場合は admin API の syncCover を slug 指定で実行してください。`
			);
		}
		throw e;
	}
}

export type MetaField = 'category' | 'language' | 'explicit';
export const META_FIELDS: readonly MetaField[] = ['category', 'language', 'explicit'];

function metaOf(show: Show, fields: readonly MetaField[] = META_FIELDS) {
	return {
		...(fields.includes('category') ? { category: show.category } : {}),
		...(fields.includes('language') ? { language: show.language } : {}),
		...(fields.includes('explicit') ? { explicit: show.explicit } : {})
	};
}

/**
 * 番組のカテゴリ・言語・露骨な表現の有無のうち、fields に挙げた項目だけを Castopod へ送る
 * (Castopod の既定は Arts / ja / なし)。挙げていない項目には触れない: 運営が Castopod で作って link した
 * 番組は、こちらの値(RSS インポートの既定値など)が Castopod と違うので、変えていない項目を送ると上書きしてしまう。
 * 成功したら「未反映」の印(tsunaguMetaPending)からその項目を消し、失敗したら印に足して例外を投げ直す。
 */
export async function pushMeta(show: Show, fields: readonly MetaField[]): Promise<void> {
	if (!show.tsunaguPodcastId) throw new Error('not linked to castopod');
	const list = META_FIELDS.filter((f) => fields.includes(f));
	if (list.length === 0) return;
	const sent = metaOf(show, list);
	try {
		await tsunaguHosting.updatePodcast({ podcastId: show.tsunaguPodcastId, meta: sent });
		if (show.tsunaguMetaPending?.length) {
			await mutateShow(show.slug, (s) => {
				// 送っている間に利用者が変えた項目は、印を残す(そちらの保存が送り直す)
				const still = (s.tsunaguMetaPending ?? []).filter((f) => !list.includes(f) || s[f] !== show[f]);
				if (still.length === (s.tsunaguMetaPending ?? []).length) return null;
				if (still.length) s.tsunaguMetaPending = still;
				else delete s.tsunaguMetaPending;
				return s;
			});
		}
	} catch (e) {
		const had = show.tsunaguMetaPending ?? [];
		if (list.some((f) => !had.includes(f))) {
			await mutateShow(show.slug, (s) => {
				s.tsunaguMetaPending = META_FIELDS.filter((f) => (s.tsunaguMetaPending ?? []).includes(f) || list.includes(f));
				return s;
			});
			if (had.length === 0) {
				await notifySlack(
					`⚠️ 番組のカテゴリ・言語などを つなぐホスティング に反映できませんでした(show=${show.slug})。次の保存・公開・定期の送り直しで自動で送ります。`
				);
			}
		}
		throw e;
	}
}

const SITE = 'https://humming-studio.com';

/** チャプターの JSON(podcast:chapters)の公開 URL。チャプターの無い回は undefined */
export function chaptersUrl(slug: string, episode: Episode): string | undefined {
	return chaptersJson(episode.chapters ?? []) ? `${SITE}/feed/${slug}/chapters/${episode.id}.json` : undefined;
}

/** エピソード1件を Castopod に作成・公開し、Castopod 側の ID を控える */
export async function syncEpisode(slug: string, podcastId: number, episode: Episode, timeoutMs?: number): Promise<void> {
	const synced = await tsunaguHosting.createAndPublishEpisode({
		podcastId,
		episodeId: episode.id,
		title: episode.title,
		// チャプターは説明文のタイムスタンプでも届ける(Apple Podcasts と Spotify の両方が読む)
		description: notesWithChapters(episode.notes, episode.chapters ?? []),
		audioURL: episode.audioURL,
		transcriptURL: episode.transcriptURL,
		chaptersURL: chaptersUrl(slug, episode),
		pubDate: episode.pubDate,
		timeoutMs
	});
	let transcriptMissing = false;
	// 送っているあいだ(音声の取得と音量の調整で 2 分ほど)に、こちらで消された・書き換えられた回の後始末
	let deletedMeanwhile = false;
	let edited: { title: string; notes: string; chapters: Episode['chapters'] } | undefined;
	const showAfter = await mutateShow(slug, (s) => {
		const ep = s.episodes.find((e) => e.id === episode.id);
		if (!ep) deletedMeanwhile = true;
		if (ep) {
			if (ep.title !== episode.title || ep.notes !== episode.notes) {
				edited = { title: ep.title, notes: ep.notes, chapters: ep.chapters };
			}
			ep.tsunaguEpisodeId = synced.id;
			delete ep.tsunaguSyncPending;
			delete ep.tsunaguSyncAttempts;
			// 文字起こしを送ったのに付いていない(Castopod が取り込めなかった)回は、印を付けて取り込み直す。
			// has_transcript を返さない古い Castopod では判断しない
			if (ep.transcriptURL && synced.has_transcript === false) ep.tsunaguTranscriptPending = transcriptMissing = true;
			else delete ep.tsunaguTranscriptPending;
		}
		// 公開中の回がすべて Castopod に入ったら、フィードの正本を切り替える
		// (新しい番組は最初の1話を送った時点でここを通る)
		if (!s.tsunaguFeedMigratedAt && pending(s).length === 0) {
			s.tsunaguFeedMigratedAt = new Date().toISOString();
		}
		return s;
	});
	// 番組ごと消された時(番組の削除・退会)は上の処理が呼ばれないので、ここで拾う
	if (!showAfter) deletedMeanwhile = true;
	if (deletedMeanwhile) {
		// 作っているあいだに消された回は、Castopod に残さない(残すと配信先にだけ出続ける。
		// 削除の時点では Castopod にまだ無く、消す対象が見つからなかった)
		await deleteSyncedEpisode(slug, podcastId, { tsunaguEpisodeId: synced.id, episodeId: episode.id });
		return;
	}
	if (edited) {
		// 作っているあいだに書き換えられた題名・ショーノートを届ける(送ったのは書き換える前の内容)
		const now: { title: string; notes: string; chapters: Episode['chapters'] } = edited;
		try {
			await tsunaguHosting.updateEpisode({
				tsunaguEpisodeId: synced.id,
				title: now.title,
				description: notesWithChapters(now.notes, now.chapters ?? []),
				fallbackTitle: now.title
			});
		} catch (e) {
			console.error(`[tsunagu-hosting] episode update after sync failed for show=${slug} episode=${episode.id}:`, e instanceof Error ? e.message : e);
		}
	}
	if (transcriptMissing) {
		await notifySlack(
			`⚠️ 回は つなぐホスティング に送れましたが、文字起こしを取り込めませんでした(show=${slug} episode=${episode.id})。定期の送り直しで取り込み直します。`
		);
	}
}

/**
 * まだ送っていない公開中エピソードを古い順に送る。全部送り終えたらフィードの正本を
 * Castopod に切り替える。1回の呼び出しは budgetMs で打ち切る(関数の実行時間制限のため)。
 * 残りがあれば、もう一度呼べば続きから進む。
 */
export async function syncPendingEpisodes(
	slug: string,
	budgetMs = 200_000
): Promise<{ synced: number; remaining: number; migrated: boolean; errors: string[] }> {
	const started = Date.now();
	const errors: string[] = [];
	let synced = 0;

	// 掲載をオフにしている番組は送らない(運営の操作でも、利用者の選択を越えない)
	const current = await getShow(slug);
	if (!current) throw new Error('show not found');
	if (!distributesViaTsunagu(current)) {
		throw new Error('この番組は「ラジオ経済で番組を紹介」がオフで、自前のフィードで配信しているため送信しません');
	}

	const show = await ensureTsunaguPodcast(slug);
	if (!show?.tsunaguPodcastId) throw new Error('show not found');

	const queue = pending(show).sort((a, b) => a.pubDate.localeCompare(b.pubDate));
	for (const episode of queue) {
		if (Date.now() - started > budgetMs) break;
		try {
			await syncEpisode(slug, show.tsunaguPodcastId, episode);
			synced++;
		} catch (e) {
			errors.push(`${episode.id}: ${e instanceof Error ? e.message : String(e)}`);
			// 順番を保つため、失敗したらそこで止める(次回の呼び出しで同じ回からやり直す)
			break;
		}
	}

	const after = await mutateShow(slug, (s) => {
		if (!s.tsunaguFeedMigratedAt && pending(s).length === 0) {
			s.tsunaguFeedMigratedAt = new Date().toISOString();
		}
		return s;
	});
	return {
		synced,
		remaining: after ? pending(after).length : 0,
		migrated: Boolean(after?.tsunaguFeedMigratedAt),
		errors
	};
}

type PendingDelete = { tsunaguEpisodeId?: number; episodeId: string };

/** Castopod から 1 回を消す。ID を控えていない回(送った結果を受け取れていなかった回)は、エピソード ID(slug)で探す */
async function deleteOnCastopod(podcastId: number | undefined, target: PendingDelete): Promise<void> {
	let id = target.tsunaguEpisodeId;
	if (!id) {
		if (!podcastId) return; // 番組が Castopod に無ければ、回も無い
		id = (await tsunaguHosting.findEpisode(podcastId, target.episodeId))?.id;
		if (!id) return; // Castopod に届いていなかった
	}
	await tsunaguHosting.deleteEpisode({ tsunaguEpisodeId: id, episodeId: target.episodeId });
}

/**
 * こちらで消した回を Castopod からも消す。消せなかった回は番組に控え(tsunaguPendingDeletes)、
 * 定期の送り直しで消せるまで試す。控えを新しく作った時だけ運営に知らせる。
 */
export async function deleteSyncedEpisode(slug: string, podcastId: number | undefined, target: PendingDelete): Promise<boolean> {
	try {
		await deleteOnCastopod(podcastId, target);
		return true;
	} catch (e) {
		console.error(
			`[tsunagu-hosting] episode delete failed for show=${slug} episode=${target.episodeId} tsunaguEpisodeId=${target.tsunaguEpisodeId ?? '(unknown)'}:`,
			e instanceof Error ? e.message : e
		);
		await mutateShow(slug, (s) => {
			const list = s.tsunaguPendingDeletes ?? [];
			if (list.some((d) => d.episodeId === target.episodeId)) return null;
			s.tsunaguPendingDeletes = [...list, target];
			return s;
		});
		await notifySlack(
			`⚠️ 削除した回を つなぐホスティング から消せませんでした(show=${slug})。配信先にはまだ残っています。定期の送り直しで自動で消します。`
		);
		return false;
	}
}

/** 控えてある「まだ消せていない回」を消し直す。消せた数と残りを返す */
export async function retryPendingDeletes(slug: string, deadline = Date.now() + 60_000): Promise<{ deleted: number; remaining: number }> {
	const show = await getShow(slug);
	const list = show?.tsunaguPendingDeletes ?? [];
	let deleted = 0;
	for (const target of list) {
		if (Date.now() > deadline) break;
		try {
			await deleteOnCastopod(show?.tsunaguPodcastId, target);
			deleted++;
			await mutateShow(slug, (s) => {
				const rest = (s.tsunaguPendingDeletes ?? []).filter((d) => d.episodeId !== target.episodeId);
				if (rest.length) s.tsunaguPendingDeletes = rest;
				else delete s.tsunaguPendingDeletes;
				return s;
			});
		} catch (e) {
			console.error(`[tsunagu-hosting] pending delete retry failed for show=${slug} episode=${target.episodeId}:`, e instanceof Error ? e.message : e);
		}
	}
	return { deleted, remaining: list.length - deleted };
}

/** 回の送信に失敗したことを運営に知らせる(同じ番組では 6 時間に 1 回まで) */
export async function reportSyncFailure(slug: string, detail: string): Promise<void> {
	const show = await getShow(slug);
	const last = show?.tsunaguSyncFailedAt ? Date.parse(show.tsunaguSyncFailedAt) : 0;
	if (Date.now() - last < 6 * 3600_000) return;
	await mutateShow(slug, (s) => {
		s.tsunaguSyncFailedAt = new Date().toISOString();
		return s;
	});
	await notifySlack(
		`⚠️ 公開した回を つなぐホスティング に送れませんでした(show=${slug})。配信先(Apple・Spotify)にはまだ出ていません。定期の送り直しで自動で送ります。\n${redactEmails(detail).slice(0, 300)}`
	);
}

/** これより残り時間が少ない時は、新しい回の送信を始めない(Castopod が音声を取り終えるのを待つ時間) */
const MIN_SEND_MS = 45_000;

/**
 * 送れていない物(公開の時に送れなかった回・消せていない回・メール・カバー・カテゴリ等)をまとめて送り直す
 * (公開の後と定期の実行から呼ぶ)。budgetMs の中で終える(関数の実行時間の上限で途中で切られないため)。
 * 掲載をオフにしている番組の回は送らない。印の無い未送信の回も送らない。
 * gaveUp は、上限(TSUNAGU_SYNC_MAX_ATTEMPTS)に達して自動の送り直しをやめた回の数。
 */
export async function retryTsunaguPending(
	slug: string,
	budgetMs = 120_000
): Promise<{ slug: string; synced: number; remaining: number; gaveUp: number; errors: string[] }> {
	const deadline = Date.now() + budgetMs;
	const errors: string[] = [];
	let synced = 0;
	let gaveUp = 0;
	const show = await getShow(slug);
	if (!show) return { slug, synced, remaining: 0, gaveUp, errors };
	if (show.tsunaguPendingDeletes?.length) {
		const r = await retryPendingDeletes(slug, Math.min(deadline, Date.now() + 60_000));
		if (r.remaining) errors.push(`消せていない回 ${r.remaining} 件`);
	}
	if (transcriptPending(show).length > 0) {
		const r = await retryTranscripts(slug, Math.min(deadline, Date.now() + 60_000));
		if (r.remaining) errors.push(`文字起こしを取り込めていない回 ${r.remaining} 件`);
	}
	const queue = distributesViaTsunagu(show) ? failedEpisodes(show).sort((a, b) => a.pubDate.localeCompare(b.pubDate)) : [];
	let remaining = queue.length;
	if (queue.length > 0 || show.tsunaguPodcastId) {
		try {
			// 番組の設定(メール・カバー・カテゴリ等)の送り直しは ensureTsunaguPodcast が印を見て行う
			const linked = await ensureTsunaguPodcast(slug);
			if (queue.length > 0 && !linked?.tsunaguPodcastId) errors.push('番組を つなぐホスティング に作れませんでした');
			for (const queued of queue) {
				const left = deadline - Date.now();
				if (left < MIN_SEND_MS || !linked?.tsunaguPodcastId) break;
				// 待っている間に消された・取り下げられた・送り終えた回は送らない
				const now = await getShow(slug);
				const episode = now?.episodes.find((e) => e.id === queued.id);
				if (!now || !distributesViaTsunagu(now) || !episode || !syncable(episode) || episode.tsunaguEpisodeId) {
					remaining--;
					continue;
				}
				try {
					await syncEpisode(slug, linked.tsunaguPodcastId, episode, Math.min(280_000, left - 15_000));
					synced++;
					remaining--;
				} catch (e) {
					errors.push(`${episode.id}: ${e instanceof Error ? e.message : String(e)}`);
					let attempts = 0;
					await mutateShow(slug, (s) => {
						const ep = s.episodes.find((x) => x.id === episode.id);
						if (!ep || ep.tsunaguEpisodeId) return null;
						ep.tsunaguSyncAttempts = attempts = (ep.tsunaguSyncAttempts ?? 0) + 1;
						return s;
					});
					if (attempts >= TSUNAGU_SYNC_MAX_ATTEMPTS) {
						gaveUp++;
						await notifySlack(
							`🛑 回を つなぐホスティング に ${attempts} 回送り直しましたが通りませんでした(show=${slug} episode=${episode.id})。自動の送り直しをやめます。配信先には出ていません。原因を確かめて、admin API の sync で送り直してください。`
						);
					}
					// 1 つの回が通らなくても、後ろの回は試す
				}
			}
		} catch (e) {
			errors.push(e instanceof Error ? e.message : String(e));
		}
	}
	if (remaining === 0 && show.tsunaguSyncFailedAt) {
		await mutateShow(slug, (s) => {
			if (!s.tsunaguSyncFailedAt) return null;
			delete s.tsunaguSyncFailedAt;
			return s;
		});
	}
	return { slug, synced, remaining, gaveUp, errors };
}

/** 文字起こしを取り込めていない回(取り込み直しの対象。上限に達した回は含めない) */
function transcriptPending(show: Show): Episode[] {
	return show.episodes.filter(
		(e) =>
			syncable(e) && e.tsunaguEpisodeId && e.tsunaguTranscriptPending && e.transcriptURL && (e.tsunaguSyncAttempts ?? 0) < TSUNAGU_SYNC_MAX_ATTEMPTS
	);
}

/** 文字起こしを取り込めていない回に、もう一度取り込ませる。取り込めた数と残りを返す */
export async function retryTranscripts(slug: string, deadline = Date.now() + 60_000): Promise<{ imported: number; remaining: number }> {
	const show = await getShow(slug);
	const queue = show ? transcriptPending(show) : [];
	let imported = 0;
	for (const episode of queue) {
		if (Date.now() > deadline) break;
		let ok = false;
		try {
			const r = await tsunaguHosting.updateEpisode({ tsunaguEpisodeId: episode.tsunaguEpisodeId!, transcriptURL: episode.transcriptURL });
			ok = r.has_transcript === true;
		} catch (e) {
			console.error(`[tsunagu-hosting] transcript retry failed for show=${slug} episode=${episode.id}:`, e instanceof Error ? e.message : e);
		}
		let attempts = 0;
		await mutateShow(slug, (s) => {
			const ep = s.episodes.find((x) => x.id === episode.id);
			if (!ep) return null;
			if (ok) {
				delete ep.tsunaguTranscriptPending;
				delete ep.tsunaguSyncAttempts;
			} else {
				ep.tsunaguSyncAttempts = attempts = (ep.tsunaguSyncAttempts ?? 0) + 1;
			}
			return s;
		});
		if (ok) imported++;
		else if (attempts >= TSUNAGU_SYNC_MAX_ATTEMPTS) {
			await notifySlack(
				`🛑 回の文字起こしを つなぐホスティング に ${attempts} 回取り込み直しましたが通りませんでした(show=${slug} episode=${episode.id})。自動の取り込み直しをやめます。配信先には文字起こしが出ていません。`
			);
		}
	}
	return { imported, remaining: queue.length - imported };
}

/** 送り直しが要る番組か */
export function needsTsunaguRetry(show: Show): boolean {
	return Boolean(
		show.tsunaguPendingDeletes?.length ||
			transcriptPending(show).length > 0 ||
			(show.tsunaguPodcastId && (show.tsunaguOwnerEmailPending || show.tsunaguCoverPending || show.tsunaguMetaPending?.length)) ||
			// 公開の時に送れなかった回がある(印の無い未送信の回は対象にしない)
			(distributesViaTsunagu(show) && failedEpisodes(show).length > 0)
	);
}
