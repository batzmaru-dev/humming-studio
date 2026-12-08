<script lang="ts">
	// 1 曲の「場面ごとの試聴・ダウンロード」と、その前に必ず読む利用条件。
	// 行の「…」(その他の操作)と、プレーヤーのダウンロードの両方で使う。
	// 利用条件と AI 生成の注意は、ポータルの API から届いた文をそのまま出す(手で書き写さない)
	import type { BgmCue, BgmLicense, BgmTrack } from '$lib/bgm';
	import { CUE_LABELS, fmtSec } from '$lib/bgmPlayer';
	import { fileHref } from './player.svelte';
	import Icon from './Icon.svelte';

	let {
		track,
		license,
		cues,
		playingCue = null,
		soundingCue = null,
		busyKey = null,
		showPlay = true,
		note = null,
		onplay,
		ondownload
	}: {
		track: BgmTrack;
		license: BgmLicense;
		/** 出す場面(プレーヤーからは、いま選んでいる場面だけ) */
		cues: BgmCue[];
		/** この曲で選ばれている(鳴っている・止めている)場面 */
		playingCue?: BgmCue | null;
		/** この曲で、いま音が出ている場面(▶ を ❚❚ にする) */
		soundingCue?: BgmCue | null;
		busyKey?: string | null;
		showPlay?: boolean;
		/** 上に添える一言(プレーヤーのダウンロードの板が、いま鳴っている曲と別の時など) */
		note?: string | null;
		onplay?: (cue: BgmCue) => void;
		ondownload: (e: MouseEvent, cue: BgmCue, fmt: 'mp3' | 'wav') => void;
	} = $props();

	const rows = $derived(CUE_LABELS.filter((c) => cues.includes(c.cue) && track.cues[c.cue]));
</script>

<div class="space-y-3 text-sm">
	<div class="flex flex-wrap items-center gap-2">
		<p class="font-bold break-words text-surface-50">{track.title}</p>
		{#if track.aiGenerated}<span class="badge preset-tonal-surface text-xs">AI生成</span>{/if}
	</div>
	{#if note}<p class="text-xs text-warning-200">{note}</p>{/if}

	<div class="rounded-xl border border-primary-500/40 bg-primary-500/5 px-3 py-2.5">
		<p class="text-xs font-semibold text-primary-300">使うときの決まり</p>
		<ul class="mt-1.5 space-y-1 text-xs leading-relaxed text-surface-200">
			{#each license.common as line}
				<li class="flex gap-1.5"><span class="text-primary-400" aria-hidden="true">✓</span><span>{line}</span></li>
			{/each}
		</ul>
	</div>
	{#if track.aiGenerated}
		<p
			class="flex gap-2 rounded-xl border border-warning-500/50 bg-warning-500/10 px-3 py-2 text-xs leading-relaxed text-surface-100"
		>
			<span class="shrink-0 font-bold text-warning-300" aria-hidden="true">!</span>
			<span><span class="font-semibold text-warning-200">AI生成の曲の注意:</span> {license.ai}</span>
		</p>
	{:else}
		<p class="text-xs leading-relaxed text-surface-300">{license.engine}</p>
	{/if}

	<ul class="divide-y divide-surface-800 rounded-xl border border-surface-800">
		{#each rows as c (c.cue)}
			{@const info = track.cues[c.cue]}
			{@const k = `${track.id}:${c.cue}`}
			<li class="flex items-center gap-2 px-2.5 py-2">
				{#if showPlay && onplay}
					<button
						type="button"
						class="cue-play btn-icon btn-icon-sm shrink-0 rounded-full {playingCue === c.cue
							? 'preset-filled-primary-500'
							: 'preset-tonal-primary'}"
						aria-label={soundingCue === c.cue ? `${track.title} の${c.label}を一時停止` : `${track.title} の${c.label}を再生`}
						onclick={() => onplay(c.cue)}
					>
						<Icon name={soundingCue === c.cue ? 'pause' : 'play'} size={14} />
					</button>
				{/if}
				<div class="min-w-0 flex-1">
					<p class="font-semibold {playingCue === c.cue ? 'text-primary-300' : 'text-surface-100'}">{c.label}</p>
					<p class="text-xs text-surface-400">
						{c.hint}{#if info?.sec != null}・{fmtSec(info.sec)}{/if}{#if c.cue === 'bed' && info?.loopSec}(ループ {fmtSec(
								info.loopSec
							)}){/if}
					</p>
				</div>
				<div class="flex shrink-0 gap-3 sm:gap-1.5">
					{#each ['mp3', 'wav'] as const as fmt}
						<a
							href={fileHref(track.id, c.cue, fmt)}
							class="dl btn btn-sm preset-tonal gap-1 px-2.5"
							rel="nofollow"
							data-sveltekit-reload
							data-sveltekit-preload-data="off"
							aria-label={`${track.title} の${c.label}を ${fmt.toUpperCase()} でダウンロード`}
							aria-busy={busyKey === `${k}:${fmt}`}
							onclick={(e) => ondownload(e, c.cue, fmt)}
						>
							{#if busyKey === `${k}:${fmt}`}準備中…{:else}<Icon name="download" size={14} />{fmt.toUpperCase()}{/if}
						</a>
					{/each}
				</div>
			</li>
		{/each}
	</ul>
</div>

<style>
	/* スマホ幅は指で押す大きさ(44px)にする。MP3 と WAV の押し間違いを防ぐため、間も空ける */
	@media (max-width: 639px) {
		.cue-play {
			box-sizing: border-box;
			width: 2.75rem;
			height: 2.75rem;
			padding: 0;
		}
		.dl {
			min-height: 2.75rem;
			padding-inline: 0.7rem;
		}
	}
</style>
