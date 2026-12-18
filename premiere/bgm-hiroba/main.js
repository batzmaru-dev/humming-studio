// BGM広場(Premiere Pro の UXP パネル)
// - 曲の一覧: Humming Studio の /api/v1/bgm/public-catalog(サインイン不要・サイトの BGM広場と同じ内容)
// - 試聴・ダウンロード: /bgm/file(Accept: application/json で S3 の期限つき URL をもらう。IP ごとの回数制限はサイトと同じ)
// - 置く: プラグインのデータフォルダに保存 → プロジェクトの「BGM広場」ビンに読み込み → 再生ヘッドの位置の空いた音声トラックへ
//   空いたトラックが無ければ、新しい音声トラックに置く(既存のクリップは動かさない)
const ppro = require('premierepro');
const uxp = require('uxp');
const fs = uxp.storage.localFileSystem;
const formats = uxp.storage.formats;

const BASE = 'https://humming-studio.com';
const BIN_NAME = 'BGM広場';
const STEP = 100;
const CUE_LABELS = { mix: 'フル', intro: 'オープニング', bed: 'トーク用ループ', sting: 'コーナー転換', outro: 'エンディング' };

const $ = (id) => document.getElementById(id);
let tracks = [];
let shown = STEP;
let playingId = null;
let busy = false;

function status(text, kind = '') {
	const el = $('status');
	el.textContent = text;
	el.className = kind;
}

function mood(t) {
	return (t.tags.find((g) => g.key === '雰囲気') || {}).value || '';
}

function fmtSec(s) {
	if (!(s > 0)) return '';
	const m = Math.floor(s / 60);
	return `${m}:${String(Math.round(s % 60)).padStart(2, '0')}`;
}

function filtered() {
	const q = $('q').value.trim().toLowerCase();
	const m = $('mood').value;
	const ai = $('ai').value;
	const cue = $('cue').value;
	return tracks.filter((t) => {
		if (!t.cues[cue]) return false;
		if (m && mood(t) !== m) return false;
		if (ai === 'ai' && !t.aiGenerated) return false;
		if (ai === 'other' && t.aiGenerated) return false;
		if (!q) return true;
		return (t.title + ' ' + t.tags.map((g) => g.value).join(' ')).toLowerCase().includes(q);
	});
}

function render() {
	const list = filtered();
	const cue = $('cue').value;
	$('count').textContent = `${list.length.toLocaleString()} 曲(全 ${tracks.length.toLocaleString()} 曲)`;
	const box = $('list');
	box.innerHTML = '';
	for (const t of list.slice(0, shown)) {
		const row = document.createElement('div');
		row.className = 'track' + (playingId === t.id ? ' playing' : '');
		const info = document.createElement('div');
		info.className = 'info';
		const title = document.createElement('div');
		title.className = 'title';
		title.textContent = t.title;
		if (t.aiGenerated) {
			const b = document.createElement('span');
			b.className = 'ai';
			b.textContent = 'AI生成';
			title.appendChild(b);
		}
		const meta = document.createElement('div');
		meta.className = 'meta';
		meta.textContent = [mood(t), t.tempo ? `${Math.round(t.tempo)} BPM` : '', fmtSec(t.cues[cue] && t.cues[cue].sec)].filter(Boolean).join(' · ');
		info.append(title, meta);
		const play = document.createElement('button');
		play.className = 'icon';
		play.textContent = playingId === t.id ? '■' : '▶';
		play.title = `${CUE_LABELS[cue]}を試聴`;
		play.addEventListener('click', () => preview(t));
		const place = document.createElement('button');
		place.textContent = '置く';
		place.title = `${CUE_LABELS[cue]}を再生ヘッドの位置に置く`;
		place.addEventListener('click', () => place_(t));
		row.append(info, play, place);
		box.appendChild(row);
	}
	$('more-wrap').style.display = list.length > shown ? 'block' : 'none';
}

async function fileUrl(t, cue, fmt) {
	const res = await fetch(`${BASE}/bgm/file?track=${encodeURIComponent(t.id)}&cue=${cue}&fmt=${fmt}`, {
		headers: { accept: 'application/json', 'x-bgm-client': 'premiere-uxp/1.0.0' }
	});
	const body = await res.json().catch(() => null);
	if (!res.ok || !body || !body.url) throw new Error((body && body.message) || `ファイルを用意できませんでした(${res.status})`);
	return body.url;
}

// --- 試聴(UXP の video 要素は音声も鳴らせる) ---
async function preview(t) {
	const v = $('player');
	if (playingId === t.id) {
		v.pause();
		playingId = null;
		render();
		return;
	}
	const cue = $('cue').value;
	try {
		status(`「${t.title}」を読み込み中…`);
		v.src = await fileUrl(t, cue, 'mp3');
		await v.play();
		playingId = t.id;
		status(`試聴中: ${t.title}(${CUE_LABELS[cue]})`);
	} catch (e) {
		playingId = null;
		status(`試聴できませんでした: ${e.message}`, 'error');
	}
	render();
}

// --- 置く ---
async function download(t, cue, fmt) {
	const folder = await fs.getDataFolder();
	const name = `${t.id}_${cue}.${fmt}`;
	try {
		const existing = await folder.getEntry(name);
		if (existing) return existing; // 同じ曲・場面は前に落とした物を使う
	} catch (_) {
		/* まだ無い */
	}
	const url = await fileUrl(t, cue, fmt);
	const res = await fetch(url);
	if (!res.ok) throw new Error(`ダウンロードに失敗しました(${res.status})`);
	const buf = await res.arrayBuffer();
	const file = await folder.createFile(name, { overwrite: true });
	await file.write(buf, { format: formats.binary });
	return file;
}

async function findBin(project) {
	const root = await project.getRootItem();
	const find = async () => (await root.getItems()).find((i) => i.name === BIN_NAME && ppro.FolderItem.cast(i));
	let bin = await find();
	if (!bin) {
		project.lockedAccess(() => {
			project.executeTransaction((ca) => ca.addAction(root.createBinAction(BIN_NAME, false)), 'BGM広場のビンを作る');
		});
		bin = await find();
	}
	return bin;
}

async function findClip(binFolder, path, name) {
	for (const it of await binFolder.getItems()) {
		const c = ppro.ClipProjectItem.cast(it);
		if (!c) continue;
		const p = await c.getMediaFilePath();
		if (p === path || it.name === name) return it;
	}
	return null;
}

/** 再生ヘッドから durationSec のあいだ、クリップが無い音声トラックの番号。無ければ -1 */
async function freeAudioTrack(seq, startSec, durationSec) {
	const n = await seq.getAudioTrackCount();
	const endSec = startSec + durationSec;
	for (let i = 0; i < n; i++) {
		const track = await seq.getAudioTrack(i);
		let free = true;
		for (const item of track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) {
			const s = (await item.getStartTime()).seconds;
			const e = (await item.getEndTime()).seconds;
			if (s < endSec && e > startSec) {
				free = false;
				break;
			}
		}
		if (free) return { index: i, count: n };
	}
	return { index: -1, count: n };
}

async function place_(t) {
	if (busy) return;
	busy = true;
	const cue = $('cue').value;
	const fmt = $('fmt').value;
	try {
		const project = await ppro.Project.getActiveProject();
		if (!project) throw new Error('プロジェクトを開いてください');
		const seq = await project.getActiveSequence();
		if (!seq) throw new Error('シーケンスを開いてください');

		status(`「${t.title}」(${CUE_LABELS[cue]})をダウンロード中…`);
		const file = await download(t, cue, fmt);
		const path = file.nativePath;

		status('プロジェクトに読み込み中…');
		const bin = await findBin(project);
		const binFolder = ppro.FolderItem.cast(bin);
		let clip = await findClip(binFolder, path, file.name);
		if (!clip) {
			const ok = await project.importFiles([path], true, bin, false);
			if (!ok) throw new Error('読み込みに失敗しました');
			clip = await findClip(binFolder, path, file.name);
		}
		if (!clip) throw new Error('読み込んだ曲が見つかりません');

		const cti = await seq.getPlayerPosition();
		const sec = (t.cues[cue] && t.cues[cue].sec) || 0;
		const { index, count } = await freeAudioTrack(seq, cti.seconds, sec);
		const editor = ppro.SequenceEditor.getEditor(seq);
		let done = false;
		project.lockedAccess(() => {
			const action =
				index >= 0
					? editor.createOverwriteItemAction(clip, cti, 0, index)
					: editor.createInsertProjectItemAction(clip, cti, 0, count, true); // 新しい音声トラックを足して置く
			done = project.executeTransaction((ca) => ca.addAction(action), `BGM広場: ${t.title}`);
		});
		if (!done) throw new Error('シーケンスに置けませんでした');
		const where = index >= 0 ? `A${index + 1}` : `新しい音声トラック(A${count + 1})`;
		status(`置きました: ${t.title}(${CUE_LABELS[cue]})→ ${where}`, 'ok');
	} catch (e) {
		status(`置けませんでした: ${e.message}`, 'error');
	} finally {
		busy = false;
	}
}

// --- 読み込み ---
async function load() {
	status('曲の一覧を読み込み中…');
	try {
		const res = await fetch(`${BASE}/api/v1/bgm/public-catalog`, { headers: { 'x-bgm-client': 'premiere-uxp/1.0.0' } });
		const body = await res.json();
		if (!res.ok) throw new Error(body.message || `HTTP ${res.status}`);
		tracks = body.tracks;
		const moods = [...new Set(tracks.map(mood).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ja'));
		for (const m of moods) {
			const o = document.createElement('option');
			o.value = m;
			o.textContent = m;
			$('mood').appendChild(o);
		}
		const lic = $('license');
		for (const line of [...(body.license.common || []), body.license.engine, body.license.ai].filter(Boolean)) {
			const li = document.createElement('li');
			li.textContent = line;
			lic.appendChild(li);
		}
		status('');
		render();
	} catch (e) {
		status(`曲の一覧を読み込めませんでした: ${e.message}`, 'error');
	}
}

let timer = null;
$('q').addEventListener('input', () => {
	clearTimeout(timer);
	timer = setTimeout(() => {
		shown = STEP;
		render();
	}, 200);
});
for (const id of ['mood', 'ai', 'cue']) $(id).addEventListener('change', () => {
	shown = STEP;
	render();
});
$('more').addEventListener('click', () => {
	shown += STEP;
	render();
});
$('player').addEventListener('ended', () => {
	playingId = null;
	render();
});
$('site').addEventListener('click', (e) => {
	e.preventDefault();
	uxp.shell.openExternal('https://humming-studio.com/bgm');
});

load();
