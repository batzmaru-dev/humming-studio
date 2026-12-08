import { json } from '@sveltejs/kit';
import { requireAuth } from '$lib/server/session';
import { getOrCreateUser, getShow, LIMITS } from '$lib/server/store';
import { publicFeedUrl, tsunaguListenUrl, tsunaguRssUrl } from '$lib/server/tsunagu-hosting';
import { deletionScheduledAt } from '$lib/server/accountDeletionPlan';

export const prerender = false;

export async function GET({ request }) {
	const sub = await requireAuth(request);
	const user = await getOrCreateUser(sub);
	const shows = (await Promise.all(user.shows.map((slug) => getShow(slug)))).filter(
		(s) => s !== null
	);
	return json({
		user: {
			sub: user.sub,
			storageUsed: user.storageUsed,
			storageLimit: LIMITS.storagePerUser,
			// アカウント削除を申し込んでいれば、消える予定の日時(無ければ null)
			deletionScheduledAt: deletionScheduledAt(user)
		},
		shows: shows.map((s) => ({
			slug: s.slug,
			title: s.title,
			episodeCount: s.episodes.filter((e) => e.status === 'published').length,
			radioKeizaiOptIn: s.radioKeizaiOptIn,
			artworkURL: s.artworkURL ?? null,
			feedURL: publicFeedUrl(s),
			role: s.ownerSub === sub ? 'owner' : 'member',
			// つなぐホスティングに紐付いている番組のみ、視聴ページ/RSSリンクを返す
			...(s.tsunaguPodcastHandle
				? {
						tsunaguListenURL: tsunaguListenUrl(s.tsunaguPodcastHandle),
						tsunaguRssURL: tsunaguRssUrl(s.tsunaguPodcastHandle)
					}
				: {})
		}))
	});
}
