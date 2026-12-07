<script lang="ts">
	// 画面の下に出続けるプレーヤー(Spotify・Apple Music のウェブ版の「下のバー」と同じ配置)。
	// PC 幅(md 以上): 左に曲名とスター、真ん中に 前へ / 再生 / 次へ とシークバー、右に場面・音量・ダウンロード。
	// スマホ幅: 下に小さなプレーヤー(曲名・スター・再生 / 一時停止・次へ)。曲名を押すと全画面に広がる
	// (下へなぞる・↓ のボタン・Esc で閉じる)。
	import type { BgmCue, BgmLicense, BgmTrack } from '$lib/bgm';
	import { CUE_LABELS, SEEK_STEP_SEC, fmtSec } from '$lib/bgmPlayer';
	import type { BgmPlayer } from './player.svelte';
	import Icon from './Icon.svelte';
	import TrackPanel from './TrackPanel.svelte';

	let {
		player,
		license,
		starsEnabled,
		starred,
		starCount,
		busyKey,
		ontogglestar,
		ondownload,
		onqueue
	}: {
		player: BgmPlayer;
		license: BgmLicense;
		starsEnabled: boolean;
		starred: (id: string) => boolean;
		starCount: (id: string) => number;
		busyKey: string | null;
		ontogglestar: (t: BgmTrack) => void;
		ondownload: (e: MouseEvent, t: BgmTrack, cue: BgmCue, fmt: 'mp3' | 'wav') => void;
		/** キューの一覧を開く */
		onqueue: () => void;
	} = $props();

	const queueLabel = $derived(player.upNext.length ? `キュー(${player.upNext.length} 曲)` : 'キュー');

	const track = $derived(player.track);
	const cueInfo = $derived(CUE_LABELS.find((c) => c.cue === player.cue));
	const wantedLabel = $derived(CUE_LABELS.find((c) => c.cue === player.wantedCue)?.label ?? '');
	/** 選んだ場面が無いので代わりを鳴らしている(「…」で場面だけを鳴らしている時は除く) */
	const substituted = $derived(!!track && !player.adhoc && player.cue !== player.wantedCue);
	/** プレーヤーの場面の切り替えに出す値(「…」で場面だけを鳴らしている間は、鳴っている場面) */
	const shownCue = $derived(player.adhoc && player.cue ? player.cue : player.wantedCue);
	/** つまんで動かしている間の位置(離すまでは音を動かさない) */
	let drag = $state<number | null>(null);
	const shownPos = $derived(drag ?? player.position);
	const max = $derived(player.duration > 0 ? player.duration : 0);
	const pct = $derived(max > 0 ? Math.min(100, (shownPos / max) * 100) : 0);

	let expanded = $state(false);
	/**
	 * ダウンロードの板に出す曲と場面。開いた時の物に固定する(開いている間に曲が次へ進んでも、
	 * 読んでいる利用条件・押そうとしている MP3 / WAV が別の曲に替わらないように)
	 */
	let pinned = $state<{ track: BgmTrack; cue: BgmCue } | null>(null);
	const downloadOpen = $derived(pinned != null);
	let sheetPinned = $state<{ track: BgmTrack; cue: BgmCue } | null>(null);
	let downloadBox = $state<HTMLElement | null>(null);
	let downloadBtn = $state<HTMLButtonElement | null>(null);
	let sheet = $state<HTMLElement | null>(null);
	let sheetClose = $state<HTMLButtonElement | null>(null);
	let expandBtn = $state<HTMLButtonElement | null>(null);
	let volOpen = $state(false);
	let volBox = $state<HTMLElement | null>(null);
	let volBtn = $state<HTMLButtonElement | null>(null);

	function openDownload() {
		pinned = pinned ? null : track && player.cue ? { track, cue: player.cue } : null;
	}
	function toggleSheetDownload() {
		sheetPinned = sheetPinned ? null : track && player.cue ? { track, cue: player.cue } : null;
	}
	/** 板の中身が、いま鳴っている曲・場面と違うか */
	const differs = (p: { track: BgmTrack; cue: BgmCue } | null) => !!p && (p.track.id !== player.currentId || p.cue !== player.cue);

	function collapse() {
		expanded = false;
		sheetPinned = null;
		// 閉じたら、広げたボタンへ戻す
		queueMicrotask(() => expandBtn?.focus());
	}
	/** シークバーの上の ← → は 5 秒ずつ(標準の 0.1 秒刻みは細かすぎる)。Space は再生・一時停止 */
	function onSeekKey(e: KeyboardEvent) {
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
			e.preventDefault();
			player.seekBy(e.key === 'ArrowLeft' ? -SEEK_STEP_SEC : SEEK_STEP_SEC);
		} else if (e.key === ' ' || e.key === 'Spacebar') {
			e.preventDefault();
			player.toggle();
		}
	}
	/** 広げたプレーヤーの中で Tab を回す(後ろの隠れた部品へ移らない) */
	function onSheetKey(e: KeyboardEvent) {
		if (e.key !== 'Tab' || !sheet) return;
		const items = [...sheet.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled])')].filter(
			(el) => el.offsetParent !== null || el === document.activeElement
		);
		if (!items.length) return;
		const first = items[0];
		const last = items[items.length - 1];
		if (e.shiftKey && (document.activeElement === first || !sheet.contains(document.activeElement))) {
			e.preventDefault();
			last.focus();
		} else if (!e.shiftKey && (document.activeElement === last || !sheet.contains(document.activeElement))) {
			e.preventDefault();
			first.focus();
		}
	}

	function onSeekInput(e: Event) {
		drag = Number((e.currentTarget as HTMLInputElement).value);
	}
	function onSeekCommit(e: Event) {
		player.seek(Number((e.currentTarget as HTMLInputElement).value));
		drag = null;
	}

	function onWindowPointerDown(e: PointerEvent) {
		const t = e.target as Node;
		if (volOpen && !volBox?.contains(t) && !volBtn?.contains(t)) volOpen = false;
		if (!downloadOpen) return;
		if (downloadBox?.contains(t) || downloadBtn?.contains(t)) return;
		pinned = null;
	}
	function onWindowKey(e: KeyboardEvent) {
		if (e.key !== 'Escape') return;
		if (volOpen) {
			volOpen = false;
			volBtn?.focus();
		} else if (downloadOpen) {
			pinned = null;
			downloadBtn?.focus();
		} else if (expanded) {
			collapse();
		}
	}

	// 広げた画面を下へなぞって閉じる
	let touchY: number | null = null;
	function onSheetTouchStart(e: TouchEvent) {
		touchY = sheet && sheet.scrollTop <= 0 ? e.touches[0].clientY : null;
	}
	function onSheetTouchEnd(e: TouchEvent) {
		if (touchY != null && e.changedTouches[0].clientY - touchY > 90) collapse();
		touchY = null;
	}

	$effect(() => {
		// 広げている間は、後ろのページを動かさない
		if (!expanded) return;
		const prev = document.body.style.overflow;
		document.body.style.overflow = 'hidden';
		return () => {
			document.body.style.overflow = prev;
		};
	});
	$effect(() => {
		if (downloadOpen) downloadBox?.querySelector<HTMLElement>('a, button')?.focus();
	});
	$effect(() => {
		// 広げたら「閉じる」へフォーカスを移す(読み上げ・キーボードで、後ろの隠れた部品を触らないように)
		if (expanded) sheetClose?.focus();
	});
</script>

<svelte:window onpointerdown={onWindowPointerDown} onkeydown={onWindowKey} />

{#snippet seekBar(id: string)}
	<div class="flex w-full items-center gap-2 text-[11px] text-surface-400 tabular-nums">
		<span class="w-9 text-right">{fmtSec(shownPos) || '0:00'}</span>
		<input
			{id}
			type="range"
			class="seek flex-1"
			min="0"
			max={max || 1}
			step="0.1"
			value={shownPos}
			style="--p: {pct}%"
			disabled={!track || max === 0}
			aria-label="再生位置"
			aria-valuetext={`${fmtSec(shownPos) || '0:00'} / ${fmtSec(max) || '0:00'}`}
			oninput={onSeekInput}
			onchange={onSeekCommit}
			onkeydown={onSeekKey}
		/>
		<span class="w-9">{fmtSec(max) || '0:00'}</span>
	</div>
{/snippet}

{#snippet starButton(size: number)}
	{#if track && starsEnabled}
		<button
			type="button"
			class="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-full px-2 {starred(track.id)
				? 'text-warning-300'
				: 'text-surface-400 hover:text-surface-100'}"
			aria-pressed={starred(track.id)}
			aria-label={starred(track.id) ? `${track.title} のスターを外す` : `${track.title} にスターを付ける`}
			title={starred(track.id) ? 'スターを外す' : 'スターを付ける'}
			onclick={() => ontogglestar(track)}
		>
			<Icon name={starred(track.id) ? 'star-filled' : 'star'} {size} />
			<span class="text-xs tabular-nums">{starCount(track.id) || ''}</span>
		</button>
	{/if}
{/snippet}

{#snippet aiNotice(extra: string)}
	{#if track?.aiGenerated}
		<p class="flex gap-1.5 text-surface-200 {extra}">
			<span class="shrink-0 font-bold text-warning-300" aria-hidden="true">!</span>
			<span><span class="font-semibold text-warning-200">AI生成の曲の注意:</span> {license.ai}</span>
		</p>
	{/if}
{/snippet}

<div
	id="bgm-player"
	class="fixed inset-x-0 bottom-0 z-40 border-t border-surface-800 bg-surface-950/95 backdrop-blur"
	role="region"
	aria-label="プレーヤー"
	tabindex="-1"
	inert={expanded || undefined}
>
	<!-- PC 幅 -->
	<div class="hidden md:block">
		{#if track?.aiGenerated}
			<div class="border-b border-warning-500/30 bg-warning-500/10 px-4 py-1.5">
				{@render aiNotice('mx-auto max-w-6xl text-xs')}
			</div>
		{/if}
		<div class="mx-auto grid max-w-screen-2xl grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_minmax(0,1.2fr)] items-center gap-4 px-4 py-3">
			<!-- 左: 曲名 -->
			<div class="flex min-w-0 items-center gap-3">
				<div class="cover shrink-0" class:on={player.playing && !player.loading} aria-hidden="true">
					<span></span><span></span><span></span>
				</div>
				<div class="min-w-0">
					<p class="truncate text-sm font-semibold text-surface-50">{track?.title ?? '曲を選んでください'}</p>
					<p class="truncate text-xs text-surface-400">
						{#if track}{cueInfo?.label}{#if substituted}(この曲には{wantedLabel}が無いため){/if}{#if track.aiGenerated}・<span
									class="text-warning-200">AI生成</span
								>{/if}{:else}一覧の曲を押すと再生します{/if}
					</p>
				</div>
				{@render starButton(18)}
			</div>

			<!-- 真ん中: 操作とシークバー -->
			<div class="flex min-w-0 flex-col items-center gap-1">
				<div class="flex items-center gap-3">
					<button
						type="button"
						class="btn-icon text-surface-300 hover:text-surface-50"
						aria-label="前の曲(長く聴いていた時は曲の頭へ)"
						title="前の曲(Shift+P)"
						disabled={!track}
						onclick={() => player.prev()}><Icon name="prev" /></button
					>
					<button
						type="button"
						class="btn-icon btn-icon-lg preset-filled-primary-500 rounded-full"
						aria-label={player.playing ? '一時停止' : '再生'}
						title={player.playing ? '一時停止(Space)' : '再生(Space)'}
						onclick={() => player.toggle()}
					>
						{#if player.loading}<span class="spinner" aria-hidden="true"></span>{:else}<Icon
								name={player.playing ? 'pause' : 'play'}
								size={22}
							/>{/if}
					</button>
					<button
						type="button"
						class="btn-icon text-surface-300 hover:text-surface-50"
						aria-label="次の曲"
						title="次の曲(Shift+N)"
						disabled={!track || !player.hasNext()}
						onclick={() => player.next()}><Icon name="next" /></button
					>
				</div>
				{@render seekBar('bgm-seek')}
			</div>

			<!-- 右: 場面・音量・ダウンロード -->
			<div class="relative flex min-w-0 items-center justify-end gap-2">
				<label class="flex shrink-0 items-center gap-1.5">
					<span class="text-[11px] font-semibold text-surface-400">場面</span>
					<select
						class="input h-8 w-auto max-w-[8.5rem] py-0 text-xs"
						value={shownCue}
						onchange={(e) => player.setCue((e.currentTarget as HTMLSelectElement).value as BgmCue)}
						title="場面(フル・オープニング・トーク用ループ・コーナー転換・エンディング)"
					>
						{#each CUE_LABELS as c (c.cue)}
							<option value={c.cue} disabled={!!track && !track.cues[c.cue]}
								>{c.label}{track && !track.cues[c.cue] ? '(この曲には無し)' : ''}</option
							>
						{/each}
					</select>
				</label>
				<!-- 音量(タブレット幅はボタンで開く) -->
				<div class="relative shrink-0 lg:hidden">
					<button
						bind:this={volBtn}
						type="button"
						class="btn-icon btn-icon-sm text-surface-300 hover:text-surface-50"
						aria-label="音量"
						aria-expanded={volOpen}
						title="音量(M で消音)"
						onclick={() => (volOpen = !volOpen)}
						><Icon name={player.muted || player.volume === 0 ? 'muted' : 'volume'} size={18} /></button
					>
					{#if volOpen}
						<div
							bind:this={volBox}
							class="absolute right-0 bottom-full mb-3 flex items-center gap-2 rounded-xl border border-surface-700 bg-surface-900 px-3 py-2 shadow-2xl"
						>
							<button
								type="button"
								class="btn-icon btn-icon-sm text-surface-300 hover:text-surface-50"
								aria-label={player.muted ? '消音を解除' : '消音'}
								onclick={() => player.toggleMute()}
								><Icon name={player.muted || player.volume === 0 ? 'muted' : 'volume'} size={18} /></button
							>
							<input
								type="range"
								class="seek w-32"
								min="0"
								max="1"
								step="0.01"
								value={player.muted ? 0 : player.volume}
								style="--p: {(player.muted ? 0 : player.volume) * 100}%"
								aria-label="音量"
								oninput={(e) => player.setVolume(Number((e.currentTarget as HTMLInputElement).value))}
							/>
						</div>
					{/if}
				</div>
				<div class="hidden shrink-0 items-center gap-1 lg:flex">
					<button
						type="button"
						class="btn-icon btn-icon-sm text-surface-300 hover:text-surface-50"
						aria-label={player.muted ? '消音を解除' : '消音'}
						title="消音(M)"
						onclick={() => player.toggleMute()}
						><Icon name={player.muted || player.volume === 0 ? 'muted' : 'volume'} size={18} /></button
					>
					<input
						type="range"
						class="seek w-20"
						min="0"
						max="1"
						step="0.01"
						value={player.muted ? 0 : player.volume}
						style="--p: {(player.muted ? 0 : player.volume) * 100}%"
						aria-label="音量"
						oninput={(e) => player.setVolume(Number((e.currentTarget as HTMLInputElement).value))}
					/>
				</div>
				<button
					type="button"
					class="btn btn-sm preset-tonal relative shrink-0 gap-1"
					aria-label={queueLabel}
					aria-haspopup="dialog"
					title="キュー(次に再生する曲)"
					onclick={onqueue}
					><Icon name="queue" size={16} /><span class="hidden xl:inline">キュー</span>{#if player.upNext.length}<span
							class="q-count tabular-nums">{player.upNext.length}</span
						>{/if}</button
				>
				<button
					bind:this={downloadBtn}
					type="button"
					class="btn btn-sm preset-tonal shrink-0 gap-1"
					aria-label="ダウンロード"
					aria-expanded={downloadOpen}
					aria-haspopup="dialog"
					disabled={!track}
					title="いま選んでいる場面のファイルをダウンロード"
					onclick={openDownload}><Icon name="download" size={16} /><span class="hidden xl:inline">ダウンロード</span></button
				>
				{#if pinned}
					{@const p = pinned}
					<div
						bind:this={downloadBox}
						class="absolute right-0 bottom-full mb-3 w-[23rem] max-w-[calc(100vw-2rem)] rounded-2xl border border-surface-700 bg-surface-900 p-4 shadow-2xl"
						role="dialog"
						tabindex="-1"
						aria-label={`${p.track.title} をダウンロード`}
					>
						<TrackPanel
							track={p.track}
							{license}
							cues={[p.cue]}
							playingCue={p.cue}
							showPlay={false}
							note={differs(p) ? '開いた時に鳴っていた曲・場面です(いま鳴っている曲とは別)。' : null}
							{busyKey}
							ondownload={(e, cue, fmt) => ondownload(e, p.track, cue, fmt)}
						/>
					</div>
				{/if}
			</div>
		</div>
	</div>

	<!-- スマホ幅: 小さなプレーヤー -->
	<div class="md:hidden">
		<div class="h-0.5 bg-surface-800" aria-hidden="true">
			<div class="h-full bg-primary-500" style="width: {pct}%"></div>
		</div>
		{#if track?.aiGenerated}
			<div class="border-b border-warning-500/30 bg-warning-500/10 px-3 py-1">
				{@render aiNotice('text-[11px] leading-snug')}
			</div>
		{/if}
		<div class="flex items-center gap-1 px-2 py-1.5">
			<button
				bind:this={expandBtn}
				type="button"
				class="flex min-h-12 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-1 text-left"
				aria-label={track
					? `${track.title}(${cueInfo?.label ?? ''}${track.aiGenerated ? '・AI生成' : ''})— プレーヤーを広げる`
					: 'プレーヤーを広げる'}
				aria-expanded={expanded}
				onclick={() => (expanded = true)}
			>
				<div class="cover shrink-0" class:on={player.playing && !player.loading} aria-hidden="true">
					<span></span><span></span><span></span>
				</div>
				<span class="min-w-0">
					<span class="block truncate text-sm font-semibold text-surface-50">{track?.title ?? '曲を選んでください'}</span>
					<span class="block truncate text-xs text-surface-400"
						>{#if track}{cueInfo?.label}{#if track.aiGenerated}・AI生成{/if}{:else}一覧の曲を押すと再生します{/if}</span
					>
				</span>
			</button>
			{@render starButton(20)}
			<button
				type="button"
				class="btn-icon btn-icon-lg shrink-0 text-surface-50"
				aria-label={player.playing ? '一時停止' : '再生'}
				onclick={() => player.toggle()}
			>
				{#if player.loading}<span class="spinner" aria-hidden="true"></span>{:else}<Icon
						name={player.playing ? 'pause' : 'play'}
						size={26}
					/>{/if}
			</button>
			<button
				type="button"
				class="btn-icon btn-icon-lg shrink-0 text-surface-200"
				aria-label="次の曲"
				disabled={!track || !player.hasNext()}
				onclick={() => player.next()}><Icon name="next" size={24} /></button
			>
		</div>
	</div>
</div>

<!-- スマホ幅: 広げたプレーヤー -->
{#if expanded}
	<div
		bind:this={sheet}
		class="sheet fixed inset-0 z-50 overflow-y-auto bg-surface-950 md:hidden"
		role="dialog"
		tabindex="-1"
		aria-modal="true"
		aria-label="プレーヤー"
		ontouchstart={onSheetTouchStart}
		ontouchend={onSheetTouchEnd}
		onkeydown={onSheetKey}
	>
		<div class="mx-auto flex min-h-full max-w-lg flex-col gap-5 px-5 pt-3 pb-10">
			<div class="flex items-center justify-between">
				<button bind:this={sheetClose} type="button" class="btn-icon btn-icon-lg text-surface-200" aria-label="プレーヤーを閉じる" onclick={collapse}
					><Icon name="chevron-down" size={28} /></button
				>
				<p class="text-xs font-semibold text-surface-400">BGM広場</p>
				<span class="w-12"></span>
			</div>

			<div class="cover big mx-auto" class:on={player.playing && !player.loading} aria-hidden="true">
				<span></span><span></span><span></span>
			</div>

			<div class="flex items-start gap-2">
				<div class="min-w-0 flex-1">
					<p class="text-lg font-bold break-words text-surface-50">{track?.title ?? '曲を選んでください'}</p>
					<p class="text-sm text-surface-400">
						{#if track}{cueInfo?.label}{#if substituted}(この曲には{wantedLabel}が無いため){/if}{#if track.aiGenerated}・AI生成{/if}{/if}
					</p>
				</div>
				{@render starButton(24)}
			</div>

			{#if track?.aiGenerated}
				<div class="rounded-xl border border-warning-500/50 bg-warning-500/10 px-3 py-2">
					{@render aiNotice('text-xs leading-relaxed')}
				</div>
			{/if}

			{@render seekBar('bgm-seek-mobile')}

			<div class="flex items-center justify-center gap-6">
				<button type="button" class="btn-icon btn-icon-lg text-surface-200" aria-label="前の曲(長く聴いていた時は曲の頭へ)" disabled={!track} onclick={() => player.prev()}
					><Icon name="prev" size={30} /></button
				>
				<button
					type="button"
					class="btn-icon preset-filled-primary-500 h-16 w-16 rounded-full"
					aria-label={player.playing ? '一時停止' : '再生'}
					onclick={() => player.toggle()}
				>
					{#if player.loading}<span class="spinner" aria-hidden="true"></span>{:else}<Icon
							name={player.playing ? 'pause' : 'play'}
							size={30}
						/>{/if}
				</button>
				<button
					type="button"
					class="btn-icon btn-icon-lg text-surface-200"
					aria-label="次の曲"
					disabled={!track || !player.hasNext()}
					onclick={() => player.next()}><Icon name="next" size={30} /></button
				>
			</div>

			<div>
				<p class="mb-2 text-xs font-semibold text-surface-400">場面</p>
				<div class="grid grid-cols-3 gap-2" role="group" aria-label="場面">
					{#each CUE_LABELS as c (c.cue)}
						{@const has = !track || !!track.cues[c.cue]}
						<button
							type="button"
							class="btn btn-sm min-h-11 {shownCue === c.cue ? 'preset-filled-primary-500' : 'preset-tonal'}"
							aria-pressed={shownCue === c.cue}
							disabled={!has}
							title={has ? c.hint : 'この曲には無い場面です'}
							onclick={() => player.setCue(c.cue)}>{c.label}</button
						>
					{/each}
				</div>
			</div>

			<button type="button" class="btn preset-tonal min-h-11 w-full justify-between" aria-haspopup="dialog" onclick={onqueue}>
				<span class="inline-flex items-center gap-2"><Icon name="queue" size={18} />キュー(次に再生する曲)</span>
				<span class="text-sm text-surface-400 tabular-nums">{player.upNext.length ? `${player.upNext.length} 曲` : '空'}</span>
			</button>

			{#if track && player.cue}
				<div>
					<!-- 押した時の曲・場面で固定して開く(読んでいる間に次の曲へ進んでも、中身を替えない) -->
					<button
						type="button"
						class="btn preset-tonal min-h-11 w-full justify-between"
						aria-expanded={sheetPinned != null}
						onclick={toggleSheetDownload}
					>
						<span class="inline-flex items-center gap-2"><Icon name="download" size={18} />ダウンロード(利用条件を確認)</span>
						<span class="text-surface-400 transition-transform {sheetPinned ? 'rotate-180' : ''}" aria-hidden="true"
							><Icon name="chevron-down" size={18} /></span
						>
					</button>
					{#if sheetPinned}
						{@const p = sheetPinned}
						<div class="mt-3">
							<TrackPanel
								track={p.track}
								{license}
								cues={[p.cue]}
								playingCue={p.cue}
								showPlay={false}
								note={differs(p) ? '開いた時に鳴っていた曲・場面です(いま鳴っている曲とは別)。' : null}
								{busyKey}
								ondownload={(e, cue, fmt) => ondownload(e, p.track, cue, fmt)}
							/>
						</div>
					{/if}
				</div>
			{/if}
		</div>
	</div>
{/if}

<style>
	/* iPhone の下のホームバーに重ならないように */
	#bgm-player {
		padding-bottom: env(safe-area-inset-bottom);
	}
	/* シークバー・音量のつまみ。サイトの主色で、聴いた分だけ塗る */
	.seek {
		appearance: none;
		-webkit-appearance: none;
		height: 1rem;
		background: transparent;
		cursor: pointer;
	}
	.seek:disabled {
		cursor: default;
		opacity: 0.5;
	}
	.seek::-webkit-slider-runnable-track {
		height: 4px;
		border-radius: 9999px;
		background: linear-gradient(
			to right,
			var(--color-primary-400) var(--p, 0%),
			var(--color-surface-700) var(--p, 0%)
		);
	}
	.seek::-moz-range-track {
		height: 4px;
		border-radius: 9999px;
		background: var(--color-surface-700);
	}
	.seek::-moz-range-progress {
		height: 4px;
		border-radius: 9999px;
		background: var(--color-primary-400);
	}
	.seek::-webkit-slider-thumb {
		-webkit-appearance: none;
		width: 12px;
		height: 12px;
		margin-top: -4px;
		border-radius: 9999px;
		background: var(--color-surface-50);
		opacity: 0;
		transition: opacity 0.15s;
	}
	.seek::-moz-range-thumb {
		width: 12px;
		height: 12px;
		border: 0;
		border-radius: 9999px;
		background: var(--color-surface-50);
	}
	.seek:hover::-webkit-slider-thumb,
	.seek:focus-visible::-webkit-slider-thumb,
	.seek:active::-webkit-slider-thumb {
		opacity: 1;
	}
	@media (hover: none) {
		.seek {
			height: 1.75rem;
		}
		.seek::-webkit-slider-thumb {
			opacity: 1;
			width: 16px;
			height: 16px;
			margin-top: -6px;
		}
	}

	/* 曲の印(ジャケットの代わり)。鳴っている間だけ棒が動く */
	.cover {
		display: flex;
		align-items: flex-end;
		justify-content: center;
		gap: 3px;
		width: 2.75rem;
		height: 2.75rem;
		padding: 0.7rem 0.6rem;
		border-radius: 0.5rem;
		background: linear-gradient(135deg, var(--color-primary-800), var(--color-surface-800));
	}
	.cover.big {
		width: min(60vw, 14rem);
		height: min(60vw, 14rem);
		padding: 3.5rem 3rem;
		gap: 10px;
		border-radius: 1rem;
	}
	.cover span {
		flex: 1;
		height: 35%;
		border-radius: 2px;
		background: var(--color-primary-300);
	}
	.cover.on span {
		animation: eq 0.9s ease-in-out infinite alternate;
	}
	.cover.on span:nth-child(2) {
		animation-delay: -0.3s;
	}
	.cover.on span:nth-child(3) {
		animation-delay: -0.6s;
	}
	@keyframes eq {
		from {
			height: 25%;
		}
		to {
			height: 100%;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.cover.on span {
			animation: none;
			height: 70%;
		}
	}
	.spinner {
		width: 1.25rem;
		height: 1.25rem;
		border-radius: 9999px;
		border: 2px solid currentColor;
		border-right-color: transparent;
		animation: spin 0.8s linear infinite;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
	.sheet {
		animation: up 0.2s ease-out;
	}
	@keyframes up {
		from {
			transform: translateY(8%);
			opacity: 0;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.sheet {
			animation: none;
		}
	}
	.q-count {
		min-width: 1.25rem;
		border-radius: 9999px;
		background: var(--color-primary-500);
		color: var(--color-surface-950);
		padding: 0 0.3rem;
		font-size: 0.7rem;
		font-weight: 700;
		line-height: 1.25rem;
	}
</style>
