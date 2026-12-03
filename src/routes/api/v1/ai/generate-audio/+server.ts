import { audioGenerationEnded } from '$lib/server/audioGenEnded';

export const prerender = false;

/**
 * BGM / SE の AI 生成は 2026-12 に終了した(つなぐポータルの BGM カタログに置き換え)。
 * 古い版のアプリのために経路だけ残し、410 と案内文を返す(中身は src/lib/server/audioGenEnded.ts)。
 * 本番では鍵(ELEVENLABS_API_KEY / STABILITY_API_KEY)が無く、一度も成功していなかった。
 */
export function POST() {
	return audioGenerationEnded();
}
