import { json } from '@sveltejs/kit';
import { BgmError, TRACK_ID_PATTERN, isBgmCue, isBgmFormat, type BgmCue, type BgmFormat } from './bgmCatalog';
import { BgmRateLimitUnavailable, type BgmRateResult } from './bgmRateLimit';
import { BGM_UNCONFIGURED_MESSAGE } from '$lib/bgm';

// BGM カタログの口(アプリ向けの /api/v1/bgm/* と公開ページの /bgm/file)で共通の、
// 入力の確かめ方と失敗の応答。本文は { code, message }。message はそのまま利用者に見せられる日本語。

export type BgmFailureCode = 'bad_request' | 'not_found' | 'rate_limited' | 'bgm_unavailable';

export interface BgmFailure {
	status: 400 | 404 | 429 | 503;
	code: BgmFailureCode;
	message: string;
	retryAfterSec?: number;
}

export const BGM_MESSAGES = {
	badRequest: '曲またはファイルの指定が正しくありません。',
	notFound: 'この曲のファイルが見つかりませんでした。配布を終えた可能性があります。',
	limitedHour:
		'試聴とダウンロードの回数が、1 時間あたりの上限に達しました。しばらく時間をおいてから、もう一度お試しください。',
	limitedDay:
		'試聴とダウンロードの回数が、1 日あたりの上限に達しました。明日(日本時間の 0 時以降)にもう一度お試しください。',
	unconfigured: BGM_UNCONFIGURED_MESSAGE,
	unavailable: 'BGM カタログにつながりませんでした。しばらくしてから、もう一度お試しください。'
} as const;

/** ?track=&cue=&fmt= を確かめる。正しくなければ null */
export function parseFileQuery(url: URL): { track: string; cue: BgmCue; fmt: BgmFormat } | null {
	const track = url.searchParams.get('track') ?? '';
	const cue = url.searchParams.get('cue');
	const fmt = url.searchParams.get('fmt');
	if (!TRACK_ID_PATTERN.test(track) || !isBgmCue(cue) || !isBgmFormat(fmt)) return null;
	return { track, cue, fmt };
}

export const BAD_REQUEST: BgmFailure = { status: 400, code: 'bad_request', message: BGM_MESSAGES.badRequest };

/** 秘密が未設定(準備中)。回数を数える前に返す(数える鍵にも秘密を使うため) */
export const UNCONFIGURED: BgmFailure = { status: 503, code: 'bgm_unavailable', message: BGM_MESSAGES.unconfigured };

export function rateLimited(r: BgmRateResult): BgmFailure {
	return {
		status: 429,
		code: 'rate_limited',
		message: r.scope === 'day' ? BGM_MESSAGES.limitedDay : BGM_MESSAGES.limitedHour,
		retryAfterSec: r.retryAfterSec
	};
}

/**
 * 例外を応答に直す。BgmError / BgmRateLimitUnavailable 以外(requireAuth の 401 など)は null を返すので、
 * 呼び出し側で投げ直す。ポータルの 401 / 5xx / 時間切れは、利用者にはどれも「つながらない」と見せる
 * (ポータルの 401 はこちらの秘密の食い違いで、利用者に直せることではないため)。
 */
export function failureFromError(e: unknown): BgmFailure | null {
	if (e instanceof BgmRateLimitUnavailable) {
		console.error('bgm rate limit unavailable', e.message);
		return { status: 503, code: 'bgm_unavailable', message: BGM_MESSAGES.unavailable };
	}
	if (!(e instanceof BgmError)) return null;
	switch (e.kind) {
		case 'unconfigured':
			return UNCONFIGURED;
		case 'bad_request':
			return BAD_REQUEST;
		case 'not_found':
			return { status: 404, code: 'not_found', message: BGM_MESSAGES.notFound };
		default:
			console.error('bgm portal failed', e.kind, e.portalStatus ?? '-', e.message);
			return { status: 503, code: 'bgm_unavailable', message: BGM_MESSAGES.unavailable };
	}
}

/** json の失敗応答。キャッシュさせない。429 には Retry-After を付ける */
export function bgmErrorJson(f: BgmFailure): Response {
	const headers: Record<string, string> = { 'cache-control': 'no-store' };
	if (f.retryAfterSec) headers['retry-after'] = String(f.retryAfterSec);
	return json({ code: f.code, message: f.message }, { status: f.status, headers });
}
