import { json, error } from '@sveltejs/kit';
import { requireAuth } from '$lib/server/session';
import { getShow, mutateShow, canPublish } from '$lib/server/store';
import {
	publicFeedUrl,
	redactEmails,
	tsunaguHosting,
	tsunaguListenUrl,
	tsunaguRssUrl,
	userOwnerEmail
} from '$lib/server/tsunagu-hosting';
import { META_FIELDS, pushCover, pushMeta, pushOwnerEmail } from '$lib/server/tsunaguSync';

import { removeShow } from '$lib/server/accountDeletion';

export const prerender = false;

/**
 * 連絡先メールを番組のフィード(itunes:email)に出す形か。メールの形でない値は保存はできるが
 * フィードには出さないので、アプリが「公開中/未公開」を表示できるように返す
 * (Castopod へ実際に反映できたかまでは表さない。未反映なら tsunaguOwnerEmailPending が立つ)。
 */
function ownerEmailInFeed(show: { ownerEmail?: string }): boolean {
	return userOwnerEmail(show.ownerEmail) !== null;
}

/** 番組詳細(オーナー+メンバー)。メンバー一覧・連絡先メールはオーナーにのみ返す */
export async function GET({ request, params }) {
	const sub = await requireAuth(request);
	const show = await getShow(params.slug);
	if (!show) throw error(404, 'show not found');
	if (!canPublish(show, sub)) throw error(403, 'not a member of this show');
	const isOwner = show.ownerSub === sub;
	return json({
		show: {
			...show,
			// 連絡先メールは所有者にだけ返す(招待されたメンバーには見せない)
			ownerEmail: isOwner ? show.ownerEmail : undefined,
			ownerEmailInFeed: ownerEmailInFeed(show),
			members: isOwner ? (show.members ?? []) : undefined,
			role: isOwner ? 'owner' : 'member',
			feedURL: publicFeedUrl(show),
			// つなぐホスティングに紐付いている番組のみ、視聴ページ/RSSリンクを返す
			...(show.tsunaguPodcastHandle
				? {
						tsunaguListenURL: tsunaguListenUrl(show.tsunaguPodcastHandle),
						tsunaguRssURL: tsunaguRssUrl(show.tsunaguPodcastHandle)
					}
				: {})
		}
	});
}

/** 番組メタデータの更新(slug は変更不可、オーナーのみ) */
export async function PATCH({ request, params }) {
	const sub = await requireAuth(request);
	const existing = await getShow(params.slug);
	if (!existing) throw error(404, 'show not found');
	if (existing.ownerSub !== sub) throw error(403, 'only the owner can edit the show');
	const body = await request.json().catch(() => null);
	if (!body) throw error(400, 'invalid body');
	// 連絡先メールは前後の空白を除いて保存する。メールの形でない値も保存は通す
	// (アプリは番組情報の保存に失敗しても理由を画面に出さないため、400 で断ると黙って全項目が
	//  保存されないように見える)。その場合 Castopod には「アドレス無し」として送り、フィードには出さない。
	if (typeof body.ownerEmail === 'string') body.ownerEmail = body.ownerEmail.trim();

	const show = await mutateShow(params.slug, (s) => {
		for (const key of [
			'title',
			'description',
			'author',
			'category',
			'language',
			'artworkURL',
			'ownerEmail'
		] as const) {
			if (typeof body[key] === 'string') s[key] = body[key];
		}
		if (typeof body.explicit === 'boolean') s.explicit = body.explicit;
		if (typeof body.radioKeizaiOptIn === 'boolean') s.radioKeizaiOptIn = body.radioKeizaiOptIn;
		// つなぐホスティングとの紐付け(tsunaguPodcastId / Handle)はここでは受け付けない。
		// 番組は公開時に自動作成し、既存番組の紐付けは運営が admin API で行う
		// (オーナーが任意の ID を入れられると、他人の番組にエピソードを送れてしまう)。
		return s;
	});

	// Castopod 側の番組情報も合わせる(ベストエフォート。失敗しても編集自体は成功)
	let latest = show;
	if (show?.tsunaguPodcastId && tsunaguHosting.configured()) {
		const metaChanged = (['title', 'description', 'author'] as const).some(
			(key) => typeof body[key] === 'string' && body[key] !== existing[key]
		);
		// 連絡先メールは、利用者が実際に変えたとき(または前回送れなかったとき)だけ送る。
		// タイトルだけの変更で送ると、運営が Castopod で手作りして link した番組(Humming Studio 側は
		// アドレス未設定)のアドレスを、予備のアドレス+非表示で上書きしてしまうため。
		const emailChanged =
			typeof body.ownerEmail === 'string' && body.ownerEmail !== (existing.ownerEmail ?? '');
		const sendEmail = emailChanged || show.tsunaguOwnerEmailPending === true;
		// アートワークは、利用者が実際に変えたとき(または前回送れなかったとき)だけ送る。
		// 変えていない保存で送ると、運営が Castopod で手作りして link した番組のカバーを上書きしてしまうため
		const artworkChanged =
			typeof body.artworkURL === 'string' && body.artworkURL !== '' && body.artworkURL !== (existing.artworkURL ?? '');
		const sendCover = artworkChanged || show.tsunaguCoverPending === true;
		const meta = { title: show.title, description: show.description, author: show.author };
		try {
			if (sendEmail) {
				// 失敗したら pushOwnerEmail が「未反映」の印を立て、次の保存・公開で送り直す
				try {
					await pushOwnerEmail(show, metaChanged ? meta : undefined);
				} finally {
					latest = (await getShow(params.slug)) ?? show; // 「未反映」の印の変化を応答に反映する
				}
			} else if (metaChanged) {
				await tsunaguHosting.updatePodcast({ podcastId: show.tsunaguPodcastId, ...meta });
			}
		} catch (e) {
			console.error(
				`[tsunagu-hosting] podcast update failed for show=${params.slug}: ${redactEmails(e instanceof Error ? e.message : String(e))}`
			);
		}
		// カテゴリ・言語・露骨な表現の有無も、利用者が実際に変えたとき(または前回送れなかったとき)だけ送る
		// (運営が Castopod で手作りして link した番組の設定を、変えていない保存で上書きしないため)
		// 送るのは変えた項目だけ(と、前回送れなかった項目)
		const metaFields = META_FIELDS.filter(
			(f) =>
				(f === 'explicit' ? typeof body.explicit === 'boolean' : typeof body[f] === 'string') && body[f] !== existing[f]
		);
		const sendFields = META_FIELDS.filter((f) => metaFields.includes(f) || show.tsunaguMetaPending?.includes(f));
		if (sendFields.length > 0) {
			try {
				await pushMeta((await getShow(params.slug)) ?? show, sendFields);
			} catch (e) {
				console.error(`[tsunagu-hosting] meta update failed for show=${params.slug}: ${e instanceof Error ? e.message : String(e)}`);
			} finally {
				latest = (await getShow(params.slug)) ?? latest;
			}
		}
		if (sendCover) {
			// 失敗したら pushCover が「未反映」の印を立て、次の公開で送り直す
			try {
				await pushCover((await getShow(params.slug)) ?? show);
			} catch (e) {
				console.error(
					`[tsunagu-hosting] cover update failed for show=${params.slug}: ${e instanceof Error ? e.message : String(e)}`
				);
			} finally {
				latest = (await getShow(params.slug)) ?? latest;
			}
		}
	}
	return json({ show: latest && { ...latest, ownerEmailInFeed: ownerEmailInFeed(latest) } });
}

/**
 * 番組を削除する(オーナーのみ)。エピソードの音声・文字起こし・アートワークと、提携先に送った回も消す。
 * 取り消せない。提携先(Castopod)の番組そのものは残るので、運営が手作業で消す(ログに出す)。
 */
export async function DELETE({ request, params }) {
	const sub = await requireAuth(request);
	const show = await getShow(params.slug);
	if (!show) throw error(404, 'show not found');
	if (show.ownerSub !== sub) throw error(403, 'only the owner can delete this show');
	const result = await removeShow(show);
	for (const w of result.warnings) console.error(`[show-delete] ${w}`);
	return json({ ok: true, filesDeleted: result.filesDeleted });
}
