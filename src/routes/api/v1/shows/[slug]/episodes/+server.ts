import { json, error } from '@sveltejs/kit';
import { del } from '@vercel/blob';
import { waitUntil } from '@vercel/functions';
import { env } from '$env/dynamic/private';
import { isOwnBlobURL } from '$lib/server/accountDeletionPlan';
import { requireAuth } from '$lib/server/session';
import { blobReferenced, getShow, mutateShow, mutateUser, canPublish, LIMITS, type Episode } from '$lib/server/store';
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
 * 応答を返すまでに待つ時間。つなぐホスティングへ送る処理(音声の取得と音量の調整で 2 分ほど)は
 * これを過ぎたら応答の後に続ける。アプリの通信は 60 秒で時間切れになるので、待たせると
 * 「公開できませんでした」と出て、押し直すたびに同じ回が増える(2026-12-18 に実際に起きた)
 */
const RESPOND_WITHIN_MS = 15_000;
/** 待つ時間。PUBLISH_RESPOND_WITHIN_MS で変えられる(テストと、困った時の調整用) */
const respondWithinMs = () => Number(env.PUBLISH_RESPOND_WITHIN_MS) || RESPOND_WITHIN_MS;
/**
 * 応答の後も処理を続けられる環境か(Vercel の関数の中)。続けられない環境で先に応答を返すと、
 * 送る処理が途中で切られて配信先に出るのが翌日の送り直しまで遅れるので、その時は終わるまで待つ
 */
function canContinueAfterResponse(): boolean {
	const store = (globalThis as Record<symbol, unknown>)[Symbol.for('@vercel/request-context')] as
		| { get?: () => { waitUntil?: unknown } | undefined }
		| undefined;
	return typeof store?.get?.()?.waitUntil === 'function' || Boolean(env.PUBLISH_RESPOND_WITHIN_MS);
}
/** この時間のうちに同じ内容でもう一度公開されたら、押し直しとみなして前の回を返す */
const DUPLICATE_WINDOW_MS = 30 * 60_000;

/** 押し直しで届いた同じ回(題名・大きさ・長さが同じで、公開したばかり)を探す */
function recentDuplicate(
	episodes: Episode[],
	incoming: Pick<Episode, 'title' | 'bytes' | 'durationSec'>,
	now: number
): Episode | undefined {
	return episodes.find(
		(e) =>
			e.status === 'published' &&
			!e.external &&
			e.title === incoming.title &&
			e.bytes === incoming.bytes &&
			Math.round(e.durationSec) === Math.round(incoming.durationSec) &&
			now - new Date(e.pubDate).getTime() < DUPLICATE_WINDOW_MS
	);
}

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

	// 既にどこかの番組が使っているファイルの URL は受け取らない。受け取ると、この回を消した時
	// (または押し直しの片付けで)他の番組の音声・文字起こし・アートワークが消える。
	// 同じ回の押し直し(同じ URL をもう一度送ってきた)だけは通し、下で前の回を返す
	const resend = recentDuplicate(
		show.episodes.filter((e) => e.audioURL === body.audioURL),
		{ title: body.title, bytes, durationSec: Number(body.durationSec) || 0 },
		Date.now()
	);
	if (!resend) {
		for (const url of [body.audioURL, transcriptURL]) {
			if (url && isOwnBlobURL(url) && (await blobReferenced(url))) {
				throw error(409, 'この音声(または文字起こし)のファイルは、既に別の回で使われています');
			}
		}
	}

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

	// 押し直しの判定と追加は行ロックの中で行う(同時に 2 つ届いても 1 つしか入らない)
	let duplicate: Episode | undefined;
	const updated = await mutateShow(params.slug, (s) => {
		duplicate = recentDuplicate(s.episodes, episode, startedAt);
		if (duplicate) return null;
		s.episodes.push(episode);
		return s;
	});
	if (duplicate) {
		// 前の回をそのまま返す。今回の分の計上と、上げ直された音声・文字起こしは片付ける
		const kept: Episode = duplicate;
		await mutateUser(show.ownerSub, (user) => {
			user.storageUsed = Math.max(0, user.storageUsed - bytes);
			return user;
		});
		for (const url of [body.audioURL, transcriptURL]) {
			if (url && url !== kept.audioURL && url !== kept.transcriptURL && isOwnBlobURL(url) && !(await blobReferenced(url))) {
				await del(url).catch(() => {});
			}
		}
		console.warn(`[publish] duplicate publish ignored for show=${params.slug} episode=${kept.id}`);
		return json({ episode: kept, duplicate: true }, { status: 200 });
	}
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
		const work = (async () => {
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
		})();
		// 少しだけ待ち、終わらなければ応答の後に続ける(関数は maxDuration まで生きる)。
		// 途中で打ち切られても「まだ送れていない」印が残るので、定期の送り直しが送る
		if (canContinueAfterResponse()) {
			waitUntil(work);
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([work, new Promise((resolve) => (timer = setTimeout(resolve, respondWithinMs())))]);
			clearTimeout(timer);
		} else {
			console.warn('[publish] waitUntil が使えないので、送り終えるまで応答を待ちます');
			await work;
		}
	}

	// 応答には、この時点の状態(送り終えていれば つなぐホスティングの ID、まだなら「送れていない」印)を載せる
	const saved = (await getShow(params.slug))?.episodes.find((e) => e.id === episode.id) ?? episode;
	return json({ episode: saved }, { status: 201 });
}
