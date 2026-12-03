// 生放送の受付終了後の /api/v1/live/* の確認。
// 古い版のアプリ(生放送の画面が残っている)はこの応答をデコードするので、形を崩さないこと。
// 必須項目は podblock c8fca1b の PodBlock/Hosting/HostingAPI.swift 738〜805 行の Codable の型と同じ
// (アプリ側のこの部分は生放送の撤去で消えるので、確かめるときはこのコミットを git show で見る)。
import { beforeEach, describe, expect, test, vi } from 'vitest';

// 認証・DB・配信サーバー・Slack に触れたら失敗させる。読み込まれただけでも記録する。
const touched = vi.hoisted(() => ({ loaded: new Set<string>(), called: [] as string[] }));
function trap(module: string, names: string[]) {
	touched.loaded.add(module);
	return Object.fromEntries(
		names.map((n) => [
			n,
			(..._args: unknown[]) => {
				touched.called.push(`${module}.${n}`);
				throw new Error(`${module}.${n} は呼ばれてはいけない`);
			}
		])
	);
}
vi.mock('$lib/server/session', () => trap('session', ['requireAuth', 'optionalAuth']));
vi.mock('$lib/server/store', () =>
	trap('store', [
		'getBroadcaster', 'applyBroadcaster', 'getReservation', 'listReservationsBySub', 'createReservation',
		'setReservationStatus', 'attachStreamer', 'getActiveLiveReservationNow', 'getShow', 'canPublish'
	])
);
vi.mock('$lib/server/azuracast', () => trap('azuracast', ['azuracastConfigured', 'generateStreamerPassword']));
vi.mock('$lib/server/pro', () => trap('pro', ['checkPro', 'notifySlack', 'isAdmin', 'verifyProOrGrant']));
vi.mock('@neondatabase/serverless', () => ({
	Pool: class {
		constructor() {
			touched.called.push('neon.Pool');
			throw new Error('DB に接続してはいけない');
		}
	}
}));

import * as slots from '../src/routes/api/v1/live/slots/+server';
import * as reservations from '../src/routes/api/v1/live/reservations/+server';
import * as reservation from '../src/routes/api/v1/live/reservations/[id]/+server';
import * as onboarding from '../src/routes/api/v1/live/onboarding/+server';
import * as now from '../src/routes/api/v1/live/now/+server';
import { LIVE_ENDED_GUIDELINES } from '$lib/server/liveEnded';

type Handler = (event: never) => Response | Promise<Response>;

const GUIDELINES =
	'生放送(ラジオ経済への出演予約)の受付は終了しました。\n' +
	'これまでに生放送から作られた回は、番組にそのまま残ります。\n' +
	'この画面の申請ボタンは使えません(押しても受け付けません)。\n' +
	'ご不明な点は info@tsunagu-hito.com までお問い合わせください。';

const GONE = { code: 'live_ended', message: '生放送の受付は終了しました' };

// [名前, ハンドラ, メソッド, パス, 期待する status, 期待する本文]
const cases: [string, Handler, string, string, number, unknown][] = [
	['GET slots', slots.GET, 'GET', '/api/v1/live/slots', 200,
		{ broadcaster: { status: 'none' }, slotMinutes: 30, weeklyLimit: 0, slots: [] }],
	['GET reservations', reservations.GET, 'GET', '/api/v1/live/reservations', 200,
		{ broadcaster: { status: 'none' }, reservations: [] }],
	['POST reservations', reservations.POST, 'POST', '/api/v1/live/reservations', 410, GONE],
	['GET reservations/[id]', reservation.GET, 'GET', '/api/v1/live/reservations/abc', 410, GONE],
	['DELETE reservations/[id]', reservation.DELETE, 'DELETE', '/api/v1/live/reservations/abc', 200, { ok: true }],
	['GET onboarding', onboarding.GET, 'GET', '/api/v1/live/onboarding', 200,
		{ broadcaster: { status: 'none' }, guidelines: GUIDELINES }],
	['POST onboarding', onboarding.POST, 'POST', '/api/v1/live/onboarding', 410, GONE],
	['GET now', now.GET, 'GET', '/api/v1/live/now', 200, { live: false }]
];

/** 古い版のアプリが送るのと同じ形のリクエストでハンドラを呼ぶ。token を渡すと Authorization を付ける */
async function call(handler: Handler, method: string, path: string, token?: string) {
	const headers: Record<string, string> = {};
	if (token) headers.authorization = `Bearer ${token}`;
	let body: string | undefined;
	if (method === 'POST') {
		headers['content-type'] = 'application/json';
		body = JSON.stringify({
			agreeGuidelines: true, displayName: 'テスト', transactionJWS: 'x', slotStartUTC: '2026-12-10T10:00:00Z'
		});
	}
	const url = new URL(`https://humming-studio.com${path}`);
	const request = new Request(url, { method, headers, body });
	// error() を投げる実装に戻ったら、ここで例外になってテストが落ちる
	const res = await handler({ request, url, params: { id: 'abc' } } as never);
	return { status: res.status, type: res.headers.get('content-type'), json: await res.json() };
}

beforeEach(() => {
	touched.called.length = 0;
});

describe.each(cases)('%s', (_name, handler, method, path, status, expected) => {
	test('決まった status と本文を JSON で返す', async () => {
		const res = await call(handler, method, path, 'session-token');
		expect(res.status).toBe(status);
		expect(res.type).toContain('application/json');
		expect(res.json).toEqual(expected);
	});

	test('認証ヘッダーの有無・中身に関係なく同じ応答(認証も DB も引かない)', async () => {
		const results = [
			await call(handler, method, path),
			await call(handler, method, path, 'session-token'),
			await call(handler, method, path, 'garbage')
		];
		for (const r of results) {
			expect(r.status).toBe(status);
			expect(r.json).toEqual(expected);
		}
		expect(touched.called).toEqual([]);
	});
});

test('認証・DB・配信サーバー・Slack のモジュールを読み込んでいない', () => {
	expect([...touched.loaded]).toEqual([]);
	expect(touched.called).toEqual([]);
});

// 古い版のアプリの Codable の必須項目(Optional でない物)。1 つでも欠けるとデコードに失敗する。
describe('古い版のアプリのデコードに必要な項目がそろっている', () => {
	const isBroadcaster = (b: unknown) => {
		// struct BroadcasterProfile { var status: String; var displayName: String?; var reviewNote: String? }
		expect(b).toBeTypeOf('object');
		expect((b as { status: unknown }).status).toBeTypeOf('string');
	};

	test('LiveSlotsResponse { broadcaster, slotMinutes: Int, weeklyLimit: Int, slots: [LiveSlot] }', async () => {
		const { json } = await call(slots.GET, 'GET', '/api/v1/live/slots', 't');
		isBroadcaster(json.broadcaster);
		expect(Number.isInteger(json.slotMinutes)).toBe(true);
		expect(Number.isInteger(json.weeklyLimit)).toBe(true);
		expect(Array.isArray(json.slots)).toBe(true);
	});

	test('LiveReservationsResponse { broadcaster, reservations: [LiveReservation] }', async () => {
		const { json } = await call(reservations.GET, 'GET', '/api/v1/live/reservations', 't');
		isBroadcaster(json.broadcaster);
		expect(Array.isArray(json.reservations)).toBe(true);
	});

	test('LiveOnboardingResponse { broadcaster, guidelines: String }', async () => {
		const { json } = await call(onboarding.GET, 'GET', '/api/v1/live/onboarding', 't');
		isBroadcaster(json.broadcaster);
		expect(json.guidelines).toBeTypeOf('string');
		expect(json.guidelines).toBe(LIVE_ENDED_GUIDELINES);
	});

	test('410 の本文に message がある(アプリは message を赤字・案内欄に出す)', async () => {
		for (const [handler, method, path] of [
			[reservations.POST, 'POST', '/api/v1/live/reservations'],
			[onboarding.POST, 'POST', '/api/v1/live/onboarding'],
			[reservation.GET, 'GET', '/api/v1/live/reservations/abc']
		] as const) {
			const { json } = await call(handler, method, path, 't');
			expect(json.message).toBeTypeOf('string');
			expect(json.message.length).toBeGreaterThan(0);
		}
	});
});

test('POST reservations の code は onboarding で始まらない(アプリの liveBook が審査の分岐に入らない)', async () => {
	for (const [handler, path] of [
		[reservations.POST, '/api/v1/live/reservations'],
		[onboarding.POST, '/api/v1/live/onboarding']
	] as const) {
		const { json } = await call(handler, 'POST', path, 't');
		expect(json.code).toBeTypeOf('string');
		expect(json.code.startsWith('onboarding')).toBe(false);
	}
});

test('/live/now は live:true を返さない', async () => {
	const { json } = await call(now.GET, 'GET', '/api/v1/live/now');
	expect(json.live).toBe(false);
	expect(Object.keys(json)).toEqual(['live']);
});
