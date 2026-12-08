<script lang="ts">
	// 運営: BGM広場の再生の計測(/admin/bgm)。管理トークン(ADMIN_TOKEN)で GET /api/v1/admin/bgm-stats を読む。
	// トークンはこのタブの間だけ覚える(sessionStorage)。完全視聴の割合・離脱位置の割合は、ここで計算する
	import { onMount } from 'svelte';
	import { CUE_LABELS } from '$lib/bgmPlayer';

	type Row = {
		track: string;
		cue: string | null;
		title: string | null;
		inCatalog: boolean | null;
		plays: number;
		completes: number;
		drops: [number, number, number, number];
	};
	type SortKey = 'plays' | 'rate' | 'd0' | 'title';

	const SS_TOKEN = 'admin-token';
	const DAY_MS = 86_400_000;
	const jst = (t: number) => new Date(t + 9 * 3_600_000).toISOString().slice(0, 10);

	let token = $state('');
	let tokenInput = $state('');
	let from = $state(jst(Date.now() - 29 * DAY_MS));
	let to = $state(jst(Date.now()));
	let byCue = $state(false);
	let rows = $state<Row[]>([]);
	let loading = $state(false);
	let message = $state<string | null>(null);
	let sort = $state<SortKey>('plays');
	let query = $state('');

	const cueName = (c: string | null) => (c ? (CUE_LABELS.find((x) => x.cue === c)?.label ?? c) : '');
	const rate = (r: Row) => (r.plays > 0 ? r.completes / r.plays : 0);
	const dropTotal = (r: Row) => r.drops[0] + r.drops[1] + r.drops[2] + r.drops[3];
	const pct = (n: number, d: number) => (d > 0 ? `${Math.round((n / d) * 100)}%` : '—');

	const shown = $derived.by(() => {
		const q = query.trim().toLowerCase();
		const list = q ? rows.filter((r) => (r.title ?? '').toLowerCase().includes(q) || r.track.toLowerCase().includes(q)) : rows.slice();
		switch (sort) {
			case 'rate':
				return list.sort((a, b) => rate(b) - rate(a) || b.plays - a.plays);
			case 'd0':
				return list.sort((a, b) => b.drops[0] / Math.max(1, b.plays) - a.drops[0] / Math.max(1, a.plays) || b.plays - a.plays);
			case 'title':
				return list.sort((a, b) => (a.title ?? a.track).localeCompare(b.title ?? b.track, 'ja'));
			default:
				return list.sort((a, b) => b.plays - a.plays);
		}
	});
	const totals = $derived(
		rows.reduce(
			(t, r) => ({
				plays: t.plays + r.plays,
				completes: t.completes + r.completes,
				drops: [t.drops[0] + r.drops[0], t.drops[1] + r.drops[1], t.drops[2] + r.drops[2], t.drops[3] + r.drops[3]] as Row['drops']
			}),
			{ plays: 0, completes: 0, drops: [0, 0, 0, 0] as Row['drops'] }
		)
	);

	async function load() {
		if (!token) return;
		loading = true;
		message = null;
		try {
			const qs = new URLSearchParams({ from, to, by: byCue ? 'cue' : 'track' });
			const res = await fetch(`/api/v1/admin/bgm-stats?${qs}`, { headers: { authorization: `Bearer ${token}` } });
			if (res.status === 401) {
				message = 'トークンが違います。';
				token = '';
				sessionStorage.removeItem(SS_TOKEN);
				return;
			}
			if (!res.ok) {
				message = `読み込めませんでした(${res.status})。`;
				return;
			}
			rows = ((await res.json()) as { rows: Row[] }).rows;
		} catch {
			message = '通信できませんでした。';
		} finally {
			loading = false;
		}
	}

	function signIn(e: SubmitEvent) {
		e.preventDefault();
		token = tokenInput.trim();
		tokenInput = '';
		if (token) sessionStorage.setItem(SS_TOKEN, token);
		void load();
	}
	function preset(days: number | null) {
		to = jst(Date.now());
		from = days == null ? '2026-01-01' : jst(Date.now() - (days - 1) * DAY_MS);
		void load();
	}
	function downloadCsv() {
		const head = ['track', 'title', 'cue', 'plays', 'completes', 'completion_rate', 'drop_0_25', 'drop_25_50', 'drop_50_75', 'drop_75_100'];
		const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
		const lines = shown.map((r) =>
			[r.track, esc(r.title ?? ''), r.cue ?? '', r.plays, r.completes, rate(r).toFixed(3), ...r.drops].join(',')
		);
		const blob = new Blob([[head.join(','), ...lines].join('\n')], { type: 'text/csv' });
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = `bgm-stats_${from}_${to}${byCue ? '_cue' : ''}.csv`;
		a.click();
		URL.revokeObjectURL(a.href);
	}

	onMount(() => {
		token = sessionStorage.getItem(SS_TOKEN) ?? '';
		if (token) void load();
	});
</script>

<svelte:head>
	<title>BGM広場の再生の計測 | 運営</title>
	<meta name="robots" content="noindex, nofollow" />
</svelte:head>

<div class="mx-auto max-w-6xl px-6 py-10">
	<h1 class="text-2xl font-bold">BGM広場の再生の計測</h1>
	<p class="mt-2 text-sm text-surface-400">
		再生数は 3 秒以上鳴った再生だけ。完全視聴は最後まで鳴った再生(トーク用ループは 1 周)。離脱位置は、途中で終わった再生を曲の長さに対する位置で 4 つに分けた割合(再生数に対する割合)。日付は日本時間で、サーバーが受け取った日。
	</p>

	{#if !token}
		<form class="mt-6 flex max-w-md gap-2" onsubmit={signIn}>
			<input class="input flex-1" type="password" autocomplete="off" placeholder="管理トークン" bind:value={tokenInput} />
			<button class="btn preset-filled-primary-500" type="submit">開く</button>
		</form>
		{#if message}<p class="mt-3 text-sm text-error-400">{message}</p>{/if}
	{:else}
		<div class="mt-6 flex flex-wrap items-end gap-3 text-sm">
			<label class="flex flex-col gap-1">期間の始め<input class="input" type="date" bind:value={from} /></label>
			<label class="flex flex-col gap-1">期間の終わり<input class="input" type="date" bind:value={to} /></label>
			<button class="btn preset-filled-primary-500" type="button" onclick={load} disabled={loading}>{loading ? '読み込み中…' : '表示'}</button>
			<button class="btn preset-tonal" type="button" onclick={() => preset(7)}>直近 7 日</button>
			<button class="btn preset-tonal" type="button" onclick={() => preset(30)}>直近 30 日</button>
			<button class="btn preset-tonal" type="button" onclick={() => preset(null)}>全期間</button>
			<label class="flex items-center gap-2"
				><input type="checkbox" bind:checked={byCue} onchange={load} />場面ごとに分ける</label
			>
		</div>
		<div class="mt-4 flex flex-wrap items-center gap-3 text-sm">
			<input class="input max-w-xs" type="search" placeholder="曲名・ID で絞る" bind:value={query} />
			<label class="flex items-center gap-2"
				>並び<select class="input w-auto" bind:value={sort}>
					<option value="plays">再生数</option>
					<option value="rate">完全視聴の割合</option>
					<option value="d0">最初の 25% での離脱</option>
					<option value="title">曲名</option>
				</select></label
			>
			<button class="btn preset-tonal" type="button" onclick={downloadCsv} disabled={!shown.length}>CSV</button>
			<button
				class="btn preset-tonal ml-auto"
				type="button"
				onclick={() => {
					token = '';
					rows = [];
					sessionStorage.removeItem(SS_TOKEN);
				}}>トークンを忘れる</button
			>
		</div>
		{#if message}<p class="mt-3 text-sm text-error-400">{message}</p>{/if}

		<p class="mt-4 text-sm text-surface-300">
			{from} 〜 {to}: 再生 {totals.plays.toLocaleString()} 回・完全視聴 {pct(totals.completes, totals.plays)}・離脱 0–25% {pct(
				totals.drops[0],
				totals.plays
			)} / 25–50% {pct(totals.drops[1], totals.plays)} / 50–75% {pct(totals.drops[2], totals.plays)} / 75–100% {pct(
				totals.drops[3],
				totals.plays
			)}(曲 {shown.length} 行)
		</p>

		<div class="mt-3 overflow-x-auto rounded-xl border border-surface-800">
			<table class="w-full text-sm">
				<thead class="bg-surface-900 text-left text-xs text-surface-400">
					<tr>
						<th class="px-3 py-2">曲</th>
						{#if byCue}<th class="px-3 py-2">場面</th>{/if}
						<th class="px-3 py-2 text-right">再生数</th>
						<th class="px-3 py-2 text-right">完全視聴</th>
						<th class="px-3 py-2 text-right">完全視聴の割合</th>
						<th class="px-3 py-2 text-right">離脱 0–25%</th>
						<th class="px-3 py-2 text-right">25–50%</th>
						<th class="px-3 py-2 text-right">50–75%</th>
						<th class="px-3 py-2 text-right">75–100%</th>
					</tr>
				</thead>
				<tbody>
					{#each shown as r (r.track + (r.cue ?? ''))}
						<tr class="border-t border-surface-800">
							<td class="px-3 py-2">
								<span class="font-semibold">{r.title ?? r.track}</span>
								{#if r.inCatalog === false}<span class="ml-1 text-xs text-warning-400">(配布終了)</span>{/if}
								<span class="block text-xs text-surface-500">{r.track}</span>
							</td>
							{#if byCue}<td class="px-3 py-2">{cueName(r.cue)}</td>{/if}
							<td class="px-3 py-2 text-right tabular-nums">{r.plays.toLocaleString()}</td>
							<td class="px-3 py-2 text-right tabular-nums">{r.completes.toLocaleString()}</td>
							<td class="px-3 py-2 text-right tabular-nums">{pct(r.completes, r.plays)}</td>
							{#each r.drops as d, i (i)}
								<td class="px-3 py-2 text-right tabular-nums" title={`${d} 回`}>{pct(d, r.plays)}</td>
							{/each}
						</tr>
					{:else}
						<tr><td class="px-3 py-6 text-center text-surface-400" colspan={byCue ? 9 : 8}>{loading ? '読み込み中…' : 'この期間の記録はありません。'}</td></tr>
					{/each}
				</tbody>
			</table>
		</div>
		<p class="mt-2 text-xs text-surface-500">
			未送信の分(ページを開いたままの人がためている分)は入っていません。完全視聴と離脱の合計は再生数と同じになります。
			{#if rows.some((r) => dropTotal(r) + r.completes !== r.plays)}<span class="text-warning-400">合わない行があります。</span>{/if}
		</p>
	{/if}
</div>
