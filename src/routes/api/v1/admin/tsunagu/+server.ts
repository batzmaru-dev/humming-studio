import { json, error } from '@sveltejs/kit';
import { isAdmin } from '$lib/server/pro';
import { notesWithChapters } from '$lib/podcastChapters';
import { getShow, listShowSlugs, mutateShow } from '$lib/server/store';
import {
	publicFeedUrl,
	redactEmails,
	tsunaguHosting,
	userOwnerEmail
} from '$lib/server/tsunagu-hosting';
import {
	META_FIELDS,
	chaptersUrl,
	pushCover,
	pushMeta,
	pushOwnerEmail,
	retryTsunaguPending,
	syncPendingEpisodes,
	type MetaField
} from '$lib/server/tsunaguSync';

export const prerender = false;
// sync は 200 秒で打ち切る作り(syncPendingEpisodes)、syncOwnerEmail の全番組も番組ごとに順に送るため
export const config = { maxDuration: 300 };

/**
 * つなぐホスティング(Castopod)への移行の管理(運営用。Authorization: Bearer <ADMIN_TOKEN>)。
 *
 *   GET  /api/v1/admin/tsunagu
 *        → 全番組の移行状況(Castopod の番組 ID・未送信の話数・フィードの正本)
 *   POST /api/v1/admin/tsunagu
 *        { action: "sync", slug }
 *          → 番組が Castopod に無ければ作り、未送信のエピソードを古い順に送る。
 *            全部送り終えるとフィードの正本が Castopod に切り替わる(/feed/<slug>.xml が 301 になる)。
 *            時間切れで残った分は remaining に出るので、0 になるまで繰り返し呼ぶ。
 *        { action: "link", slug, podcastId, handle }
 *          → Castopod に既にある番組へ紐付ける(自社番組など、手で作ってあった番組用)。
 *            エピソードは送らない。中身を突き合わせてから markSynced / sync を使うこと。
 *        { action: "markSynced", slug, episodeId, tsunaguEpisodeId }
 *          → Castopod に同じ回が既にあるエピソードを「送信済み」として記録する(二重投稿を避ける)。
 *        { action: "unmigrate", slug }
 *          → フィードの正本を Humming Studio に戻す(切り戻し用。Castopod 側の番組は消さない)。
 *        { action: "syncOwnerEmail", slug? }
 *          → 番組の連絡先メールを Castopod に送り直す。利用者が入れたアドレスがある番組だけフィードに出す
 *            (itunes:email。Spotify 等の所有確認用)。メールアドレスそのものは応答にもログにも出さない。
 *            slug 指定: その番組に送る。アドレスの無い番組には予備のアドレス+非表示を送る。
 *            slug 省略: 利用者のアドレスがある番組と、前回送れなかった番組(tsunaguOwnerEmailPending)だけに送る。
 *              アドレスの無い番組は skipped として飛ばす(運営が Castopod で手作りして link した番組の
 *              アドレスを上書きしないため)。時間切れで残ったら remaining(残りの番組数)と next が返るので、
 *              { action: "syncOwnerEmail", from: next } で続きから呼ぶ(remaining が 0 になるまで)。
 *              注意: 全番組の実行は、利用者のアドレスをまとめて公開フィードに出す。実行前に運営の判断を取ること。
 *            ok は Castopod がフィードの設定を応答で確かめられたときだけ true(confirmed === inFeed)。
 *            confirmed が null なら Castopod 側のパッチが当たっていない(旧版は項目を黙って無視する)。
 *            直ったかは、実際の RSS に <itunes:email> があることも確かめる。
 *        { action: "syncMeta", slug, fields: ["category" | "language" | "explicit", ...] }
 *          → 番組のカテゴリ・言語・露骨な表現の有無のうち、fields に挙げた項目を Castopod に送り直す
 *            (Castopod の既定は Arts / ja / なし)。slug と fields は必須: 運営が Castopod で作って link した番組は
 *            こちらの値(RSS インポートの既定値など)が Castopod と違うので、送る前にこちらの値を GET で確かめること。
 *        { action: "syncChapters", slug }
 *          → 送信済みの回のうちチャプターのある回に、チャプター(podcast:chapters)の URL を付ける。説明文は変えない。
 *        { action: "syncNotes", slug }
 *          → 送信済みの回の説明文を、今の形(改行を保つ)で送り直す。slug は必須。
 *        { action: "retry", slug }
 *          → 送れていない物(公開時に失敗した回・消せていない回・メール・カバー・カテゴリ等)を送り直す。
 *            定期の実行(/api/v1/cron/tsunagu-retry)と同じ処理。
 *        { action: "syncCover", slug }
 *          → 番組のアートワークを Castopod のカバーに送り直す(1400px 未満は拡大・正方形でなければ中央を切り抜いて
 *            から送る)。slug は必須(運営が Castopod で手作りして link した番組のカバーを、まとめて上書きしないため)。
 *            アートワークの無い番組は何もしない(sent: false)。changed は整えた内容(そのまま送った時は null)。
 *            直ったかは、実際の RSS の <itunes:image> の画像を開いて確かめる。
 */
export async function GET({ request }: { request: Request }) {
	if (!isAdmin(request)) throw error(401, 'unauthorized');
	const slugs = await listShowSlugs();
	const shows = [];
	for (const slug of slugs) {
		const s = await getShow(slug);
		if (!s) continue;
		const published = s.episodes.filter((e) => e.status === 'published');
		shows.push({
			slug: s.slug,
			title: s.title,
			published: published.length,
			radioKeizaiOptIn: s.radioKeizaiOptIn,
			unsynced: published.filter((e) => !e.tsunaguEpisodeId).length,
			tsunaguPodcastId: s.tsunaguPodcastId ?? null,
			tsunaguPodcastHandle: s.tsunaguPodcastHandle ?? null,
			tsunaguFeedMigratedAt: s.tsunaguFeedMigratedAt ?? null,
			tsunaguCoverPending: s.tsunaguCoverPending === true,
			tsunaguMetaPending: s.tsunaguMetaPending ?? [],
			category: s.category,
			language: s.language,
			explicit: s.explicit,
			failedEpisodes: published.filter((e) => !e.tsunaguEpisodeId && e.tsunaguSyncPending).length,
			pendingDeletes: s.tsunaguPendingDeletes?.length ?? 0,
			feedURL: publicFeedUrl(s)
		});
	}
	return json({ configured: tsunaguHosting.configured(), shows });
}

export async function POST({ request }: { request: Request }) {
	if (!isAdmin(request)) throw error(401, 'unauthorized');
	const body = (await request.json().catch(() => null)) as {
		action?: unknown;
		slug?: unknown;
		podcastId?: unknown;
		handle?: unknown;
		episodeId?: unknown;
		tsunaguEpisodeId?: unknown;
		from?: unknown;
	} | null;

	// slug を省略できる(全番組が対象)ので、slug の必須チェックより前で扱う
	if (body?.action === 'syncOwnerEmail') {
		if (!tsunaguHosting.configured()) throw error(503, 'tsunagu hosting is not configured');
		if (body.slug !== undefined && typeof body.slug !== 'string') throw error(400, 'slug is invalid');
		const target = typeof body.slug === 'string' ? body.slug : undefined;
		if (target !== undefined && !(await getShow(target))) throw error(404, 'show not found');
		if (body.from !== undefined && typeof body.from !== 'string') throw error(400, 'from is invalid');
		return json(await syncOwnerEmails(target, typeof body.from === 'string' ? body.from : undefined));
	}

	if (!body || typeof body.slug !== 'string') throw error(400, 'slug is required');
	const slug = body.slug;
	if (!(await getShow(slug))) throw error(404, 'show not found');

	if (body.action === 'syncMeta' || body.action === 'retry') {
		if (!tsunaguHosting.configured()) throw error(503, 'tsunagu hosting is not configured');
		const show = (await getShow(slug))!;
		try {
			if (body.action === 'retry') return json(await retryTsunaguPending(slug, 200_000));
			if (!show.tsunaguPodcastId) throw error(409, 'show is not on tsunagu hosting');
			const raw = (body as { fields?: unknown }).fields;
			if (!Array.isArray(raw) || raw.length === 0 || !raw.every((f) => (META_FIELDS as readonly unknown[]).includes(f)))
				throw error(400, 'fields is required: any of category, language, explicit');
			const fields = raw as MetaField[];
			await pushMeta(show, fields);
			return json({ slug, sent: Object.fromEntries(fields.map((f) => [f, show[f]])) });
		} catch (e) {
			if ((e as { status?: number })?.status) throw e;
			throw error(502, e instanceof Error ? e.message : 'sync failed');
		}
	}

	if (body.action === 'syncChapters') {
		if (!tsunaguHosting.configured()) throw error(503, 'tsunagu hosting is not configured');
		const show = (await getShow(slug))!;
		const results: { episodeId: string; ok: boolean }[] = [];
		for (const episode of show.episodes) {
			const chapters = chaptersUrl(slug, episode);
			if (!episode.tsunaguEpisodeId || episode.status !== 'published' || !chapters) continue;
			try {
				await tsunaguHosting.updateEpisode({ tsunaguEpisodeId: episode.tsunaguEpisodeId, chaptersURL: chapters });
				results.push({ episodeId: episode.id, ok: true });
			} catch (e) {
				console.error(`[tsunagu-hosting] chapters sync failed for show=${slug} episode=${episode.id}:`, e instanceof Error ? e.message : e);
				results.push({ episodeId: episode.id, ok: false });
			}
		}
		return json({ slug, results });
	}

	if (body.action === 'syncNotes') {
		// 送信済みの回の説明文を、今の形(改行を保つ・チャプターを足す)で送り直す。
		// 改行が 1 行に詰まって配信されていた回を直すのに使う。slug は必須
		if (!tsunaguHosting.configured()) throw error(503, 'tsunagu hosting is not configured');
		const show = (await getShow(slug))!;
		const results: { episodeId: string; ok: boolean }[] = [];
		for (const episode of show.episodes) {
			if (!episode.tsunaguEpisodeId || episode.status !== 'published') continue;
			try {
				await tsunaguHosting.updateEpisode({
					tsunaguEpisodeId: episode.tsunaguEpisodeId,
					description: notesWithChapters(episode.notes, episode.chapters ?? []),
					fallbackTitle: episode.title
				});
				results.push({ episodeId: episode.id, ok: true });
			} catch (e) {
				console.error(`[tsunagu-hosting] notes sync failed for show=${slug} episode=${episode.id}:`, e instanceof Error ? e.message : e);
				results.push({ episodeId: episode.id, ok: false });
			}
		}
		return json({ slug, results });
	}

	if (body.action === 'syncCover') {
		if (!tsunaguHosting.configured()) throw error(503, 'tsunagu hosting is not configured');
		const show = (await getShow(slug))!;
		if (!show.tsunaguPodcastId) throw error(409, 'show is not on tsunagu hosting');
		try {
			return json({ slug, ...(await pushCover(show)) });
		} catch (e) {
			throw error(502, e instanceof Error ? e.message : 'cover sync failed');
		}
	}

	if (body.action === 'sync') {
		if (!tsunaguHosting.configured()) throw error(503, 'tsunagu hosting is not configured');
		try {
			return json(await syncPendingEpisodes(slug));
		} catch (e) {
			throw error(502, e instanceof Error ? e.message : 'sync failed');
		}
	}

	if (body.action === 'link') {
		const podcastId = Number(body.podcastId);
		const handle = typeof body.handle === 'string' ? body.handle : '';
		if (!Number.isInteger(podcastId) || podcastId <= 0) throw error(400, 'podcastId is required');
		if (!/^[a-zA-Z0-9_]{1,32}$/.test(handle)) throw error(400, 'handle is invalid');
		const show = await mutateShow(slug, (s) => {
			s.tsunaguPodcastId = podcastId;
			s.tsunaguPodcastHandle = handle;
			return s;
		});
		return json({ ok: true, tsunaguPodcastId: show?.tsunaguPodcastId, handle });
	}

	if (body.action === 'markSynced') {
		const tsunaguEpisodeId = Number(body.tsunaguEpisodeId);
		if (typeof body.episodeId !== 'string') throw error(400, 'episodeId is required');
		if (!Number.isInteger(tsunaguEpisodeId) || tsunaguEpisodeId <= 0)
			throw error(400, 'tsunaguEpisodeId is required');
		let found = false;
		await mutateShow(slug, (s) => {
			const ep = s.episodes.find((e) => e.id === body.episodeId);
			if (!ep) return null;
			ep.tsunaguEpisodeId = tsunaguEpisodeId;
			found = true;
			return s;
		});
		if (!found) throw error(404, 'episode not found');
		return json({ ok: true });
	}

	if (body.action === 'unmigrate') {
		await mutateShow(slug, (s) => {
			delete s.tsunaguFeedMigratedAt;
			return s;
		});
		return json({ ok: true });
	}

	throw error(400, 'unknown action');
}

interface OwnerEmailSyncResult {
	slug: string;
	/** Castopod がフィードの設定を応答で確かめられたか(confirmed === inFeed)。skipped は true */
	ok: boolean;
	/** フィードに連絡先メールを出すよう送ったか(利用者が自分でアドレスを入れている番組だけ true) */
	inFeed: boolean;
	/** Castopod が応答で返したフラグ(パッチが当たっていない Castopod では null) */
	confirmed: boolean | null;
	/** 送らなかった理由(全番組モードでアドレスの無い番組) */
	skipped?: string;
	error?: string;
}

/** 全番組モードで 1 回の呼び出しに使う時間(関数の実行時間 300 秒に余裕を残す) */
const OWNER_EMAIL_SYNC_BUDGET_MS = 200_000;

/**
 * 連絡先メールを Castopod の番組へ送り直す。Castopod に番組が無い番組は飛ばす。
 * 全番組モードは slug の昇順に進め、from があればその slug から始める(時間切れの続き用)。
 */
async function syncOwnerEmails(
	slug?: string,
	from?: string
): Promise<{ results: OwnerEmailSyncResult[]; remaining: number; next?: string }> {
	const started = Date.now();
	const slugs = slug
		? [slug]
		: (await listShowSlugs()).sort().filter((s) => from === undefined || s >= from);
	const results: OwnerEmailSyncResult[] = [];
	for (let i = 0; i < slugs.length; i++) {
		const s = slugs[i];
		if (!slug && Date.now() - started > OWNER_EMAIL_SYNC_BUDGET_MS) {
			return { results, remaining: slugs.length - i, next: s };
		}
		const show = await getShow(s);
		if (!show?.tsunaguPodcastId) {
			if (slug) {
				results.push({
					slug: s,
					ok: false,
					inFeed: false,
					confirmed: null,
					error: 'not linked to castopod'
				});
			}
			continue;
		}
		const inFeed = userOwnerEmail(show.ownerEmail) !== null;
		if (!slug && !inFeed && !show.tsunaguOwnerEmailPending) {
			results.push({
				slug: s,
				ok: true,
				inFeed: false,
				confirmed: null,
				skipped: 'no owner email (send with slug to reset castopod to the fallback address)'
			});
			continue;
		}
		try {
			const podcast = await pushOwnerEmail(show);
			const confirmed =
				typeof podcast.owner_email_in_feed === 'boolean' ? podcast.owner_email_in_feed : null;
			if (confirmed === inFeed) {
				results.push({ slug: s, ok: true, inFeed, confirmed });
			} else {
				results.push({
					slug: s,
					ok: false,
					inFeed,
					confirmed,
					error:
						confirmed === null
							? 'castopod did not report owner_email_in_feed (castopod-overrides patch not applied?)'
							: `castopod reports owner_email_in_feed=${confirmed}`
				});
			}
		} catch (e) {
			// 失敗の理由に Castopod の応答本文が入る。万一アドレスが含まれていても出さない
			const message = redactEmails(e instanceof Error ? e.message : String(e));
			console.error(`[tsunagu-hosting] owner email sync failed for show=${s}: ${message}`);
			results.push({ slug: s, ok: false, inFeed, confirmed: null, error: message });
		}
	}
	return { results, remaining: 0 };
}
