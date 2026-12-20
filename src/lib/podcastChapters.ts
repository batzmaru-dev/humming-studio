// チャプターを配信先へ届けるための純関数。
//
// 配信先がチャプターを読む方法は 2 つあり、両方に出す:
// - 説明文のタイムスタンプ(Apple Podcasts と Spotify の両方が読む。0 秒から始まり 3 つ以上が条件)
// - podcast:chapters の JSON(Apple Podcasts・Pocket Casts ほか。Spotify は読まない)
// アプリがショーノートに既にタイムスタンプを書いている回には、説明文へ重ねて足さない。
import type { Chapter } from '$lib/server/store';

/** 説明文のタイムスタンプとして配信先が認める最小の数 */
export const MIN_CHAPTERS = 3;

function clean(chapters: readonly Chapter[]): Chapter[] {
	return chapters
		.filter((c) => Number.isFinite(c.start) && c.start >= 0 && typeof c.title === 'string' && c.title.trim() !== '')
		.map((c) => ({ start: c.start, title: c.title.replace(/\s+/g, ' ').trim() }))
		.sort((a, b) => a.start - b.start);
}

function stamp(sec: number, withHours: boolean): string {
	const s = Math.floor(sec);
	const p = (n: number) => String(n).padStart(2, '0');
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	return withHours ? `${p(h)}:${p(m)}:${p(s % 60)}` : `${p(m)}:${p(s % 60)}`;
}

/** 説明文に既にタイムスタンプ(00:00 / 00:00:00 / (00:00))が MIN_CHAPTERS 個以上あるか */
export function hasTimestamps(notes: string): boolean {
	return (notes.match(/(?:^|[\s(（])\d{1,2}:\d{2}(?::\d{2})?(?=[\s)）]|$)/g) ?? []).length >= MIN_CHAPTERS;
}

/**
 * 説明文に足すタイムスタンプの行(1 行 1 件「00:00 題名」)。
 * 条件(3 つ以上・最初が 0 秒)を満たさない時は null(中途半端な一覧は配信先がチャプターとして読まない)
 */
export function chapterLines(chapters: readonly Chapter[]): string | null {
	const list = clean(chapters);
	if (list.length < MIN_CHAPTERS || list[0].start >= 1) return null;
	const withHours = list[list.length - 1].start >= 3600;
	return list.map((c) => `${stamp(c.start, withHours)} ${c.title}`).join('\n');
}

/**
 * 説明文に足す形。配信サーバー(Castopod)は説明文を Markdown として HTML にするので、
 * 行末に空白 2 つ(Markdown の改行)を付けて 1 行 1 件のまま出させ、題名の記号は文字として出させる
 */
function markdownLines(lines: string): string {
	return lines
		.split('\n')
		.map((l) => l.replace(/([\\*_`\[\]<>])/g, '\\$1'))
		.join('  \n');
}

/**
 * 利用者が書いた改行を、配信先でも改行のまま出す。配信サーバー(Castopod)は説明文を Markdown として
 * HTML にするので、改行 1 つは空白になって前後の行がつながる(チャプターの一覧が 1 行に詰まっていた)。
 * 行末に空白 2 つ(Markdown の改行)を足す。空行(段落の区切り)と、書かれた記号はそのままにする
 */
export function keepLineBreaks(notes: string): string {
	const lines = notes.replace(/\r\n?/g, '\n').split('\n');
	return lines
		.map((line, i) => {
			const next = lines[i + 1];
			if (line.trim() === '' || next === undefined || next.trim() === '') return line;
			return `${line.replace(/\s+$/, '')}  `;
		})
		.join('\n');
}

/** 配信先へ送る説明文。チャプターがあり、ショーノートにタイムスタンプが無ければ末尾に足す */
export function notesWithChapters(notes: string, chapters: readonly Chapter[]): string {
	const body = keepLineBreaks(notes);
	if (hasTimestamps(notes)) return body;
	const lines = chapterLines(chapters);
	if (!lines) return body;
	const block = markdownLines(lines);
	return body.trim() ? `${body.trimEnd()}\n\n${block}` : block;
}

/** podcast:chapters の JSON(https://github.com/Podcastindex-org/podcast-namespace/blob/main/chapters/jsonChapters.md) */
export function chaptersJson(chapters: readonly Chapter[]): { version: string; chapters: { startTime: number; title: string }[] } | null {
	const list = clean(chapters);
	if (!list.length) return null;
	return { version: '1.2.0', chapters: list.map((c) => ({ startTime: Math.round(c.start * 1000) / 1000, title: c.title })) };
}
