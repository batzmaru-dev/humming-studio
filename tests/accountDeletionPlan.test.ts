// 実行: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	DELETION_GRACE_DAYS,
	deletionScheduledAt,
	isDueForDeletion,
	isOwnBlobURL,
	planAccountPurge,
	planShowRemoval
} from '../src/lib/server/accountDeletionPlan.ts';

const BLOB = 'https://abc123.public.blob.vercel-storage.com';

function episode(id: string, extra: Record<string, unknown> = {}) {
	return {
		id,
		title: id,
		notes: '',
		audioURL: `${BLOB}/audio/${id}.m4a`,
		bytes: 1000,
		durationSec: 60,
		mimeType: 'audio/mp4',
		pubDate: '2026-11-01T00:00:00.000Z',
		chapters: [],
		status: 'published' as const,
		...extra
	};
}

function show(slug: string, ownerSub: string, extra: Record<string, unknown> = {}) {
	return {
		slug,
		ownerSub,
		title: slug,
		description: '',
		author: '',
		category: '',
		language: 'ja',
		explicit: false,
		radioKeizaiOptIn: false,
		createdAt: '2026-10-01T00:00:00.000Z',
		episodes: [],
		...extra
	};
}

test('申込みが無ければ削除予定は無い', () => {
	assert.equal(deletionScheduledAt({}), null);
	assert.equal(isDueForDeletion({}, new Date('2030-01-01')), false);
	assert.equal(deletionScheduledAt({ deletionRequestedAt: 'こわれた日付' }), null);
});

test('削除予定は申込みの 30 日後で、それより前は消さない', () => {
	const user = { deletionRequestedAt: '2026-12-01T00:00:00.000Z' };
	assert.equal(DELETION_GRACE_DAYS, 30);
	assert.equal(deletionScheduledAt(user), '2026-12-31T00:00:00.000Z');
	assert.equal(isDueForDeletion(user, new Date('2026-12-30T23:59:59.000Z')), false);
	assert.equal(isDueForDeletion(user, new Date('2026-12-31T00:00:00.000Z')), true);
});

test('消すのは当社のストレージ上のファイルだけ', () => {
	assert.equal(isOwnBlobURL(`${BLOB}/audio/a.m4a`), true);
	assert.equal(isOwnBlobURL('https://example.com/podcast/a.mp3'), false);
	assert.equal(isOwnBlobURL('http://abc.public.blob.vercel-storage.com/a'), false);
	assert.equal(isOwnBlobURL('https://blob.vercel-storage.com.evil.example/a'), false);
	assert.equal(isOwnBlobURL(undefined), false);
	assert.equal(isOwnBlobURL('こわれた URL'), false);
});

test('番組を消す時は、音声・文字起こし・アートワークと、提携先の回を対象にする', () => {
	const plan = planShowRemoval(
		show('my-show', 'owner', {
			artworkURL: `${BLOB}/artwork/cover.jpg`,
			tsunaguPodcastId: 7,
			members: ['member-a', 'member-b', 'owner', 'member-a'],
			episodes: [
				episode('e1', { transcriptURL: `${BLOB}/transcript/e1.vtt`, tsunaguEpisodeId: 11 }),
				episode('e2', { bytes: 2500 }),
				// RSS インポート由来: 音源は他社のサーバー。消さないし、容量にも数えない
				episode('e3', { external: true, audioURL: 'https://other.example/e3.mp3', bytes: 9999 })
			]
		})
	);
	assert.deepEqual(plan.blobURLs.sort(), [
		`${BLOB}/artwork/cover.jpg`,
		`${BLOB}/audio/e1.m4a`,
		`${BLOB}/audio/e2.m4a`,
		`${BLOB}/transcript/e1.vtt`
	]);
	assert.deepEqual(plan.tsunaguEpisodes, [{ episodeId: 'e1', tsunaguEpisodeId: 11 }]);
	assert.equal(plan.tsunaguPodcastId, 7);
	assert.deepEqual(plan.memberSubs, ['member-a', 'member-b']);
	assert.equal(plan.storageBytes, 3500);
	assert.equal(plan.episodeCount, 3);
});

test('アカウントを消す時、オーナーの番組は消し、参加しているだけの番組は残す', () => {
	const user = {
		sub: 'me',
		createdAt: '2026-01-01T00:00:00.000Z',
		storageUsed: 1000,
		shows: ['mine', 'theirs', 'gone'],
		deletionRequestedAt: '2026-11-01T00:00:00.000Z'
	};
	const plan = planAccountPurge(user, [
		show('mine', 'me', { episodes: [episode('e1')] }),
		show('theirs', 'someone-else', { members: ['me'], episodes: [episode('x1')] }),
		null
	]);
	assert.deepEqual(
		plan.ownedShows.map((s) => s.slug),
		['mine']
	);
	assert.deepEqual(plan.ownedShows[0].blobURLs, [`${BLOB}/audio/e1.m4a`]);
	assert.deepEqual(plan.memberOfSlugs, ['theirs']);
	assert.deepEqual(plan.missingSlugs, ['gone']);
});
