import { json } from '@sveltejs/kit';
import { requireAuth } from '$lib/server/session';
import { bgmConfigured, getBgmFileLink } from '$lib/server/bgmCatalog';
import { limitBgmDownload } from '$lib/server/bgmRateLimit';
import {
	BAD_REQUEST,
	UNCONFIGURED,
	bgmErrorJson,
	failureFromError,
	parseFileQuery,
	rateLimited
} from '$lib/server/bgmHttp';

export const prerender = false;

/**
 * BGM カタログの 1 ファイルの期限つき URL(15 分)。サインイン必須。全員無料。
 *
 *   GET /api/v1/bgm/file?track=<id>&cue=intro|bed|sting|outro|mix&fmt=mp3|wav
 *   → 200 { url, expiresIn }        … url は押した直後に取りに行く(保存・使い回しをしない)
 *   → 400 { code: 'bad_request', message }
 *   → 404 { code: 'not_found', message }
 *   → 429 { code: 'rate_limited', message }(Retry-After 付き)
 *   → 503 { code: 'bgm_unavailable', message }
 *
 * 回数は利用者(sub)ごとに数える(上限は bgmRateLimit.ts の BGM_DOWNLOAD_LIMITS)。
 */
export async function GET({ request, url }: { request: Request; url: URL }) {
	const sub = await requireAuth(request);
	const q = parseFileQuery(url);
	if (!q) return bgmErrorJson(BAD_REQUEST);
	if (!bgmConfigured()) return bgmErrorJson(UNCONFIGURED);
	try {
		const limit = await limitBgmDownload({ sub }, q.fmt);
		if (!limit.allowed) return bgmErrorJson(rateLimited(limit));
		const link = await getBgmFileLink(q.track, q.cue, q.fmt);
		return json(link, { headers: { 'cache-control': 'no-store' } });
	} catch (e) {
		const f = failureFromError(e);
		if (!f) throw e;
		return bgmErrorJson(f);
	}
}
