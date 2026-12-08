import { json } from '@sveltejs/kit';
import { requireAuth } from '$lib/server/session';
import { getOrCreateUser, requestAccountDeletion, cancelAccountDeletion } from '$lib/server/store';
import { deletionScheduledAt, DELETION_GRACE_DAYS } from '$lib/server/accountDeletionPlan';
import { notifySlack } from '$lib/server/pro';

export const prerender = false;

function body(user: { deletionRequestedAt?: string }) {
	return {
		requestedAt: user.deletionRequestedAt ?? null,
		scheduledAt: deletionScheduledAt(user),
		graceDays: DELETION_GRACE_DAYS
	};
}

/** アカウント削除の申込み状況 */
export async function GET({ request }) {
	const sub = await requireAuth(request);
	return json(body(await getOrCreateUser(sub)));
}

/**
 * アカウント削除を申し込む。この時点では何も消えない。
 * 30 日後に cron/account-purge が、番組・ファイル・プランの記録・アカウント情報を消す。
 * それまでは今までどおり使え、DELETE で取り消せる。
 */
export async function POST({ request }) {
	const sub = await requireAuth(request);
	const before = await getOrCreateUser(sub);
	const user = await requestAccountDeletion(sub);
	if (!before.deletionRequestedAt) {
		// 運営が、契約の残り(Stripe の月額など)や提携先の後始末に気づけるようにする
		await notifySlack(
			`:wastebasket: アカウント削除の申込みがありました(${sub.slice(0, 8)}… / 番組 ${user.shows.length} 件 / 削除予定 ${deletionScheduledAt(user)})`
		).catch(() => {});
	}
	return json(body(user));
}

/** 申込みを取り消す */
export async function DELETE({ request }) {
	const sub = await requireAuth(request);
	return json(body(await cancelAccountDeletion(sub)));
}
