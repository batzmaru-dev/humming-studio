// アカウント削除で「何を消すか」を決める部分。DB やストレージには触らない(テストできるように分けてある)。
// 実際に消すのは accountDeletion.ts。
import type { Show, User } from './store';

/** 申込みから実際に消すまでの猶予(日) */
export const DELETION_GRACE_DAYS = 30;

/** 削除予定日時(申込みから 30 日後)。申込みが無ければ null */
export function deletionScheduledAt(user: Pick<User, 'deletionRequestedAt'>): string | null {
	if (!user.deletionRequestedAt) return null;
	const requested = new Date(user.deletionRequestedAt).getTime();
	if (!Number.isFinite(requested)) return null;
	return new Date(requested + DELETION_GRACE_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

/** 猶予期間を過ぎていて、消してよいか */
export function isDueForDeletion(user: Pick<User, 'deletionRequestedAt'>, now: Date): boolean {
	const scheduled = deletionScheduledAt(user);
	return scheduled !== null && new Date(scheduled).getTime() <= now.getTime();
}

/**
 * 当社のストレージ(Vercel Blob)上のファイルか。
 * RSS インポートした番組の音源やアートワークは他社のサーバーにあるので、消す対象にしない
 * (そもそも消せないが、誤って del を呼ばないようにする)。
 */
export function isOwnBlobURL(url: string | undefined | null): url is string {
	if (!url) return false;
	try {
		const u = new URL(url);
		return u.protocol === 'https:' && u.hostname.endsWith('.blob.vercel-storage.com');
	} catch {
		return false;
	}
}

/** 番組 1 つを消す時に消すファイルと、提携先(Castopod)から消す回 */
export interface ShowRemovalPlan {
	slug: string;
	title: string;
	episodeCount: number;
	/** 消す当社ストレージ上のファイル(音声・文字起こし・アートワーク) */
	blobURLs: string[];
	/** 提携先に送ってある回(こちらの回 ID と、提携先での回 ID) */
	tsunaguEpisodes: { episodeId: string; tsunaguEpisodeId: number }[];
	/** 提携先に番組そのものが残る(回は消すが、番組は運営が手作業で消す) */
	tsunaguPodcastId: number | null;
	/** この番組から外す必要のあるメンバー(番組一覧から slug を取り除く) */
	memberSubs: string[];
	/** オーナーのストレージ使用量から引く量 */
	storageBytes: number;
}

export function planShowRemoval(show: Show): ShowRemovalPlan {
	const blobURLs = new Set<string>();
	const tsunaguEpisodes: ShowRemovalPlan['tsunaguEpisodes'] = [];
	let storageBytes = 0;
	for (const episode of show.episodes) {
		// external = RSS インポート由来。音源は外部にあり、ストレージにも計上していない
		if (!episode.external) {
			if (isOwnBlobURL(episode.audioURL)) blobURLs.add(episode.audioURL);
			storageBytes += Number.isFinite(episode.bytes) ? Math.max(0, episode.bytes) : 0;
		}
		if (isOwnBlobURL(episode.transcriptURL)) blobURLs.add(episode.transcriptURL);
		if (episode.tsunaguEpisodeId) {
			tsunaguEpisodes.push({ episodeId: episode.id, tsunaguEpisodeId: episode.tsunaguEpisodeId });
		}
	}
	if (isOwnBlobURL(show.artworkURL)) blobURLs.add(show.artworkURL);
	// こちらでは消したが Castopod からまだ消せていない回も、番組を消す時に一緒に消しに行く
	for (const d of show.tsunaguPendingDeletes ?? []) {
		if (d.tsunaguEpisodeId) tsunaguEpisodes.push({ episodeId: d.episodeId, tsunaguEpisodeId: d.tsunaguEpisodeId });
	}
	return {
		slug: show.slug,
		title: show.title,
		episodeCount: show.episodes.length,
		blobURLs: [...blobURLs],
		tsunaguEpisodes,
		tsunaguPodcastId: show.tsunaguPodcastId ?? null,
		memberSubs: [...new Set(show.members ?? [])].filter((m) => m !== show.ownerSub),
		storageBytes
	};
}

/** アカウント 1 つを消す時の全体の計画 */
export interface AccountPurgePlan {
	sub: string;
	requestedAt: string | null;
	/** 自分がオーナーの番組 = 番組ごと消す */
	ownedShows: ShowRemovalPlan[];
	/** メンバーとして参加しているだけの番組 = 番組は残し、メンバーから外す */
	memberOfSlugs: string[];
	/** 利用者の番組一覧にあるのに、番組が見つからなかったもの(記録だけ) */
	missingSlugs: string[];
}

/**
 * @param shows 利用者の番組一覧(user.shows)にある番組。見つからなかったものは null
 */
export function planAccountPurge(user: User, shows: (Show | null)[]): AccountPurgePlan {
	const plan: AccountPurgePlan = {
		sub: user.sub,
		requestedAt: user.deletionRequestedAt ?? null,
		ownedShows: [],
		memberOfSlugs: [],
		missingSlugs: []
	};
	user.shows.forEach((slug, i) => {
		const show = shows[i] ?? null;
		if (!show) plan.missingSlugs.push(slug);
		else if (show.ownerSub === user.sub) plan.ownedShows.push(planShowRemoval(show));
		else plan.memberOfSlugs.push(show.slug);
	});
	return plan;
}

/** 記録やレスポンスに出す用の要約(利用者識別子は先頭だけ) */
export function summarizePurgePlan(plan: AccountPurgePlan) {
	return {
		sub: plan.sub.slice(0, 8) + '…',
		requestedAt: plan.requestedAt,
		ownedShows: plan.ownedShows.map((s) => ({
			slug: s.slug,
			title: s.title,
			episodes: s.episodeCount,
			files: s.blobURLs.length,
			tsunaguEpisodes: s.tsunaguEpisodes.length,
			tsunaguPodcastId: s.tsunaguPodcastId,
			members: s.memberSubs.length
		})),
		memberOfSlugs: plan.memberOfSlugs,
		missingSlugs: plan.missingSlugs
	};
}
