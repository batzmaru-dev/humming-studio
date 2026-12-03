// BGM / SE の AI 生成の終了後の POST /api/v1/ai/generate-audio の確認。
// 古い版のアプリ(サウンドステッカーの「ベースを生成 / SE を生成」が残っている)がこの口を呼ぶ。
// アプリは本文の message をそのまま画面に出す(podblock master c8fca1b の HostingAPI.errorMessage と
// StickerStudio の generate の default 分岐)。
import { describe, expect, test, vi } from 'vitest';

// 認証・DB・利用量のメーター・Pro の判定・保存先に触れたら失敗させる
const touched = vi.hoisted(() => ({ called: [] as string[] }));
function trap(module: string, names: string[]) {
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
vi.mock('$lib/server/session', () => trap('session', ['requireAuth', 'issueSession']));
vi.mock('$lib/server/store', () => trap('store', ['getOrCreateUser', 'mutateUser', 'getUser']));
vi.mock('$lib/server/pro', () => trap('pro', ['verifyProOrGrant', 'checkPro']));
vi.mock('@vercel/blob', () => trap('blob', ['put', 'del']));
vi.mock('@neondatabase/serverless', () => ({
	Pool: class {
		constructor() {
			touched.called.push('neon.Pool');
			throw new Error('DB に接続してはいけない');
		}
	}
}));

import * as generateAudio from '../src/routes/api/v1/ai/generate-audio/+server';

const MESSAGE = 'AI による BGM / SE の生成は終了しました。BGM は humming-studio.com/bgm から無料でダウンロードできます。';

describe('POST /api/v1/ai/generate-audio', () => {
	test('410 と案内文だけを返し、認証・DB・メーターに触れない', async () => {
		const fetchSpy = vi.fn();
		vi.stubGlobal('fetch', fetchSpy);
		const res = await (generateAudio.POST as () => Response)();
		expect(res.status).toBe(410);
		expect(res.headers.get('content-type')).toContain('application/json');
		expect(JSON.parse(await res.text())).toEqual({ message: MESSAGE });
		expect(touched.called).toEqual([]);
		expect(fetchSpy).not.toHaveBeenCalled();
		vi.unstubAllGlobals();
	});

	test('POST 以外は出していない(経路だけ残す)', () => {
		expect(Object.keys(generateAudio).sort()).toEqual(['POST', 'prerender']);
	});

	test('利用量のメーターと上限は store から外した', async () => {
		const real = await vi.importActual<typeof import('../src/lib/server/store')>('../src/lib/server/store');
		expect(Object.keys(real)).not.toContain('getAudioGenUsage');
		expect(Object.keys(real)).not.toContain('addAudioGenUsage');
		expect(Object.keys(real.LIMITS)).not.toContain('audioGenerationsPerMonth');
		expect(Object.keys(real.LIMITS)).not.toContain('freeAudioGenerationsTotal');
		// 本番の表を落とすのは別の判断なので、作成文は残す
		expect(real.SCHEMA_SQL).toContain('CREATE TABLE IF NOT EXISTS audio_gen_usage');
	});
});
