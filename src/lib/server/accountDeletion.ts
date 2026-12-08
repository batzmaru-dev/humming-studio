// アカウント削除・番組削除の実行部分(DB・ストレージ・提携先に触る)。
// 「何を消すか」の判断は accountDeletionPlan.ts(テストあり)にある。
import { del } from '@vercel/blob';
import {
	getShow,
	getUser,
	mutateShow,
	mutateUser,
	deleteShowRow,
	removeShowFromUser,
	deleteUserRows,
	listReservationsBySub,
	type Show
} from './store';
import { redactEmails, tsunaguHosting, userOwnerEmail } from './tsunagu-hosting';
import { azuracast, azuracastConfigured } from './azuracast';
import {
	planAccountPurge,
	planShowRemoval,
	summarizePurgePlan,
	isOwnBlobURL,
	type ShowRemovalPlan
} from './accountDeletionPlan';

export interface RemovalResult {
	filesDeleted: number;
	/** 消せなかったもの(提携先の回など)。運営が手作業で後始末するために記録する */
	warnings: string[];
}

/** 当社ストレージ上のファイルを消す。すでに無いものは成功として扱う */
export async function deleteOwnBlobs(urls: string[]): Promise<{ deleted: number; warnings: string[] }> {
	let deleted = 0;
	const warnings: string[] = [];
	for (const url of urls) {
		if (!isOwnBlobURL(url)) continue;
		try {
			await del(url);
			deleted += 1;
		} catch (e) {
			warnings.push(`file not deleted: ${url} (${e instanceof Error ? e.message : String(e)})`);
		}
	}
	return { deleted, warnings };
}

/** 番組 1 つを、ファイル・提携先の回・行ごと消す */
export async function removeShow(show: Show, plan: ShowRemovalPlan = planShowRemoval(show)): Promise<RemovalResult> {
	const warnings: string[] = [];

	// 提携先(Castopod)に送ってある回を消す。番組そのものを消す仕組みはこちらに無いので、記録して運営が消す
	if (plan.tsunaguEpisodes.length > 0 || plan.tsunaguPodcastId !== null) {
		if (tsunaguHosting.configured()) {
			for (const ep of plan.tsunaguEpisodes) {
				try {
					await tsunaguHosting.deleteEpisode(ep);
				} catch (e) {
					warnings.push(
						`castopod episode not deleted: show=${plan.slug} episode=${ep.episodeId} tsunaguEpisodeId=${ep.tsunaguEpisodeId} (${e instanceof Error ? e.message : String(e)})`
					);
				}
			}
			// 番組そのものは残る(運営が手で消す)ので、利用者の連絡先メールをフィードから外しておく
			// (予備のアドレス+非表示に戻す)。消した利用者のアドレスが公開フィードに残り続けないように。
			// 利用者のアドレスが無い番組(運営が手作りして link した番組を含む)には送らない
			if (
				plan.tsunaguPodcastId !== null &&
				(userOwnerEmail(show.ownerEmail) !== null || show.tsunaguOwnerEmailPending)
			) {
				try {
					await tsunaguHosting.updatePodcast({ podcastId: plan.tsunaguPodcastId, ownerEmail: '' });
				} catch (e) {
					warnings.push(
						`castopod owner email NOT removed from feed (remove by hand): show=${plan.slug} tsunaguPodcastId=${plan.tsunaguPodcastId} (${redactEmails(e instanceof Error ? e.message : String(e))})`
					);
				}
			}
		} else if (plan.tsunaguEpisodes.length > 0) {
			warnings.push(`castopod not configured: ${plan.tsunaguEpisodes.length} episodes remain for show=${plan.slug}`);
		}
		if (plan.tsunaguPodcastId !== null) {
			warnings.push(`castopod podcast remains (remove by hand): show=${plan.slug} tsunaguPodcastId=${plan.tsunaguPodcastId}`);
		}
	}

	const files = await deleteOwnBlobs(plan.blobURLs);
	warnings.push(...files.warnings);

	// 行を消してから、オーナーとメンバーの番組一覧・容量を直す
	await deleteShowRow(plan.slug);
	for (const member of plan.memberSubs) await removeShowFromUser(member, plan.slug);
	await mutateUser(show.ownerSub, (user) => {
		user.shows = user.shows.filter((s) => s !== plan.slug);
		user.storageUsed = Math.max(0, user.storageUsed - plan.storageBytes);
		return user;
	});

	return { filesDeleted: files.deleted, warnings };
}

/**
 * アカウント 1 つを消す。dryRun なら、消す対象を列挙するだけで何も変えない。
 * 途中で失敗しても、もう一度呼べば続きから消せる(消したものは次回は対象に出てこない)。
 */
export async function purgeAccount(sub: string, options: { dryRun: boolean }) {
	const user = await getUser(sub);
	if (!user) return { found: false as const };
	const shows = await Promise.all(user.shows.map((slug) => getShow(slug)));
	const plan = planAccountPurge(user, shows);
	const summary = summarizePurgePlan(plan);
	if (options.dryRun) return { found: true as const, dryRun: true as const, plan: summary };

	const warnings: string[] = [];
	let filesDeleted = 0;

	// 1. 自分がオーナーの番組を、番組ごと消す
	for (let i = 0; i < user.shows.length; i++) {
		const show = shows[i];
		if (!show || show.ownerSub !== sub) continue;
		const result = await removeShow(show);
		filesDeleted += result.filesDeleted;
		warnings.push(...result.warnings);
	}

	// 2. 参加しているだけの番組からは、メンバーから外れる(番組は残る)
	for (const slug of plan.memberOfSlugs) {
		await mutateShow(slug, (show) => {
			if (!show.members?.includes(sub)) return null;
			show.members = show.members.filter((m) => m !== sub);
			return show;
		});
	}

	// 3. これからの放送枠に発行した配信用の接続情報を、配信サーバーから消す
	if (azuracastConfigured()) {
		for (const reservation of await listReservationsBySub(sub)) {
			if (reservation.azStreamerId == null) continue;
			if (reservation.status !== 'approved' && reservation.status !== 'live') continue;
			try {
				await azuracast.deleteStreamer(reservation.azStreamerId);
			} catch (e) {
				warnings.push(
					`azuracast streamer not deleted: reservation=${reservation.id} (${e instanceof Error ? e.message : String(e)})`
				);
			}
		}
	}

	// 4. 利用者に結び付いた行(プランの記録・利用量・予約・アカウント情報)を消す
	const rows = await deleteUserRows(sub);

	return { found: true as const, dryRun: false as const, plan: summary, filesDeleted, rows, warnings };
}
