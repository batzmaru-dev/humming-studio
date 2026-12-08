// BGM カタログの型と定数(サーバーとページの両方で使う。秘密や DB に触れる物はここに置かない)。

/** 秘密が未設定(公開前)の案内。サーバーの応答と /bgm のエラーページで同じ文を使い、ページはこれで「準備中」を見分ける */
// アプリ向けの API(/api/v1/bgm/*)も同じ文を返すので、サイトの呼び名(BGM広場)は入れない
export const BGM_UNCONFIGURED_MESSAGE = 'BGM は準備中です。公開まで、もうしばらくお待ちください。';

export const BGM_CUES = ['intro', 'bed', 'sting', 'outro', 'mix'] as const;
export type BgmCue = (typeof BGM_CUES)[number];
export const BGM_FORMATS = ['mp3', 'wav'] as const;
export type BgmFormat = (typeof BGM_FORMATS)[number];

export interface BgmLicense {
	common: string[];
	engine: string;
	ai: string;
}

export interface BgmCueInfo {
	sec: number | null;
	loopSec: number | null;
}

export interface BgmTrack {
	id: string;
	title: string;
	tags: { key: string; value: string }[];
	tempo: number | null;
	key: string | null;
	mode: string | null;
	aiGenerated: boolean;
	cues: Partial<Record<BgmCue, BgmCueInfo>>;
}

export interface BgmCatalog {
	license: BgmLicense;
	tracks: BgmTrack[];
}
