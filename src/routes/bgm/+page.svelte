<script lang="ts">
	import type { BgmCue, BgmTrack } from '$lib/bgm';

	let { data } = $props();

	const STORE = 'https://apps.apple.com/jp/app/humming-studio/id6790151668';

	// ファイルの種類。画面には内部の呼び名(intro / bed …)を出さない
	const CUES: { cue: BgmCue; label: string; hint: string }[] = [
		{ cue: 'intro', label: 'オープニング', hint: '番組の始まりに' },
		{ cue: 'bed', label: 'トーク用ループ', hint: '話の後ろで流し続ける' },
		{ cue: 'sting', label: 'コーナー転換', hint: '話題の切り替えに' },
		{ cue: 'outro', label: 'エンディング', hint: '番組の締めに' },
		{ cue: 'mix', label: 'フル', hint: '1 曲まるごと' }
	];

	// 絞り込みに使うタグの種類。並びは雰囲気 → 用途 → それ以外(届いたタグから作る)。
	// 「生成」のタグは、曲ごとの「AI生成」の印(aiGenerated)で絞るので、ここには出さない
	const KEY_ORDER = ['雰囲気', '用途', 'ジャンル'];
	const HIDDEN_KEYS = new Set(['生成']);
	// 見出しの言い換え。「用途: オープニング」は「向いている場面」の意味で、どの曲にもあるオープニングの
	// ファイル(場面ごとの欄)とは別。「用途」のままだと、絞ると曲が減るのに「ファイルが無い」と読めてしまう
	const KEY_LABEL: Record<string, string> = { 用途: '向いている場面' };
	/** 1 つの種類で最初に見せる値の数(多い時は「ほかの N 件」で開く) */
	const VALUES_SHOWN = 10;
	/** 最初に並べる曲の数と、「さらに表示」で足す数 */
	const PAGE = 24;
	/** 宣伝枠を差し込む位置(何曲目の後か) */
	const PROMO_AFTER = 6;

	type SortKey = 'new' | 'slow' | 'fast' | 'title';

	const TITLE = '無料の番組用 BGM カタログ - Humming Studio';
	const CANONICAL = 'https://humming-studio.com/bgm';
	const OG_IMAGE = 'https://humming-studio.com/default-cover.png';

	const tracks = $derived(data.tracks as BgmTrack[]);
	const total = $derived(tracks.length);
	const description = $derived(
		`ポッドキャスト・ラジオ・動画に使える BGM を${total > 0 ? ` ${total} 曲、` : ''}無料で配布しています。オープニング・トーク用ループ・コーナー転換・エンディングに切り分け済み。商用利用可・クレジット表記は任意。MP3 / WAV でダウンロードできます。`
	);

	const groups = $derived.by(() => {
		const byKey = new Map<string, Map<string, number>>();
		for (const t of tracks) {
			for (const g of t.tags) {
				if (HIDDEN_KEYS.has(g.key)) continue;
				const values = byKey.get(g.key) ?? new Map<string, number>();
				values.set(g.value, (values.get(g.value) ?? 0) + 1);
				byKey.set(g.key, values);
			}
		}
		const rank = (k: string) => (KEY_ORDER.includes(k) ? KEY_ORDER.indexOf(k) : KEY_ORDER.length);
		return [...byKey.entries()]
			.sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0], 'ja'))
			.map(([key, values]) => ({
				key,
				values: [...values.entries()]
					.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ja'))
					.map(([value, count]) => ({ value, count }))
			}));
	});
	const aiCount = $derived(tracks.filter((t) => t.aiGenerated).length);

	let selected = $state<Record<string, string>>({});
	let expanded = $state<Record<string, boolean>>({});
	let aiFilter = $state<'all' | 'ai' | 'other'>('all');
	let query = $state('');
	let sort = $state<SortKey>('new');
	let shown = $state(PAGE);

	const filtered = $derived.by(() => {
		const q = query.trim().toLowerCase();
		const list = tracks.filter((t) => {
			if (aiFilter === 'ai' && !t.aiGenerated) return false;
			if (aiFilter === 'other' && t.aiGenerated) return false;
			for (const [key, value] of Object.entries(selected)) {
				if (value && !t.tags.some((g) => g.key === key && g.value === value)) return false;
			}
			if (q && !t.title.toLowerCase().includes(q) && !t.tags.some((g) => g.value.toLowerCase().includes(q)))
				return false;
			return true;
		});
		if (sort === 'new') return list;
		const tempo = (t: BgmTrack, missing: number) => t.tempo ?? missing;
		return [...list].sort((a, b) =>
			sort === 'slow'
				? tempo(a, Infinity) - tempo(b, Infinity)
				: sort === 'fast'
					? tempo(b, -Infinity) - tempo(a, -Infinity)
					: a.title.localeCompare(b.title, 'ja')
		);
	});
	const visible = $derived(filtered.slice(0, shown));
	const filtering = $derived(
		aiFilter !== 'all' || query.trim() !== '' || Object.values(selected).some(Boolean)
	);

	function pick(key: string, value: string) {
		selected = { ...selected, [key]: selected[key] === value ? '' : value };
		shown = PAGE;
	}
	function clearFilters() {
		selected = {};
		aiFilter = 'all';
		query = '';
		shown = PAGE;
	}

	function fmtSec(sec: number | null | undefined): string {
		if (sec == null || !Number.isFinite(sec)) return '';
		const s = Math.round(sec);
		return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
	}
	function lengthOf(t: BgmTrack): string {
		const full = t.cues.mix?.sec;
		if (full != null) return fmtSec(full);
		const secs = Object.values(t.cues)
			.map((c) => c?.sec)
			.filter((s): s is number => s != null);
		return secs.length ? fmtSec(Math.max(...secs)) : '';
	}
	function tagsOf(t: BgmTrack) {
		return t.tags.filter((g) => !HIDDEN_KEYS.has(g.key));
	}
	function fileHref(id: string, cue: BgmCue, fmt: 'mp3' | 'wav') {
		return `/bgm/file?${new URLSearchParams({ track: id, cue, fmt })}`;
	}

	// --- 試聴とダウンロード ---
	// 押した時だけ /bgm/file から期限つき URL(15 分)をもらう。最初に全部の音声を読み込まない。
	// 試聴は同時に 1 曲だけ鳴らす。同じファイルをすぐ聞き直す時は、手元の URL を使い回す(回数を無駄に使わない)

	let audio: HTMLAudioElement | null = null;
	let audioUnlocked = false;
	let playing = $state<string | null>(null);
	let loading = $state<string | null>(null);
	let notice = $state<string | null>(null);
	/** 最後に押した試聴の番号。古い呼び出しの結果(失敗・読み込み中の解除)は無視する */
	let previewSeq = 0;
	const previewUrls = new Map<string, { url: string; until: number }>();

	/** 音の出ない短い WAV。iOS Safari などで「押した瞬間」に一度鳴らして、後の play() を許してもらうために使う */
	const SILENT_WAV =
		'data:audio/wav;base64,UklGRnQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YVAAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgA==';

	/** /bgm/file が返した、利用者に見せてよい日本語の失敗(ブラウザ内部の英語のメッセージと区別する) */
	class FileLinkError extends Error {}

	async function fileLink(id: string, cue: BgmCue, fmt: 'mp3' | 'wav'): Promise<{ url: string; expiresIn: number }> {
		let res: Response;
		try {
			res = await fetch(fileHref(id, cue, fmt), { headers: { accept: 'application/json' } });
		} catch {
			throw new FileLinkError('通信できませんでした。接続を確かめて、もう一度お試しください。');
		}
		const body = (await res.json().catch(() => null)) as { url?: string; expiresIn?: number; message?: string } | null;
		if (!res.ok || !body?.url) {
			throw new FileLinkError(body?.message ?? 'ファイルを用意できませんでした。しばらくしてから、もう一度お試しください。');
		}
		return { url: body.url, expiresIn: body.expiresIn ?? 900 };
	}

	function ensureAudio(): HTMLAudioElement {
		if (!audio) {
			audio = new Audio();
			audio.preload = 'none';
			audio.addEventListener('ended', () => (playing = null));
			audio.addEventListener('pause', () => {
				if (audio?.ended || audio?.paused) playing = null;
			});
		}
		return audio;
	}

	/**
	 * 押した瞬間(await の前)に呼ぶ。iOS Safari は、利用者の操作から await を挟んだ後の play() を拒むことがあるので、
	 * 最初の 1 回だけ同じ audio 要素で無音を鳴らして許可を取っておく(以後は同じ要素の play() が通る)。
	 * 無音の再生がすぐ後の pause() で中断されても(AbortError)、黙って捨てる。
	 */
	function unlockAudio(el: HTMLAudioElement) {
		if (audioUnlocked) return;
		el.src = SILENT_WAV;
		// 許可は「操作の中で play() を呼んだこと」で付くので、結果を待たずに済んだことにする
		audioUnlocked = true;
		el.play().catch(() => {});
	}

	async function togglePreview(t: BgmTrack, cue: BgmCue) {
		const k = `${t.id}:${cue}`;
		// 読み込み中の同じボタンをもう一度押しても何もしない(disabled にするとキーボードのフォーカスが外れるため)
		if (loading === k) return;
		if (playing === k && audio && !audio.paused) {
			previewSeq++;
			audio.pause();
			playing = null;
			return;
		}
		const seq = ++previewSeq;
		const el = ensureAudio();
		unlockAudio(el);
		loading = k;
		notice = null;
		try {
			let cached = previewUrls.get(k);
			if (!cached || cached.until < Date.now()) {
				const link = await fileLink(t.id, cue, 'mp3');
				// 期限の 1 分前までは使い回す
				cached = { url: link.url, until: Date.now() + Math.max(0, link.expiresIn - 60) * 1000 };
				previewUrls.set(k, cached);
			}
			if (seq !== previewSeq) return; // 待っている間に別の曲が押された
			el.pause();
			el.src = cached.url;
			el.loop = cue === 'bed'; // トーク用ループはつなぎ目なしで繰り返す前提の素材
			await el.play();
			if (seq === previewSeq) playing = k;
		} catch (e) {
			if (seq !== previewSeq) return; // 後から押した試聴に割り込まれた古い呼び出し(AbortError など)は黙って捨てる
			previewUrls.delete(k);
			if (e instanceof Error && e.name === 'AbortError') return;
			notice = e instanceof FileLinkError ? e.message : '再生できませんでした。もう一度お試しください。';
		} finally {
			if (loading === k && seq === previewSeq) loading = null;
		}
	}

	async function download(e: MouseEvent, t: BgmTrack, cue: BgmCue, fmt: 'mp3' | 'wav') {
		// 新しいタブで開く等の操作はブラウザに任せる(その場合は /bgm/file が 302 で渡す)
		if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
		e.preventDefault();
		const k = `${t.id}:${cue}:${fmt}`;
		if (loading === k) return; // 二重押しは数えない
		loading = k;
		notice = null;
		try {
			const link = await fileLink(t.id, cue, fmt);
			window.location.assign(link.url);
		} catch (err) {
			notice = err instanceof FileLinkError ? err.message : 'ダウンロードを始められませんでした。';
		} finally {
			if (loading === k) loading = null;
		}
	}
</script>

<svelte:head>
	<title>{TITLE}</title>
	<meta name="description" content={description} />
	<link rel="canonical" href={CANONICAL} />
	<meta property="og:type" content="website" />
	<meta property="og:site_name" content="Humming Studio" />
	<meta property="og:title" content={TITLE} />
	<meta property="og:description" content={description} />
	<meta property="og:url" content={CANONICAL} />
	<meta property="og:image" content={OG_IMAGE} />
	<meta name="twitter:card" content="summary" />
</svelte:head>

<section class="mx-auto max-w-4xl px-6 pt-16 pb-8 text-center">
	<span class="badge preset-outlined-primary-500 mb-5">BGM カタログ</span>
	<h1 class="text-3xl font-bold sm:text-4xl">番組で使える BGM、無料で。</h1>
	<p class="mx-auto mt-4 max-w-2xl text-surface-300">
		{#if total > 0}
			オープニング・トーク用ループ・コーナー転換・エンディングに切り分けた BGM を {total} 曲そろえました。
		{:else}
			オープニング・トーク用ループ・コーナー転換・エンディングに切り分けた BGM を配布しています。
		{/if}
		試聴して、MP3 か WAV でダウンロードできます。会員登録は要りません。
	</p>
</section>

<!-- 利用条件(届いた文言をそのまま出す) -->
<section class="mx-auto max-w-4xl px-6 pb-10" aria-labelledby="bgm-license">
	<div class="rounded-2xl border border-primary-500/40 bg-primary-500/5 p-6">
		<h2 id="bgm-license" class="flex items-center gap-3 text-lg font-bold">
			<span class="h-5 w-1.5 rounded-full bg-primary-500"></span>使うときの決まり
		</h2>
		<ul class="mt-4 space-y-2 text-sm text-surface-200">
			{#each data.license.common as line}
				<li class="flex gap-2"><span class="text-primary-400" aria-hidden="true">✓</span><span>{line}</span></li>
			{/each}
		</ul>
		<p class="mt-4 text-xs text-surface-300">
			曲ごとの注意書きも、各曲のカードに載せています。「AI生成」の印がある曲は、AI で作った曲です。
		</p>
		<p class="mt-2 text-xs text-surface-300">
			試聴とダウンロードは、混み合いを防ぐため、1 時間・1 日あたりの回数に上限があります。
		</p>
	</div>
</section>

<!-- 絞り込み -->
<section class="mx-auto max-w-6xl px-6" aria-label="曲の絞り込み">
	<div class="rounded-2xl border border-surface-800 bg-surface-900/50 p-5">
		<div class="flex flex-col gap-3 sm:flex-row sm:items-center">
			<label class="flex-1">
				<span class="sr-only">曲名やタグで探す</span>
				<input
					class="input w-full"
					type="search"
					placeholder="曲名やタグで探す"
					bind:value={query}
					oninput={() => (shown = PAGE)}
				/>
			</label>
			<label class="flex items-center gap-2 text-sm text-surface-300">
				並び
				<select class="input w-auto" bind:value={sort}>
					<option value="new">新しい順</option>
					<option value="slow">テンポが遅い順</option>
					<option value="fast">テンポが速い順</option>
					<option value="title">曲名順</option>
				</select>
			</label>
		</div>

		{#each groups as g (g.key)}
			{@const values = expanded[g.key] ? g.values : g.values.slice(0, VALUES_SHOWN)}
			<div class="mt-4">
				<p class="mb-2 text-xs font-semibold text-surface-400">{KEY_LABEL[g.key] ?? g.key}</p>
				<div class="flex flex-wrap gap-2">
					{#each values as v (v.value)}
						<button
							type="button"
							class="chip {selected[g.key] === v.value ? 'preset-filled-primary-500' : 'preset-tonal'}"
							aria-pressed={selected[g.key] === v.value}
							aria-label={`${v.value}(${v.count} 曲)`}
							onclick={() => pick(g.key, v.value)}
						>
							{v.value}<span class="opacity-60" aria-hidden="true">{v.count}</span>
						</button>
					{/each}
					{#if g.values.length > VALUES_SHOWN}
						<button
							type="button"
							class="chip preset-tonal text-surface-400"
							onclick={() => (expanded = { ...expanded, [g.key]: !expanded[g.key] })}
						>
							{expanded[g.key] ? 'たたむ' : `ほかの ${g.values.length - VALUES_SHOWN} 件`}
						</button>
					{/if}
				</div>
			</div>
		{/each}

		{#if aiCount > 0}
			<div class="mt-4">
				<p class="mb-2 text-xs font-semibold text-surface-400">作り方</p>
				<div class="flex flex-wrap gap-2">
					{#each [['all', 'すべて'], ['other', 'AI生成を除く'], ['ai', 'AI生成だけ']] as [value, label]}
						<button
							type="button"
							class="chip {aiFilter === value ? 'preset-filled-primary-500' : 'preset-tonal'}"
							aria-pressed={aiFilter === value}
							onclick={() => {
								aiFilter = value as typeof aiFilter;
								shown = PAGE;
							}}>{label}</button
						>
					{/each}
				</div>
			</div>
		{/if}
	</div>

	<div class="mt-6 flex flex-wrap items-baseline gap-x-4 gap-y-1">
		<p class="text-sm text-surface-300" aria-live="polite">
			<span class="text-lg font-bold text-surface-50">{filtered.length}</span> 曲{#if filtering}(全 {total} 曲中){/if}
		</p>
		{#if filtering}
			<button type="button" class="text-sm text-primary-300 underline" onclick={clearFilters}>
				絞り込みを外す
			</button>
		{/if}
	</div>
</section>

<!-- 一覧 -->
<section class="mx-auto max-w-6xl px-6 pt-4 pb-16">
	{#if total === 0}
		<p class="py-16 text-center text-sm text-surface-400">ただいま公開中の曲がありません。しばらくしてから、もう一度ご覧ください。</p>
	{:else if filtered.length === 0}
		<p class="py-16 text-center text-sm text-surface-400">条件に合う曲がありません。絞り込みを外してお試しください。</p>
	{:else}
		<div class="grid gap-4 lg:grid-cols-2">
			{#each visible as t, i (t.id)}
				{@const mainCue = t.cues.mix ? 'mix' : (CUES.find((c) => t.cues[c.cue])?.cue ?? 'mix')}
				<article class="flex flex-col rounded-2xl border border-surface-800 bg-surface-900 p-4 sm:p-5">
					<div class="flex items-start gap-4">
						<button
							type="button"
							class="btn-icon btn-icon-lg preset-filled-primary-500 shrink-0 rounded-full"
							aria-label={`${t.title} を試聴`}
							aria-pressed={playing === `${t.id}:${mainCue}`}
							aria-busy={loading === `${t.id}:${mainCue}`}
							onclick={() => togglePreview(t, mainCue)}
						>
							{#if loading === `${t.id}:${mainCue}`}…{:else if playing === `${t.id}:${mainCue}`}❚❚{:else}▶{/if}
						</button>
						<div class="min-w-0 flex-1">
							<div class="flex flex-wrap items-center gap-2">
								<h3 class="text-base font-bold break-words text-surface-50">{t.title}</h3>
								{#if t.aiGenerated}
									<span class="badge preset-tonal-surface text-xs">AI生成</span>
								{/if}
							</div>
							<p class="mt-1 text-xs text-surface-400">
								{#if t.tempo}テンポ {Math.round(t.tempo)} BPM{/if}{#if t.tempo && lengthOf(t)}・{/if}{#if lengthOf(t)}長さ {lengthOf(t)}{/if}
							</p>
						</div>
					</div>

					{#if tagsOf(t).length}
						<ul class="mt-3 flex flex-wrap gap-1.5" aria-label="タグ">
							{#each tagsOf(t) as g}
								<li class="rounded-full bg-surface-800 px-2.5 py-0.5 text-xs text-surface-300">{g.value}</li>
							{/each}
						</ul>
					{/if}

					{#if t.aiGenerated}
						<!-- AI 生成の注意(既存曲に似ていないことは保証しない)は、他の説明と見分けがつくように枠で囲み、文字を明るくする -->
						<p
							class="mt-3 flex gap-2 rounded-lg border border-warning-500/50 bg-warning-500/10 px-3 py-2 text-xs leading-relaxed text-surface-100"
						>
							<span class="shrink-0 font-bold text-warning-300" aria-hidden="true">!</span>
							<span><span class="font-semibold text-warning-200">AI生成の曲の注意:</span> {data.license.ai}</span>
						</p>
					{:else}
						<p class="mt-3 text-xs leading-relaxed text-surface-300">{data.license.engine}</p>
					{/if}

					<details class="group mt-4 rounded-xl border border-surface-800 bg-surface-950/40">
						<summary class="cursor-pointer list-none px-4 py-3 text-sm font-semibold text-primary-300 select-none">
							<span class="inline-block transition-transform group-open:rotate-90" aria-hidden="true">›</span>
							場面ごとに試聴・ダウンロード
						</summary>
						<ul class="divide-y divide-surface-800 border-t border-surface-800">
							{#each CUES.filter((c) => t.cues[c.cue]) as c (c.cue)}
								{@const info = t.cues[c.cue]}
								{@const k = `${t.id}:${c.cue}`}
								<li class="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3 sm:px-4">
									<button
										type="button"
										class="btn-icon btn-icon-sm preset-tonal-primary shrink-0 rounded-full"
										aria-label={`${t.title} の${c.label}を試聴`}
										aria-pressed={playing === k}
										aria-busy={loading === k}
										onclick={() => togglePreview(t, c.cue)}
									>
										{#if loading === k}…{:else if playing === k}❚❚{:else}▶{/if}
									</button>
									<div class="min-w-[9rem] flex-1">
										<p class="text-sm font-semibold text-surface-100">{c.label}</p>
										<p class="text-xs text-surface-400">
											{c.hint}{#if info?.sec != null}・{fmtSec(info.sec)}{/if}{#if c.cue === 'bed' && info?.loopSec}(ループ {fmtSec(info.loopSec)}){/if}
										</p>
									</div>
									<div class="ml-auto flex gap-2">
										{#each ['mp3', 'wav'] as const as fmt}
											<a
												href={fileHref(t.id, c.cue, fmt)}
												class="btn btn-sm preset-tonal"
												rel="nofollow"
												data-sveltekit-reload
												data-sveltekit-preload-data="off"
												aria-label={`${t.title} の${c.label}を ${fmt.toUpperCase()} でダウンロード`}
												aria-busy={loading === `${k}:${fmt}`}
												onclick={(e) => download(e, t, c.cue, fmt)}
											>
												{loading === `${k}:${fmt}` ? '準備中…' : fmt.toUpperCase()}
											</a>
										{/each}
									</div>
								</li>
							{/each}
						</ul>
					</details>
				</article>

				{#if i === PROMO_AFTER - 1}
					<!-- 自社の宣伝枠(他社の広告は入れない) -->
					<aside class="flex flex-col justify-center rounded-2xl border border-primary-500/40 bg-primary-500/5 p-6">
						<p class="text-xs font-semibold text-primary-300">Humming Studio</p>
						<h3 class="mt-2 text-lg font-bold text-surface-50">話した言葉で、編集する。</h3>
						<p class="mt-2 text-sm text-surface-300">
							収録から文字起こし・編集・配信まで、これ一台で。iPad・iPhone・Mac に対応し、無料ではじめられます。
						</p>
						<div class="mt-4 flex flex-wrap gap-3">
							<a href={STORE} class="btn preset-filled-primary-500">App Store で入手</a>
							<a href="/features" class="btn preset-tonal">機能を見る</a>
						</div>
					</aside>
				{/if}
			{/each}
		</div>

		{#if filtered.length > shown}
			<div class="mt-8 text-center">
				<button type="button" class="btn preset-tonal" onclick={() => (shown += PAGE)}>
					さらに {Math.min(PAGE, filtered.length - shown)} 曲を表示(残り {filtered.length - shown} 曲)
				</button>
			</div>
		{/if}
	{/if}
</section>

<!-- 自社の宣伝枠 -->
<section class="border-y border-surface-800 bg-surface-900/50">
	<div class="mx-auto grid max-w-5xl gap-6 px-6 py-14 md:grid-cols-2">
		<div>
			<h2 class="text-2xl font-bold">番組づくりは Humming Studio で</h2>
			<p class="mt-3 text-surface-300">
				収録から文字起こし・編集・配信まで、これ一台で。文字を消すだけのブロック編集で、話した言葉がそのまま番組になります。App
				Store で正式公開中です。
			</p>
			<div class="mt-6 flex flex-wrap gap-3">
				<a href={STORE} class="btn preset-filled-primary-500 btn-lg">App Store で入手</a>
				<a href="/" class="btn preset-tonal btn-lg">くわしく見る</a>
			</div>
		</div>
		<div class="rounded-2xl border border-surface-700 bg-surface-900 p-6">
			<p class="text-xs font-semibold text-primary-300">ラジオ経済</p>
			<p class="mt-2 text-sm text-surface-300">
				Humming Studio で公開した番組は、当社運営のラジオ経済で紹介・放送されることがあります(番組ごとにいつでも停止できます)。
			</p>
			<a href="https://radio-keizai.com" class="anchor mt-3 inline-block text-sm" target="_blank" rel="noopener"
				>ラジオ経済を見る</a
			>
		</div>
	</div>
</section>

<!-- お知らせ。読み上げの箱(role=status)は常に置き、中の文だけを入れ替える(後から差し込むと読み上げない環境がある) -->
<div class="pointer-events-none fixed inset-x-0 bottom-4 z-50 flex justify-center px-4">
	<div
		class="flex max-w-lg items-start gap-3 rounded-xl px-4 py-3 text-sm text-surface-100 {notice
			? 'pointer-events-auto border border-surface-700 bg-surface-900 shadow-xl'
			: 'sr-only'}"
		role="status"
		aria-live="polite"
	>
		<p class="flex-1">{notice ?? ''}</p>
		{#if notice}
			<button type="button" class="text-surface-400 hover:text-surface-100" aria-label="閉じる" onclick={() => (notice = null)}
				>×</button
			>
		{/if}
	</div>
</div>
