import { getShow, mutateShow, type Episode, type Show } from '$lib/server/store';
import { coverFormatOf, fetchCover, redactEmails, tsunaguHosting, type TsunaguPodcast } from '$lib/server/tsunagu-hosting';
import { notifySlack } from '$lib/server/pro';

// Humming Studio の番組・エピソードを つなぐホスティング(Castopod)へ送る手順をまとめる。
// 公開時の自動同期(episodes POST)と、運営による既存番組の移行(admin API)の両方がここを使う。

/** Castopod に送る対象か(公開中のものだけ。takedown は送らない) */
function syncable(e: Episode): boolean {
	return e.status === 'published';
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
		artworkURL: show.artworkURL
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

/** エピソード1件を Castopod に作成・公開し、Castopod 側の ID を控える */
export async function syncEpisode(slug: string, podcastId: number, episode: Episode): Promise<void> {
	const synced = await tsunaguHosting.createAndPublishEpisode({
		podcastId,
		episodeId: episode.id,
		title: episode.title,
		description: episode.notes,
		audioURL: episode.audioURL,
		transcriptURL: episode.transcriptURL,
		pubDate: episode.pubDate
	});
	await mutateShow(slug, (s) => {
		const ep = s.episodes.find((e) => e.id === episode.id);
		if (ep) ep.tsunaguEpisodeId = synced.id;
		// 公開中の回がすべて Castopod に入ったら、フィードの正本を切り替える
		// (新しい番組は最初の1話を送った時点でここを通る)
		if (!s.tsunaguFeedMigratedAt && pending(s).length === 0) {
			s.tsunaguFeedMigratedAt = new Date().toISOString();
		}
		return s;
	});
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
	if (!current.radioKeizaiOptIn) {
		throw new Error('この番組は「ラジオ経済で番組を紹介」がオフのため送信しません');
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
