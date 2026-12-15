import { json, error } from '@sveltejs/kit';
import { requireAuth } from '$lib/server/session';
import { getShow, mutateShow, mutateUser, canPublish, LIMITS, type Episode } from '$lib/server/store';
import { tsunaguHosting } from '$lib/server/tsunagu-hosting';
import {
	distributesViaTsunagu,
	ensureTsunaguPodcast,
	needsTsunaguRetry,
	reportSyncFailure,
	retryTsunaguPending,
	syncEpisode
} from '$lib/server/tsunaguSync';

export const prerender = false;
// Castopod が音声を取りに行くのを待つ(作成 280 秒 + 公開)。既定の時間では途中で切れて、
// 「作成は済んだが公開されていない回」が残ることがある
export const config = { maxDuration: 300 };

class StorageLimitError extends Error {}

/**
 * エピソードを公開する。音声は先に POST /api/v1/upload(クライアントアップロード)で
 * Blob に上げ、その URL をここに渡す。
 */
export async function POST({ request, params }) {
	const sub = await requireAuth(request);
	const show = await getShow(params.slug);
	if (!show) throw error(404, 'show not found');
	if (!canPublish(show, sub)) throw error(403, 'not a member of this show');

	const body = await request.json().catch(() => null);
	if (!body?.title || typeof body.title !== 'string') throw error(400, 'title is required');
	if (typeof body.audioURL !== 'string' || !body.audioURL.startsWith('https://'))
		throw error(400, 'audioURL is required');
	const bytes = Number(body.bytes) || 0;
	if (bytes <= 0 || bytes > LIMITS.bytesPerEpisode)
		throw error(400, `bytes must be 1..${LIMITS.bytesPerEpisode}`);

	// 文字起こし(任意)。公開URLのみ受け付ける(https のみ)。
	const transcriptURL =
		typeof body.transcriptURL === 'string' && body.transcriptURL.startsWith('https://')
			? body.transcriptURL
			: undefined;
	const transcriptType =
		transcriptURL && typeof body.transcriptType === 'string' ? body.transcriptType : undefined;

	// ストレージはメンバーが公開しても番組オーナーに計上する(上限管理を一元化)。
	// 上限チェックと計上は行ロック内で原子的に行う(同時公開でも超過しない)
	try {
		await mutateUser(show.ownerSub, (user) => {
			if (user.storageUsed + bytes > LIMITS.storagePerUser) throw new StorageLimitError();
			user.storageUsed += bytes;
			return user;
		});
	} catch (e) {
		if (e instanceof StorageLimitError) throw error(413, 'storage limit exceeded (10GB)');
		throw e;
	}

	const episode: Episode = {
		id: crypto.randomUUID(),
		title: body.title,
		notes: typeof body.notes === 'string' ? body.notes : '',
		audioURL: body.audioURL,
		bytes,
		durationSec: Number(body.durationSec) || 0,
		mimeType: typeof body.mimeType === 'string' ? body.mimeType : 'audio/mp4',
		pubDate: new Date().toISOString(),
		chapters: Array.isArray(body.chapters)
			? body.chapters
					.filter((c: unknown): c is { start: number; title: string } => {
						const o = c as Record<string, unknown>;
						return typeof o?.start === 'number' && typeof o?.title === 'string';
					})
					.map((c) => ({ start: c.start, title: c.title }))
			: [],
		...(transcriptURL ? { transcriptURL } : {}),
		...(transcriptType ? { transcriptType } : {}),
		status: 'published'
	};
	// つなぐホスティングへ送る番組の回は、送る前に「まだ送れていない」印を付けておき、送れたら消す。
	// 送っている途中で関数が打ち切られても印が残り、定期の送り直しが拾う(黙って配信先に出ないままにしない)
	const sendToTsunagu = distributesViaTsunagu(show) && tsunaguHosting.configured();
	if (sendToTsunagu) episode.tsunaguSyncPending = true;
	const startedAt = Date.now();

	const updated = await mutateShow(params.slug, (s) => {
		s.episodes.push(episode);
		return s;
	});
	if (!updated) {
		// 直前に番組が消えた場合は計上を戻す
		await mutateUser(show.ownerSub, (user) => {
			user.storageUsed = Math.max(0, user.storageUsed - bytes);
			return user;
		});
		throw error(404, 'show not found');
	}

	// 「ラジオ経済で番組を紹介」(radioKeizaiOptIn)がオンの番組は、公開先を つなぐホスティング
	// (Castopod / podcast.radio-keizai.com)にする。番組がまだ無ければここで作り、エピソードを送る。
	// オフの番組は、フィードの正本が既に Castopod にある時だけ送る(送らないと配信先に新しい回が出ない。
	// distributesViaTsunagu)。オフで自前のフィードの番組は送らず、従来どおりこちらで配信する。
	// Humming Studio 側の保存は上の mutateShow で済んでいるので、
	// ここが失敗してもレスポンスは失敗にしない(未送信のエピソードは運営が
	// admin API の sync で送り直せる)。
	if (sendToTsunagu) {
		try {
			const linked = await ensureTsunaguPodcast(params.slug);
			if (!linked?.tsunaguPodcastId) throw new Error('番組を つなぐホスティング に作れませんでした');
			// Castopod は音声を取りに行き、音量を整えてから保存する(34 分の回で 2 分ほど)ので長めに待つ
			await syncEpisode(params.slug, linked.tsunaguPodcastId, episode, 250_000);
			// 前に送れなかった回などが残っていれば、時間に余裕がある時だけここで送り直す(無ければ定期の送り直しが送る)
			if (Date.now() - startedAt < 60_000 && needsTsunaguRetry((await getShow(params.slug)) ?? show)) {
				await retryTsunaguPending(params.slug, 150_000);
			}
		} catch (e) {
			const detail = e instanceof Error ? e.message : String(e);
			console.error(`[tsunagu-hosting] episode sync failed for show=${params.slug} episode=${episode.id}:`, detail);
			// 黙って消さない: 印は付いたままなので定期の送り直しが送る。運営にも知らせる
			// (フィードの正本が Castopod の番組では、送れるまで配信先に出ない)
			await reportSyncFailure(params.slug, `episode=${episode.id}: ${detail}`).catch(() => {});
		}
	}

	// 応答には、送った後の状態(つなぐホスティングの ID・印)を載せる
	const saved = (await getShow(params.slug))?.episodes.find((e) => e.id === episode.id) ?? episode;
	return json({ episode: saved }, { status: 201 });
}
