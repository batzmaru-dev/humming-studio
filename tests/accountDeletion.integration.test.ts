// アカウント削除の通し確認: 申込み → 取消し → 対象の列挙(dry run)→ 実削除。
// 実際の保存処理(store.ts・accountDeletion.ts)を、使い捨てのデータベースに対して動かす。
// 本番のデータベース・ストレージ・提携先にはつながない(vitest.config.ts の差し替えを参照)。
import { beforeEach, describe, expect, test } from 'vitest';
import {
	SCHEMA_SQL,
	saveShow,
	saveUser,
	getUser,
	getShow,
	createInvite,
	requestAccountDeletion,
	cancelAccountDeletion,
	listUsersRequestingDeletion,
	addTranscriptionUsage,
	type Show,
	type User
} from '$lib/server/store';
import { UNLOCK_SCHEMA_SQL } from '$lib/server/unlockCodes';
import { ENTITLEMENT_SCHEMA_SQL } from '$lib/server/entitlements';
import { purgeAccount, removeShow } from '$lib/server/accountDeletion';
import { isDueForDeletion } from '$lib/server/accountDeletionPlan';
import { resetTestDb, testDb } from './shims/neon';
import { deleted, failFor, resetBlob } from './shims/blob';

const BLOB = 'https://abc123.public.blob.vercel-storage.com';
const DAY = 24 * 60 * 60 * 1000;

function episode(id: string, extra: Partial<Show['episodes'][number]> = {}): Show['episodes'][number] {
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
		status: 'published',
		...extra
	};
}

function show(slug: string, ownerSub: string, extra: Partial<Show> = {}): Show {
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

function user(sub: string, extra: Partial<User> = {}): User {
	return { sub, createdAt: '2026-01-01T00:00:00.000Z', storageUsed: 0, shows: [], ...extra };
}

async function count(sql: string, params: unknown[] = []): Promise<number> {
	const result = await testDb().query<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql}) t`, params as never[]);
	return result.rows[0].n;
}

/**
 * alice: 自分の番組 alice-show(エピソード 2 件・アートワーク・メンバー bob・招待コード)と、
 *        carol の番組 carol-show のメンバー。プランの記録・利用量・予約・解放コードあり
 * bob:   alice-show のメンバー。自分の番組は無い
 * carol: carol-show のオーナー
 */
async function seed() {
	await testDb().exec(SCHEMA_SQL);
	await testDb().exec(UNLOCK_SCHEMA_SQL);
	await testDb().exec(ENTITLEMENT_SCHEMA_SQL);

	await saveUser(user('alice', { storageUsed: 3500, shows: ['alice-show', 'carol-show'], voiceProfiles: [] }));
	await saveUser(user('bob', { shows: ['alice-show'] }));
	await saveUser(user('carol', { storageUsed: 500, shows: ['carol-show'] }));
	await saveShow(
		show('alice-show', 'alice', {
			artworkURL: `${BLOB}/artwork/alice.jpg`,
			members: ['bob'],
			episodes: [
				episode('a1', { transcriptURL: `${BLOB}/transcript/a1.vtt` }),
				episode('a2', { bytes: 2500 }),
				episode('a3', { external: true, audioURL: 'https://other.example/a3.mp3', bytes: 9999 })
			]
		})
	);
	await saveShow(show('carol-show', 'carol', { members: ['alice'], episodes: [episode('c1', { bytes: 500 })] }));
	await createInvite('alice-show');
	await createInvite('carol-show');

	await addTranscriptionUsage('alice', 120);
	await addTranscriptionUsage('carol', 60);
	const db = testDb();
	// BGM/SE の AI 生成(2026-12 終了)の利用量。書く処理は無くなったが、本番の表に残った行も
	// アカウント削除で消えることを確かめる
	await db.query(`INSERT INTO audio_gen_usage (sub, month, count) VALUES ('alice', '2026-11', 1)`);
	await db.query(
		`INSERT INTO entitlements (source, ref, sub, plan) VALUES ('appstore', 'tx-alice', 'alice', 'pro'), ('stripe', 'sub-carol', 'carol', 'pro')`
	);
	await db.query(
		`INSERT INTO unlock_codes (code_hash, code_hint, plan, device_id, sub) VALUES ('hash-a', 'AAAA', 'unlock', 'device-a', 'alice'), ('hash-c', 'CCCC', 'pro', 'device-c', 'carol')`
	);
	await db.query(
		`INSERT INTO live_reservations (id, sub, slot_start, status) VALUES ('r-alice', 'alice', now() + interval '3 days', 'approved'), ('r-carol', 'carol', now() + interval '4 days', 'approved')`
	);
}

beforeEach(async () => {
	await resetTestDb();
	resetBlob();
	await seed();
});

describe('申込みと取消し', () => {
	test('申し込んでも何も消えず、申込みの日時だけが付く', async () => {
		const requested = await requestAccountDeletion('alice', new Date('2026-12-01T00:00:00.000Z'));
		expect(requested.deletionRequestedAt).toBe('2026-12-01T00:00:00.000Z');
		expect((await getShow('alice-show'))?.episodes.length).toBe(3);
		expect((await listUsersRequestingDeletion()).map((u) => u.sub)).toEqual(['alice']);
		expect(deleted).toEqual([]);
	});

	test('二度申し込んでも、最初の日時のまま(猶予が延びない)', async () => {
		await requestAccountDeletion('alice', new Date('2026-12-01T00:00:00.000Z'));
		const again = await requestAccountDeletion('alice', new Date('2026-12-20T00:00:00.000Z'));
		expect(again.deletionRequestedAt).toBe('2026-12-01T00:00:00.000Z');
	});

	test('取り消すと、申込みが無かった状態に戻る', async () => {
		await requestAccountDeletion('alice');
		const cancelled = await cancelAccountDeletion('alice');
		expect(cancelled.deletionRequestedAt).toBeUndefined();
		expect(await listUsersRequestingDeletion()).toEqual([]);
		// 申込みが無い時に取り消しても壊れない
		expect((await cancelAccountDeletion('bob')).deletionRequestedAt).toBeUndefined();
	});

	test('30 日たつまでは、消す対象にならない', async () => {
		await requestAccountDeletion('alice', new Date('2026-12-01T00:00:00.000Z'));
		const [alice] = await listUsersRequestingDeletion();
		expect(isDueForDeletion(alice, new Date('2026-12-30T00:00:00.000Z'))).toBe(false);
		expect(isDueForDeletion(alice, new Date('2026-12-31T00:00:01.000Z'))).toBe(true);
	});
});

describe('実削除', () => {
	test('対象の列挙(dry run)は何も変えない', async () => {
		await requestAccountDeletion('alice', new Date(Date.now() - 31 * DAY));
		const result = await purgeAccount('alice', { dryRun: true });
		expect(result.found && result.dryRun).toBe(true);
		if (!result.found) return;
		expect(result.plan.ownedShows.map((s) => s.slug)).toEqual(['alice-show']);
		expect(result.plan.ownedShows[0].files).toBe(4);
		expect(result.plan.memberOfSlugs).toEqual(['carol-show']);
		expect(deleted).toEqual([]);
		expect(await getUser('alice')).not.toBeNull();
		expect(await getShow('alice-show')).not.toBeNull();
		expect(await count(`SELECT 1 FROM entitlements WHERE sub = 'alice'`)).toBe(1);
	});

	test('自分の番組・ファイル・記録・アカウントが消え、他人のものは残る', async () => {
		await requestAccountDeletion('alice', new Date(Date.now() - 31 * DAY));
		const result = await purgeAccount('alice', { dryRun: false });
		expect(result.found && !result.dryRun).toBe(true);

		// alice のもの: 番組・招待コード・ファイル・記録・アカウント
		expect(await getUser('alice')).toBeNull();
		expect(await getShow('alice-show')).toBeNull();
		expect(await count(`SELECT 1 FROM invites WHERE slug = 'alice-show'`)).toBe(0);
		expect([...deleted].sort()).toEqual([
			`${BLOB}/artwork/alice.jpg`,
			`${BLOB}/audio/a1.m4a`,
			`${BLOB}/audio/a2.m4a`,
			`${BLOB}/transcript/a1.vtt`
		]);
		expect(await count(`SELECT 1 FROM entitlements WHERE sub = 'alice'`)).toBe(0);
		expect(await count(`SELECT 1 FROM ai_usage WHERE sub = 'alice'`)).toBe(0);
		expect(await count(`SELECT 1 FROM audio_gen_usage WHERE sub = 'alice'`)).toBe(0);
		expect(await count(`SELECT 1 FROM live_reservations WHERE sub = 'alice'`)).toBe(0);
		// 解放コードは消さず、アカウントとの結び付きだけ外す(端末の記録は残る)
		expect(await count(`SELECT 1 FROM unlock_codes WHERE code_hash = 'hash-a' AND sub IS NULL AND device_id = 'device-a'`)).toBe(1);

		// bob(alice-show のメンバーだった): アカウントは残り、番組一覧から消える
		expect((await getUser('bob'))?.shows).toEqual([]);

		// carol(alice がメンバーだった番組のオーナー): 番組もファイルも記録も残り、メンバーから alice が外れる
		const carolShow = await getShow('carol-show');
		expect(carolShow?.episodes.length).toBe(1);
		expect(carolShow?.members).toEqual([]);
		expect(deleted).not.toContain(`${BLOB}/audio/c1.m4a`);
		expect((await getUser('carol'))?.storageUsed).toBe(500);
		expect(await count(`SELECT 1 FROM invites WHERE slug = 'carol-show'`)).toBe(1);
		expect(await count(`SELECT 1 FROM entitlements WHERE sub = 'carol'`)).toBe(1);
		expect(await count(`SELECT 1 FROM ai_usage WHERE sub = 'carol'`)).toBe(1);
		expect(await count(`SELECT 1 FROM live_reservations WHERE sub = 'carol'`)).toBe(1);
		expect(await count(`SELECT 1 FROM unlock_codes WHERE sub = 'carol'`)).toBe(1);
	});

	test('もう一度流しても壊れない(消し終えたアカウントは見つからないだけ)', async () => {
		await requestAccountDeletion('alice', new Date(Date.now() - 31 * DAY));
		await purgeAccount('alice', { dryRun: false });
		const again = await purgeAccount('alice', { dryRun: false });
		expect(again.found).toBe(false);
		expect(await listUsersRequestingDeletion()).toEqual([]);
	});

	test('ファイルを 1 つ消せなくても残りは消え、消せなかったものが記録に出る', async () => {
		failFor.add(`${BLOB}/audio/a2.m4a`);
		await requestAccountDeletion('alice', new Date(Date.now() - 31 * DAY));
		const result = await purgeAccount('alice', { dryRun: false });
		if (!result.found || result.dryRun) throw new Error('unexpected');
		expect(result.filesDeleted).toBe(3);
		expect(result.warnings.some((w) => w.includes('audio/a2.m4a'))).toBe(true);
		expect(await getUser('alice')).toBeNull();
	});

	test('提携先に送った番組があれば、手作業の後始末が要ることが記録に出る', async () => {
		await saveShow(
			show('alice-show', 'alice', {
				tsunaguPodcastId: 7,
				episodes: [episode('a1', { tsunaguEpisodeId: 11 })]
			})
		);
		await requestAccountDeletion('alice', new Date(Date.now() - 31 * DAY));
		const result = await purgeAccount('alice', { dryRun: false });
		if (!result.found || result.dryRun) throw new Error('unexpected');
		expect(result.warnings.some((w) => w.includes('tsunaguPodcastId=7'))).toBe(true);
		expect(result.warnings.some((w) => w.includes('castopod'))).toBe(true);
	});
});

describe('番組の削除(アカウントは残す)', () => {
	test('番組・ファイル・招待コードが消え、オーナーの容量とメンバーの番組一覧が直る', async () => {
		const target = await getShow('alice-show');
		const result = await removeShow(target!);
		expect(result.filesDeleted).toBe(4);
		expect(await getShow('alice-show')).toBeNull();
		const alice = await getUser('alice');
		expect(alice?.shows).toEqual(['carol-show']);
		expect(alice?.storageUsed).toBe(0); // 3500 − (1000 + 2500)。外部の音源(a3)は数えない
		expect((await getUser('bob'))?.shows).toEqual([]);
		expect(await count(`SELECT 1 FROM invites WHERE slug = 'alice-show'`)).toBe(0);
		// 外部の音源は消そうとしない
		expect(deleted).not.toContain('https://other.example/a3.mp3');
	});
});
