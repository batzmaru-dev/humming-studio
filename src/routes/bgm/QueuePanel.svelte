<script lang="ts">
	// キューの一覧(プレーヤーの「キュー」ボタンから開く)。Spotify・Apple Music の「次に再生」と同じ並び:
	// 再生中 → キュー(利用者が入れた曲。並べ替え・外す・すべて消す・押すとすぐ鳴らす)→ この後に流れる曲(一覧の並びの続き)。
	// PC 幅はプレーヤーの右上に出す板、スマホ幅は下から出す板。Esc・背景・× で閉じる
	import type { BgmTrack } from '$lib/bgm';
	import { cueLabel } from '$lib/bgmPlayer';
	import { QUEUE_MAX, upcomingFromList } from '$lib/bgmQueue';
	import type { BgmPlayer } from './player.svelte';
	import Icon from './Icon.svelte';

	let {
		player,
		track,
		onclose
	}: {
		player: BgmPlayer;
		track: (id: string) => BgmTrack | undefined;
		onclose: () => void;
	} = $props();

	/** 一覧の続きで見せる曲の数 */
	const UPCOMING_SHOWN = 5;

	const current = $derived(player.track);
	const queued = $derived(player.upNext.map((id, i) => ({ id, i, t: track(id) })));
	const upcoming = $derived(
		upcomingFromList(player.listContext(), UPCOMING_SHOWN)
			.map((id) => track(id))
			.filter((t): t is BgmTrack => !!t)
	);
	let box = $state<HTMLElement | null>(null);

	$effect(() => {
		// 開いたら中の最初のボタンへ(読み上げ・キーボードで続けて操作できるように)
		box?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
	});

	// Esc は板の外にフォーカスがある時(「すべて消す」で押したボタンが消えた後など)にも効かせる。
	// Tab は板の中で回す(開いている間、後ろの一覧へは移らない)
	function onKey(e: KeyboardEvent) {
		if (e.key === 'Escape') {
			e.stopPropagation();
			onclose();
			return;
		}
		if (e.key !== 'Tab' || !box) return;
		const items = [...box.querySelectorAll<HTMLElement>('button:not(:disabled)')];
		if (!items.length) return;
		const first = items[0];
		const last = items[items.length - 1];
		const inside = box.contains(document.activeElement);
		if (!inside || (e.shiftKey && document.activeElement === first)) {
			e.preventDefault();
			(e.shiftKey ? last : first).focus();
		} else if (!e.shiftKey && document.activeElement === last) {
			e.preventDefault();
			first.focus();
		}
	}
	const focusClose = () => queueMicrotask(() => box?.querySelector<HTMLElement>('[data-close]')?.focus());
	/** 外した後は、同じ位置(無ければ 1 つ上)の「外す」ボタンへ。キューが空になったら閉じるボタンへ */
	function remove(i: number) {
		player.removeQueued(i);
		queueMicrotask(() => {
			const n = player.upNext.length;
			const el = n ? box?.querySelector<HTMLElement>(`[data-q="${Math.min(i, n - 1)}"][data-remove]`) : null;
			(el ?? box?.querySelector<HTMLElement>('[data-close]'))?.focus();
		});
	}
	function playNow(i: number) {
		player.playQueued(i);
		focusClose();
	}
	function clearAll() {
		player.clearQueue();
		focusClose();
	}
	/** 並べ替えた後も、同じ曲のボタンにフォーカスを残す */
	function move(from: number, to: number, which: 'up' | 'down') {
		player.moveQueued(from, to);
		queueMicrotask(() => box?.querySelector<HTMLElement>(`[data-q="${to}"][data-move="${which}"]`)?.focus());
	}
</script>

<svelte:window onkeydown={onKey} />
<button type="button" class="q-backdrop" aria-label="キューを閉じる" onclick={onclose}></button>
<div
	bind:this={box}
	class="q-panel rounded-2xl border border-surface-700 bg-surface-900 shadow-2xl"
	role="dialog"
	aria-modal="true"
	tabindex="-1"
	aria-label="キュー"
>
	<div class="flex items-center gap-2 border-b border-surface-800 px-4 py-3">
		<h2 class="text-base font-bold">キュー</h2>
		<span class="text-xs text-surface-400">{queued.length ? `${queued.length} 曲` : ''}</span>
		<button type="button" class="btn-icon ml-auto text-surface-300" aria-label="閉じる" data-close onclick={onclose}><Icon name="close" size={20} /></button>
	</div>
	<div class="q-body space-y-5 overflow-y-auto px-4 py-4">
		<section>
			<h3 class="mb-2 text-xs font-semibold text-surface-400">再生中</h3>
			{#if current}
				<p class="truncate text-sm font-semibold text-primary-300">{current.title}</p>
				<p class="text-xs text-surface-400">{player.cue ? cueLabel(player.cue) : ''}</p>
			{:else}
				<p class="text-sm text-surface-400">まだ何も鳴らしていません。</p>
			{/if}
		</section>

		<section>
			<div class="mb-2 flex items-center gap-2">
				<h3 class="text-xs font-semibold text-surface-400">次に再生</h3>
				{#if queued.length}
					<button type="button" class="ml-auto text-xs text-surface-300 underline hover:text-surface-50" onclick={clearAll}
						>すべて消す</button
					>
				{/if}
			</div>
			{#if queued.length}
				<ol class="space-y-1">
					{#each queued as q (q.i + ':' + q.id)}
						<li class="q-row">
							<button
								type="button"
								class="min-w-0 flex-1 truncate rounded px-1 py-1.5 text-left text-sm hover:bg-surface-800"
								title="すぐ鳴らす"
								aria-label={`${q.t?.title ?? q.id} をすぐ鳴らす`}
								onclick={() => playNow(q.i)}>{q.t?.title ?? '(配布を終えた曲)'}</button
							>
							<button
								type="button"
								class="q-btn"
								data-q={q.i}
								data-move="up"
								aria-label={`${q.t?.title ?? ''} を 1 つ上へ`}
								disabled={q.i === 0}
								onclick={() => move(q.i, q.i - 1, 'up')}><Icon name="up" size={16} /></button
							>
							<button
								type="button"
								class="q-btn"
								data-q={q.i}
								data-move="down"
								aria-label={`${q.t?.title ?? ''} を 1 つ下へ`}
								disabled={q.i === queued.length - 1}
								onclick={() => move(q.i, q.i + 1, 'down')}><Icon name="chevron-down" size={16} /></button
							>
							<button
								type="button"
								class="q-btn"
								data-q={q.i}
								data-remove
								aria-label={`${q.t?.title ?? ''} をキューから外す`}
								onclick={() => remove(q.i)}><Icon name="close" size={16} /></button
							>
						</li>
					{/each}
				</ol>
				{#if queued.length >= QUEUE_MAX}<p class="mt-2 text-xs text-warning-300">キューに入れられるのは {QUEUE_MAX} 曲までです。</p>{/if}
			{:else}
				<p class="text-sm text-surface-400">
					キューは空です。一覧の曲の「…」から「次に再生」「キューに追加」で入れられます。
				</p>
			{/if}
		</section>

		<section>
			<h3 class="mb-1 text-xs font-semibold text-surface-400">この後に流れる曲(一覧の並びから)</h3>
			<p class="mb-2 text-xs text-surface-500">キューの曲を鳴らし終えると、一覧の並び(絞り込み・並び替えの後)の続きを流します。</p>
			{#if upcoming.length}
				<ol class="space-y-1 text-sm text-surface-300">
					{#each upcoming as t (t.id)}
						<li class="truncate px-1 py-1">{t.title}</li>
					{/each}
				</ol>
			{:else}
				<p class="text-sm text-surface-400">一覧の最後の曲です。キューが空になったら止まります。</p>
			{/if}
		</section>
	</div>
</div>

<style>
	.q-backdrop {
		position: fixed;
		inset: 0;
		z-index: 60;
		background: rgb(0 0 0 / 0.45);
	}
	.q-panel {
		position: fixed;
		z-index: 61;
		inset: auto 0 0 0;
		max-height: 85vh;
		display: flex;
		flex-direction: column;
		border-bottom-left-radius: 0;
		border-bottom-right-radius: 0;
	}
	.q-body {
		padding-bottom: calc(1rem + env(safe-area-inset-bottom));
	}
	@media (min-width: 768px) {
		.q-backdrop {
			background: transparent;
		}
		.q-panel {
			inset: auto 1rem 6.5rem auto;
			width: 24rem;
			max-height: min(70vh, 40rem);
			border-radius: 1rem;
		}
	}
	.q-row {
		display: flex;
		align-items: center;
		gap: 0.125rem;
	}
	.q-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-width: 2.25rem;
		min-height: 2.25rem;
		border-radius: 9999px;
		color: var(--color-surface-300);
	}
	.q-btn:hover:not(:disabled) {
		background: var(--color-surface-800);
		color: var(--color-surface-50);
	}
	.q-btn:disabled {
		opacity: 0.3;
	}
</style>
