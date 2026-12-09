import sharp from 'sharp';

// 番組のアートワークを、配信先が受け付ける形に整える(つなぐホスティング = Castopod へ送る前に通す)。
//
// Castopod は番組のカバーに「1400px 以上の正方形の jpg / png」を求め、満たさないと番組の作成・更新が 400 になる
// (Apple Podcasts の条件も 1400〜3000px の正方形・RGB の jpg / png)。以前は 400 になると Humming Studio の
// 既定のカバーで作っていたので、利用者が小さい画像(例: 1254px)を設定すると、配信先に自分のアートワークが
// 出なかった(2026-12-09 に確認)。ここで整えてから送る:
// - 条件を満たす jpg / png(3000px 以下・RGB)はそのまま送る(画質を落とさない)
// - 1400px 未満は 1400px に拡大する(少しぼやけるが、既定のカバーに差し替わるよりよい)。3000px より大きい物は縮める
// - 正方形でない物は、中央を正方形に切り抜く
// - それ以外の形式(webp・heic 等)・CMYK・透明のある画像は jpg(sRGB)に直す
// - format を指定した時は、その形式で送る(Castopod はカバーを差し替えても前の URL(拡張子)を使い続けるので、
//   拡張子と中身の形式を合わせるため。Apple Podcasts は拡張子と形式が合っていることを求める)
// 画像として読めない時は CoverUnusableError を投げる(呼び出し側が既定のカバーを使うか決める)

export const COVER_MIN_PX = 1400;
export const COVER_MAX_PX = 3000;

export class CoverUnusableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'CoverUnusableError';
	}
}

export interface PreparedCover {
	blob: Blob;
	/** 送るファイル名(拡張子で形式を伝える) */
	filename: 'cover.jpg' | 'cover.png';
	/** 手を加えたか(加えた時は理由)。ログ用 */
	changed: string | null;
	size: number;
}

export async function prepareCover(
	input: Blob | ArrayBuffer | Uint8Array,
	opts: { format?: 'jpeg' | 'png' } = {}
): Promise<PreparedCover> {
	const buf =
		input instanceof Blob
			? Buffer.from(await input.arrayBuffer())
			: Buffer.from(input instanceof Uint8Array ? input : new Uint8Array(input));
	let meta: sharp.Metadata;
	try {
		meta = await sharp(buf).metadata();
	} catch (e) {
		throw new CoverUnusableError(`画像として読めません: ${(e as Error)?.message ?? String(e)}`);
	}
	const w = meta.width ?? 0;
	const h = meta.height ?? 0;
	if (!w || !h) throw new CoverUnusableError('画像の大きさが分かりません');
	// 回転の指定(EXIF)がある写真は、向きを直した後の大きさで考える
	const rotated = (meta.orientation ?? 1) >= 5;
	const width = rotated ? h : w;
	const height = rotated ? w : h;
	const format = meta.format;
	const okFormat = format === 'jpeg' || format === 'png';
	const okSize = width === height && width >= COVER_MIN_PX && width <= COVER_MAX_PX;
	const okColor = meta.space === 'srgb' || meta.space === 'b-w';
	const okOrientation = (meta.orientation ?? 1) === 1;
	const want = opts.format;
	if (okFormat && okSize && okColor && okOrientation && (!want || want === format)) {
		return {
			blob: new Blob([new Uint8Array(buf)], { type: format === 'png' ? 'image/png' : 'image/jpeg' }),
			filename: format === 'png' ? 'cover.png' : 'cover.jpg',
			changed: null,
			size: width
		};
	}
	const side = Math.min(COVER_MAX_PX, Math.max(COVER_MIN_PX, Math.min(width, height)));
	const reasons: string[] = [];
	if (width !== height) reasons.push(`正方形でない(${width}×${height})ので中央を切り抜き`);
	if (Math.min(width, height) < COVER_MIN_PX) reasons.push(`${Math.min(width, height)}px を ${side}px に拡大`);
	if (Math.min(width, height) > COVER_MAX_PX) reasons.push(`${Math.min(width, height)}px を ${side}px に縮小`);
	const outFormat = want ?? 'jpeg';
	if (!okFormat || (want && want !== format)) reasons.push(`${format ?? '不明'} を ${outFormat === 'png' ? 'png' : 'jpg'} に変換`);
	if (!okColor) reasons.push(`${meta.space} を sRGB に変換`);
	if (!okOrientation) reasons.push('向きを直した');
	const pipeline = sharp(buf)
		.rotate()
		.resize(side, side, { fit: 'cover', position: 'centre', kernel: 'lanczos3' })
		.flatten({ background: '#ffffff' }) // 透明な部分は白にする(jpg は透明を持てず、黒くなる配信先がある)
		.toColourspace('srgb');
	const out = await (outFormat === 'png' ? pipeline.png({ compressionLevel: 9 }) : pipeline.jpeg({ quality: 90, mozjpeg: true })).toBuffer();
	return {
		blob: new Blob([new Uint8Array(out)], { type: outFormat === 'png' ? 'image/png' : 'image/jpeg' }),
		filename: outFormat === 'png' ? 'cover.png' : 'cover.jpg',
		changed: reasons.join('・') || '形式を整えた',
		size: side
	};
}
