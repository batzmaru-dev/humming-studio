#!/usr/bin/env node
// 開発専用: つなぐポータルの BGM 公開 API(/api/public/bgm/*)の代わりをする小さなサーバー。
// 本番の秘密もポータルも使わずに、/bgm と /api/v1/bgm/* を手元で動かして見た目と動きを確かめるためのもの。
//
//   BGM_PUBLIC_API_SECRET=test-secret node scripts/dev-bgm-mock-portal.mjs      # 既定 http://127.0.0.1:8787(MOCK_PORT で変える)
//
//   別の端末で:
//   BGM_PUBLIC_API_SECRET=test-secret BGM_PORTAL_BASE_URL=http://127.0.0.1:8787 npm run dev
//   → http://localhost:5173/bgm
//
// - 署名はポータル(apps/secretary/lib/bgm/signature.ts)と同じ方法で確かめ、合わなければ 401 を返す
//   (= Humming Studio 側の署名の作り方の通し確認にもなる)
// - 曲は 299 曲の作り物(MOCK_TRACKS / MOCK_AI_TRACKS で変えられる)。ファイルは短い正弦波の WAV(形式の指定が mp3 でも中身は WAV。ブラウザはどちらも再生できる)
// - 失敗を試す: MOCK_FAIL=500 / 401 / timeout で全部の応答をその失敗にする。track=trk_missing は 404
//
// 本番では使わない(vercel のビルドにも含まれない scripts/ に置く)。
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const PORT = Number(process.env.MOCK_PORT ?? 8787);
const SECRET = process.env.BGM_PUBLIC_API_SECRET ?? '';
const FAIL = process.env.MOCK_FAIL ?? '';
if (!SECRET) {
	console.error('BGM_PUBLIC_API_SECRET(ダミーの値。例: test-secret)を指定してください');
	process.exit(1);
}

const LICENSE = {
	common: [
		'(開発用の仮の文)番組・動画・配信の一部として、商用利用を含めて自由に使えます。',
		'(開発用の仮の文)クレジット表記は任意です。',
		'(開発用の仮の文)曲だけを取り出して素材として配ったり売ったりすることは禁止です。'
	],
	engine: '(開発用の仮の文)楽器音源は CC0 のものだけを使っています。',
	ai: '(開発用の仮の文)AI で生成した曲です。既存の曲に似ていないことは保証しません。'
};

const MOODS = ['明るい雑談', '落ち着いた', 'ニュース', 'エモい', 'かわいい', 'シリアス', 'レトロゲーム'];
const USES = ['オープニング', 'トークの後ろ', 'コーナー転換', 'エンディング'];
const WORDS = ['朝の', '夜更けの', '週末の', '雨上がりの', '帰り道の', '真昼の', 'となりの', 'いつもの'];
const NOUNS = ['ラジオ', 'カフェ', '散歩', 'ニュース', '会議', '放課後', '商店街', 'スタジオ'];

// 本番と同じ 299 曲(うち 99 曲が AI 生成)。本番の一覧は新しい順で、後から入った AI 生成の曲が先頭に固まっているので、
// それに合わせて先頭の 99 曲を AI 生成にする(BGM広場の既定の並び「おすすめ順」が散らすことを確かめるため)。
// 一部の曲は場面が欠けている(その曲に無い場面を選んだ時の振る舞いを確かめるため)
const TRACK_COUNT = Number(process.env.MOCK_TRACKS ?? 299);
const AI_COUNT = Math.min(TRACK_COUNT, Number(process.env.MOCK_AI_TRACKS ?? 99));
const GENRES = ['ローファイ', 'ジャズ', 'アコースティック', 'エレクトロ', 'ピアノ', 'ファンク'];

const TRACKS = Array.from({ length: TRACK_COUNT }, (_, i) => {
	const ai = i < AI_COUNT;
	const tempo = i % 11 === 0 ? null : 70 + ((i * 13) % 80);
	const full = 60 + ((i * 17) % 120);
	const cues = {
		intro: { sec: 8 + (i % 5), loop_sec: null },
		bed: { sec: 32, loop_sec: 32 },
		sting: { sec: 3, loop_sec: null },
		outro: { sec: 12, loop_sec: null },
		mix: { sec: full, loop_sec: null }
	};
	if (i % 7 === 3) delete cues.bed;
	if (i % 9 === 4) delete cues.sting;
	if (i % 23 === 5) delete cues.mix;
	return {
		id: `trk_mock_${String(i + 1).padStart(3, '0')}`,
		title: `${WORDS[i % WORDS.length]}${NOUNS[(i * 3) % NOUNS.length]} ${i + 1}${i % 25 === 0 ? ' (long title for wrapping check)' : ''}`,
		tags: [
			{ key: '雰囲気', value: MOODS[i % MOODS.length] },
			{ key: '用途', value: USES[i % USES.length] },
			{ key: 'ジャンル', value: GENRES[(i * 5) % GENRES.length] },
			{ key: '生成', value: ai ? 'AI(ACE-Step)' : '作曲エンジン' }
		],
		tempo,
		key: 'C',
		mode: i % 2 ? 'minor' : 'major',
		ai_generated: ai,
		cues
	};
});

function verify(req, url) {
	const ts = req.headers['x-bgm-timestamp'];
	const sig = req.headers['x-bgm-signature'];
	if (typeof ts !== 'string' || typeof sig !== 'string' || !/^\d{9,11}$/.test(ts) || !/^[0-9a-f]{64}$/.test(sig))
		return false;
	if (Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) > 600) return false;
	const expected = createHmac('sha256', SECRET).update(`${ts}.${url.pathname + url.search}`).digest('hex');
	return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(sig, 'hex'));
}

const FREQ = { intro: 523.25, bed: 392, sting: 659.25, outro: 329.63, mix: 440 };
/** 場面ごとの長さ(秒)。続けて聴く・曲の終わりで次へ進む・ループを確かめられるよう、短くしてある */
const SECONDS = { intro: 3, bed: 2, sting: 1.5, outro: 3, mix: 6 };

/** 正弦波(16bit モノラル 22.05kHz)の WAV */
function toneWav(freq, seconds = 2, rate = 22050) {
	const n = Math.floor(seconds * rate);
	const buf = Buffer.alloc(44 + n * 2);
	buf.write('RIFF', 0);
	buf.writeUInt32LE(36 + n * 2, 4);
	buf.write('WAVEfmt ', 8);
	buf.writeUInt32LE(16, 16);
	buf.writeUInt16LE(1, 20);
	buf.writeUInt16LE(1, 22);
	buf.writeUInt32LE(rate, 24);
	buf.writeUInt32LE(rate * 2, 28);
	buf.writeUInt16LE(2, 32);
	buf.writeUInt16LE(16, 34);
	buf.write('data', 36);
	buf.writeUInt32LE(n * 2, 40);
	for (let i = 0; i < n; i++) {
		const fade = Math.min(1, i / 2000, (n - i) / 2000);
		buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 8000 * fade), 44 + i * 2);
	}
	return buf;
}

function send(res, status, body) {
	res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
	res.end(JSON.stringify(body));
}

createServer((req, res) => {
	const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
	console.log(new Date().toISOString(), req.method, url.pathname + url.search);

	// 音声そのもの(S3 の期限つき URL の代わり。署名は要らない)
	const audio = url.pathname.match(/^\/audio\/([\w.-]+)\/(intro|bed|sting|outro|mix)\.(mp3|wav)$/);
	if (audio) {
		// 曲ごとに音の高さを少しずらす(曲が替わったことが耳で分かるように)
		const n = Number(audio[1].match(/(\d+)$/)?.[1] ?? 0);
		const wav = toneWav(FREQ[audio[2]] * Math.pow(2, (n % 12) / 12), SECONDS[audio[2]]);
		// 分割読み込み(Range)に答える。S3 は答えるので、シーク(再生位置の移動)の確認をそろえるため
		const range = String(req.headers.range ?? '').match(/^bytes=(\d*)-(\d*)$/);
		const headers = {
			'content-type': 'audio/wav',
			'content-disposition': `attachment; filename="${audio[1]}-${audio[2]}.wav"`,
			'accept-ranges': 'bytes'
		};
		if (range && (range[1] || range[2])) {
			const start = range[1] ? Number(range[1]) : Math.max(0, wav.length - Number(range[2]));
			const end = range[1] && range[2] ? Math.min(Number(range[2]), wav.length - 1) : wav.length - 1;
			if (start >= wav.length || start > end) {
				res.writeHead(416, { 'content-range': `bytes */${wav.length}` });
				res.end();
				return;
			}
			res.writeHead(206, { ...headers, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${wav.length}` });
			res.end(wav.subarray(start, end + 1));
			return;
		}
		res.writeHead(200, { ...headers, 'content-length': wav.length });
		res.end(wav);
		return;
	}

	if (!url.pathname.startsWith('/api/public/bgm/')) return send(res, 404, { ok: false, error: 'not found' });
	if (FAIL === 'timeout') return; // 返さない(呼び出し側の時間切れを試す)
	if (FAIL === '500') return send(res, 500, { ok: false, error: 'mock failure' });
	if (FAIL === '401' || !verify(req, url)) return send(res, 401, { ok: false, error: '署名が正しくありません' });

	if (url.pathname === '/api/public/bgm/catalog') return send(res, 200, { ok: true, license: LICENSE, tracks: TRACKS });
	if (url.pathname === '/api/public/bgm/file') {
		const track = url.searchParams.get('track') ?? '';
		const cue = url.searchParams.get('cue') ?? '';
		const fmt = url.searchParams.get('fmt') ?? 'mp3';
		if (!(cue in FREQ) || !['mp3', 'wav'].includes(fmt))
			return send(res, 400, { ok: false, error: 'cue と fmt の指定が正しくありません' });
		const found = TRACKS.find((t) => t.id === track);
		if (!found) return send(res, 404, { ok: false, error: '曲が見つかりません' });
		if (!found.cues[cue]) return send(res, 404, { ok: false, error: 'この場面のファイルはありません' });
		return send(res, 200, {
			ok: true,
			url: `http://${req.headers.host}/audio/${encodeURIComponent(track)}/${cue}.${fmt}?expires=${Date.now() + 900_000}`,
			expires_in: 900
		});
	}
	return send(res, 404, { ok: false, error: 'not found' });
}).listen(PORT, '127.0.0.1', () => {
	console.log(`mock BGM portal: http://127.0.0.1:${PORT}  (MOCK_FAIL=${FAIL || 'なし'})`);
});
