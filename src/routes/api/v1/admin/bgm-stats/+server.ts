import { json, error } from '@sveltejs/kit';
import { isAdmin } from '$lib/server/pro';
import { BgmPlayStatsUnavailable, getBgmPlayStats, jstDay } from '$lib/server/bgmPlayStats';
import { getBgmCatalog } from '$lib/server/bgmCatalog';

export const prerender = false;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** 形だけでなく、実在する日付か(2026-02-31 などは DB で失敗するので先に断る) */
const isDate = (s: string) => DATE.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 運営: BGM広場の再生の計測(管理画面 /admin/bgm が読む)。
 *   GET /api/v1/admin/bgm-stats?from=YYYY-MM-DD&to=YYYY-MM-DD&by=track|cue
 *   Authorization: Bearer <ADMIN_TOKEN>
 * 日付は日本時間で、両端を含む。省略したら直近 30 日。by=cue なら曲・場面ごと。
 * 完全視聴の割合・離脱位置の割合は、画面で計算する(ここは数だけ返す)
 */
export async function GET({ request, url }) {
	if (!isAdmin(request)) throw error(401, 'admin token required');
	const now = new Date();
	const to = url.searchParams.get('to') || jstDay(now);
	const from = url.searchParams.get('from') || jstDay(new Date(now.getTime() - 29 * DAY_MS));
	const by = url.searchParams.get('by') === 'cue' ? 'cue' : 'track';
	if (!isDate(from) || !isDate(to) || from > to) throw error(400, 'from / to must be YYYY-MM-DD and from <= to');
	let rows;
	try {
		rows = await getBgmPlayStats(from, to, by === 'cue');
	} catch (e) {
		if (e instanceof BgmPlayStatsUnavailable) throw error(503, 'play stats unavailable');
		throw e;
	}
	// 曲名はカタログから(読めない時は ID だけで返す)
	const titles = new Map<string, string>();
	try {
		for (const t of (await getBgmCatalog()).tracks) titles.set(t.id, t.title);
	} catch {
		/* 曲名なしで返す */
	}
	return json(
		{
			from,
			to,
			by,
			rows: rows.map((r) => ({ ...r, title: titles.get(r.track) ?? null, inCatalog: titles.size ? titles.has(r.track) : null }))
		},
		{ headers: { 'cache-control': 'no-store' } }
	);
}
