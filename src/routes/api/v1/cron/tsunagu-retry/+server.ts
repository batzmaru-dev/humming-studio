import { json, error } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { getShow, listShowSlugs } from '$lib/server/store';
import { tsunaguHosting } from '$lib/server/tsunagu-hosting';
import { needsTsunaguRetry, retryTsunaguPending } from '$lib/server/tsunaguSync';
import { notifySlack } from '$lib/server/pro';

export const prerender = false;
export const config = { maxDuration: 300 };

// つなぐホスティング(Castopod)へ送れていない物の送り直し(Vercel cron。1 日 1 回)。
// 公開の時に送れなかった回・消せていない回・未反映のメール / カバー / カテゴリ等を、送れるまで試す。
// 送れないままだと、フィードの正本が Castopod の番組では配信先(Apple・Spotify)に出ない・消えない。
// - CRON_SECRET が設定されていなければ動かさない
// - ?dry=1 で、対象の番組を列挙するだけにできる(何も送らない)
// - 全体で BUDGET_MS を超えたら残りは次の回に回す
// - 何度送っても通らない回は、上限の回数で自動の送り直しをやめる(retryTsunaguPending が運営に知らせる)
const BUDGET_MS = 270_000;

export async function GET({ request, url }) {
	const secret = env.CRON_SECRET;
	if (!secret) throw error(503, 'CRON_SECRET is not set');
	const header = request.headers.get('authorization') ?? '';
	if (header.replace(/^Bearer\s+/i, '') !== secret) throw error(401, 'unauthorized');
	if (!tsunaguHosting.configured()) return json({ configured: false, results: [] });

	const dryRun = url.searchParams.get('dry') === '1';
	const started = Date.now();
	const targets: string[] = [];
	for (const slug of await listShowSlugs()) {
		const show = await getShow(slug);
		if (show && needsTsunaguRetry(show)) targets.push(slug);
	}
	if (dryRun) return json({ configured: true, dryRun, targets });

	const results = [];
	for (const slug of targets) {
		const left = BUDGET_MS - (Date.now() - started);
		if (left < 60_000) break;
		try {
			results.push(await retryTsunaguPending(slug, left - 15_000));
		} catch (e) {
			results.push({ slug, synced: 0, remaining: -1, gaveUp: 0, errors: [e instanceof Error ? e.message : String(e)] });
		}
	}
	const failed = results.filter((r) => r.errors.length > 0);
	if (failed.length > 0) {
		await notifySlack(
			`⚠️ つなぐホスティングへの送り直しで、まだ送れていない番組があります: ${failed.map((r) => r.slug).join(', ')}(詳しくはログ)`
		);
		for (const r of failed) console.error(`[tsunagu-retry] show=${r.slug}: ${r.errors.join(' / ').slice(0, 500)}`);
	}
	return json({ configured: true, targets: targets.length, results: results.map((r) => ({ slug: r.slug, synced: r.synced, remaining: r.remaining, failed: r.errors.length > 0 })) });
}
