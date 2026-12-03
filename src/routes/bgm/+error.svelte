<script lang="ts">
	import { page } from '$app/state';
	import { BGM_UNCONFIGURED_MESSAGE } from '$lib/bgm';

	const STORE = 'https://apps.apple.com/jp/app/humming-studio/id6790151668';
	// 503 は 2 通り: 秘密が未設定(公開前の準備中)と、ポータルにつながらない(一時的)。
	// 準備中は読み込み直しても変わらないので、「もう一度読み込む」を出さない
	const preparing = $derived(page.status === 503 && page.error?.message === BGM_UNCONFIGURED_MESSAGE);
	const unavailable = $derived(page.status === 503 && !preparing);
</script>

<svelte:head>
	<title>BGM カタログ - Humming Studio</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<section class="mx-auto max-w-2xl px-6 py-20 text-center">
	<span class="badge preset-outlined-primary-500 mb-5">BGM カタログ</span>
	<h1 class="text-2xl font-bold sm:text-3xl">
		{preparing
			? 'BGM カタログは準備中です'
			: unavailable
				? 'BGM カタログにつながりませんでした'
				: 'ページを表示できませんでした'}
	</h1>
	<p class="mx-auto mt-4 max-w-xl text-surface-300">
		{page.error?.message ?? 'しばらくしてから、もう一度お試しください。'}
	</p>
	<div class="mt-8 flex flex-wrap justify-center gap-3">
		{#if !preparing}
			<a href="/bgm" class="btn preset-filled-primary-500" data-sveltekit-reload>もう一度読み込む</a>
		{/if}
		<a href="/" class="btn {preparing ? 'preset-filled-primary-500' : 'preset-tonal'}">トップに戻る</a>
	</div>
</section>

<section class="border-t border-surface-800">
	<div class="mx-auto max-w-3xl px-6 py-14 text-center">
		<h2 class="text-xl font-bold">Humming Studio</h2>
		<p class="mt-3 text-surface-300">
			収録から文字起こし・編集・配信まで、これ一台で。App Store で正式公開中です。
		</p>
		<a href={STORE} class="btn preset-filled-primary-500 mt-6">App Store で入手</a>
	</div>
</section>
