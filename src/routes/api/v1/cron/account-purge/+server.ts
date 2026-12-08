import { json, error } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { listUsersRequestingDeletion } from '$lib/server/store';
import { isDueForDeletion, deletionScheduledAt } from '$lib/server/accountDeletionPlan';
import { purgeAccount } from '$lib/server/accountDeletion';
import { notifySlack } from '$lib/server/pro';

export const prerender = false;
export const config = { maxDuration: 300 };

// アカウント削除の実行(Vercel cron。1 日 1 回)。
// 削除を申し込んでから 30 日を過ぎたアカウントを、番組・ファイル・プランの記録ごと消す。
// 取り返しがつかない処理なので:
// - CRON_SECRET が設定されていなければ動かさない(未設定で誰でも叩ける状態にしない)
// - ?dry=1 で、消す対象を列挙するだけにできる(何も変えない)
// - 1 回に消すのは最大 MAX_PER_RUN 件。残りは次の回に回す
const MAX_PER_RUN = 20;

export async function GET({ request, url }) {
	const secret = env.CRON_SECRET;
	if (!secret) throw error(503, 'CRON_SECRET is not set');
	const header = request.headers.get('authorization') ?? '';
	if (header.replace(/^Bearer\s+/i, '') !== secret) throw error(401, 'unauthorized');

	const dryRun = url.searchParams.get('dry') === '1';
	const now = new Date();
	const requesting = await listUsersRequestingDeletion();
	const due = requesting.filter((u) => isDueForDeletion(u, now));

	const results = [];
	for (const user of due.slice(0, MAX_PER_RUN)) {
		try {
			results.push(await purgeAccount(user.sub, { dryRun }));
		} catch (e) {
			// 1 件の失敗で残りを止めない。次の回にもう一度試す
			console.error(`[account-purge] failed for ${user.sub.slice(0, 8)}…:`, e instanceof Error ? e.message : e);
			results.push({ found: true, failed: true, sub: user.sub.slice(0, 8) + '…' });
		}
	}

	const warnings = results.flatMap((r) => ('warnings' in r && r.warnings ? r.warnings : []));
	if (!dryRun && results.length > 0) {
		for (const w of warnings) console.error(`[account-purge] ${w}`);
		await notifySlack(
			`:wastebasket: アカウント削除を実行しました(${results.length} 件${warnings.length ? ` / 手作業の後始末が要るもの ${warnings.length} 件。ログを確認` : ''})`
		).catch(() => {});
	}

	return json({
		dryRun,
		now: now.toISOString(),
		pending: requesting
			.filter((u) => !isDueForDeletion(u, now))
			.map((u) => ({ sub: u.sub.slice(0, 8) + '…', scheduledAt: deletionScheduledAt(u) })),
		dueCount: due.length,
		processed: results
	});
}
