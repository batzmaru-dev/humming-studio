import { describe, expect, it, vi } from 'vitest';

const track = vi.hoisted(() => vi.fn());
vi.mock('@vercel/analytics', () => ({ track }));
import { hitsRange, sendUsage, usage } from '../src/lib/bgmUsage';

const t = { id: 'trk_cat_ace_lofi_029', title: '猫の通り道' };

describe('BGM広場の操作の記録', () => {
	it('項目は 1 イベント 2 つまで(Vercel Pro の上限)・値は 255 文字未満', () => {
		const long = { id: 'x'.repeat(128), title: 'あ'.repeat(300) };
		const all = [
			usage.firstPlay(long, 'mix'),
			usage.download(long, 'bed', 'wav'),
			usage.star(long, true),
			usage.queue(long, false),
			usage.filter('雰囲気', 'lo-fi・チル'),
			usage.search(3),
			usage.sort('stars')
		];
		for (const [name, props] of all) {
			expect(name).toMatch(/^bgm_[a-z_]+$/);
			expect(Object.keys(props).length).toBeLessThanOrEqual(2);
			for (const v of Object.values(props)) expect(v.length).toBeLessThan(255);
		}
	});
	it('ダウンロードは曲(名前と ID)と、場面・形式が分かる', () => {
		expect(usage.download(t, 'intro', 'mp3')).toEqual(['bgm_download', { track: '猫の通り道 (trk_cat_ace_lofi_029)', file: 'intro.mp3' }]);
	});
	it('検索は見つかった数の範囲だけを送る', () => {
		expect([0, 1, 9, 10, 99, 100].map(hitsRange)).toEqual(['0', '1-9', '1-9', '10-99', '10-99', '100+']);
		expect(Object.keys(usage.search(5)[1])).toEqual(['hits']);
	});
	it('送信に失敗しても例外を出さない', () => {
		track.mockImplementationOnce(() => {
			throw new Error('blocked');
		});
		expect(() => sendUsage(usage.sort('stars'))).not.toThrow();
		sendUsage(usage.star(t, false));
		expect(track).toHaveBeenLastCalledWith('bgm_star', { track: '猫の通り道 (trk_cat_ace_lofi_029)', action: 'remove' });
	});
});
