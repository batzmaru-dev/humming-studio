// BGM カタログのテストで共通に使う作り物(ポータルの応答・fetch の差し替え)。本物の秘密は使わない。
import { vi } from 'vitest';

export const SECRET = 'test-secret';

/** ポータルの一覧の応答(形は apps/secretary/app/api/public/bgm/catalog/route.ts と同じ) */
export const PORTAL_CATALOG = {
	ok: true,
	license: {
		common: ['商用利用を含めて自由に使えます。', 'クレジット表記は任意です。', '曲だけを配ったり売ったりすることは禁止です。'],
		engine: '楽器音源は CC0 のものだけを使っています。',
		ai: 'AI で生成した曲です。既存の曲に似ていないことは保証しません。'
	},
	tracks: [
		{
			id: 'trk_cat_lofi_003',
			title: 'ローファイの朝',
			tags: [
				{ key: '雰囲気', value: '落ち着いた' },
				{ key: '生成', value: '作曲エンジン' }
			],
			tempo: 82,
			key: 'F',
			mode: 'major',
			ai_generated: false,
			cues: {
				intro: { sec: 8.5, loop_sec: null },
				bed: { sec: 32, loop_sec: 32 },
				mix: { sec: 120.2, loop_sec: null }
			}
		},
		{
			id: 'trk_cat_ace_010',
			title: 'AI の夕方',
			tags: [{ key: '生成', value: 'AI(ACE-Step)' }],
			tempo: null,
			key: null,
			mode: null,
			ai_generated: true,
			cues: { sting: { sec: 3, loop_sec: null }, unknown_cue: { sec: 1 } }
		},
		{ id: 'bad id with spaces', title: '落とされる曲', tags: [], cues: {} },
		{ title: 'ID の無い曲' }
	]
};

export type FetchCall = { url: string; headers: Headers; signal: AbortSignal | null };

export function stubPortal(handler: (url: URL) => Response | Promise<Response>) {
	const calls: FetchCall[] = [];
	const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		calls.push({ url: url.href, headers: new Headers(init?.headers), signal: init?.signal ?? null });
		return handler(url);
	});
	vi.stubGlobal('fetch', fn);
	return calls;
}
export const jsonRes = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

