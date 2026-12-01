// 定期実行の入口(/api/v1/cron/account-purge)の確認: 認証、列挙だけのモード、期限前は消さないこと
import { beforeEach, expect, test } from 'vitest';
import { SCHEMA_SQL, saveUser, saveShow, getUser, getShow, requestAccountDeletion } from '$lib/server/store';
import { GET } from '../src/routes/api/v1/cron/account-purge/+server';
import { env } from './shims/env';
import { resetTestDb, testDb } from './shims/neon';
import { deleted, resetBlob } from './shims/blob';

const DAY = 24 * 60 * 60 * 1000;
const BLOB = 'https://abc123.public.blob.vercel-storage.com';

function call(query = '', token?: string) {
	const url = new URL(`https://example.test/api/v1/cron/account-purge${query}`);
	const request = new Request(url, { headers: token ? { authorization: `Bearer ${token}` } : {} });
	return GET({ request, url } as never);
}

async function status(run: () => Promise<Response>): Promise<number> {
	try {
		return (await run()).status;
	} catch (e) {
		return (e as { status?: number }).status ?? 0; // SvelteKit の error() は例外で返る
	}
}

beforeEach(async () => {
	await resetTestDb();
	resetBlob();
	await testDb().exec(SCHEMA_SQL);
	env.CRON_SECRET = 'test-secret';
	for (const sub of ['due', 'waiting', 'normal']) {
		await saveUser({ sub, createdAt: '2026-01-01T00:00:00.000Z', storageUsed: 100, shows: [`${sub}-show`] });
		await saveShow({
			slug: `${sub}-show`, ownerSub: sub, title: sub, description: '', author: '', category: '',
			language: 'ja', explicit: false, radioKeizaiOptIn: false, createdAt: '2026-10-01T00:00:00.000Z',
			episodes: [{
				id: 'e1', title: 'e1', notes: '', audioURL: `${BLOB}/audio/${sub}.m4a`, bytes: 100,
				durationSec: 60, mimeType: 'audio/mp4', pubDate: '2026-11-01T00:00:00.000Z', chapters: [], status: 'published'
			}]
		});
	}
	await requestAccountDeletion('due', new Date(Date.now() - 31 * DAY));     // 猶予を過ぎた
	await requestAccountDeletion('waiting', new Date(Date.now() - 5 * DAY));  // 猶予の途中
});

test('合言葉が未設定なら動かない(誰でも叩ける状態で消さない)', async () => {
	delete env.CRON_SECRET;
	expect(await status(() => call())).toBe(503);
	expect(await getUser('due')).not.toBeNull();
});

test('合言葉が違えば動かない', async () => {
	expect(await status(() => call('', 'wrong'))).toBe(401);
	expect(await status(() => call())).toBe(401);
	expect(await getUser('due')).not.toBeNull();
});

test('列挙だけのモードは、対象を返すが何も消さない', async () => {
	const body = await (await call('?dry=1', 'test-secret')).json();
	expect(body.dryRun).toBe(true);
	expect(body.dueCount).toBe(1);
	expect(body.processed[0].plan.ownedShows[0].slug).toBe('due-show');
	expect(body.pending.length).toBe(1);
	expect(await getUser('due')).not.toBeNull();
	expect(deleted).toEqual([]);
});

test('猶予を過ぎたアカウントだけを消す', async () => {
	const body = await (await call('', 'test-secret')).json();
	expect(body.dryRun).toBe(false);
	expect(body.processed.length).toBe(1);
	expect(await getUser('due')).toBeNull();
	expect(await getShow('due-show')).toBeNull();
	expect(deleted).toEqual([`${BLOB}/audio/due.m4a`]);
	// 猶予の途中のアカウントと、申し込んでいないアカウントは残る
	expect((await getUser('waiting'))?.deletionRequestedAt).toBeDefined();
	expect(await getShow('waiting-show')).not.toBeNull();
	expect(await getUser('normal')).not.toBeNull();
	expect(await getShow('normal-show')).not.toBeNull();
	// 応答に、利用者の識別子をそのまま出さない
	expect(JSON.stringify(body)).not.toContain('"sub":"due"');
});
