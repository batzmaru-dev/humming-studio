<script lang="ts">
	import '../app.css';
	import { injectAnalytics } from '@vercel/analytics/sveltekit';
	import { page } from '$app/state';
	let { children } = $props();

	// Vercel Web Analytics(訪問数・ページ別・参照元などをダッシュボードで集計)
	injectAnalytics();

	// トップ & 媒体専用LP(/keizai)は独自の自前ヘッダー/フッターを使うため、
	// 共通のダークなヘッダー/フッターはこれらでは出さない。他ページは従来どおり。
	const ownChrome = $derived(
		['/', '/keizai'].includes(page.url.pathname)
	);
</script>

<div class="flex min-h-screen flex-col">
	{#if !ownChrome}
	<header
		class="sticky top-0 z-50 border-b border-surface-800 bg-surface-950/80 backdrop-blur"
	>
		<nav class="mx-auto flex max-w-6xl items-center gap-3 px-6 py-3">
			<a
				href="/"
				class="flex shrink-0 items-center gap-2 font-bold whitespace-nowrap text-surface-50"
			>
				<img src="/podblock-icon.png" alt="" class="h-7 w-7 rounded-md" />
				Humming Studio
			</a>
			<!--
				リンクは折り返さない(幅 640〜760px で「機能」「お知らせ」が 1 文字ずつ縦に割れていた)。
				入りきらない幅では、フッターにもある利用規約・プライバシー・削除対応から先に隠す。
				この 3 つは lg(1024px)から出す。md(768px)で出すと、ロゴ・ボタンと合わせて 838px になり横にはみ出す
			-->
			<div class="ml-auto flex items-center gap-4 text-sm whitespace-nowrap sm:gap-5">
				<a href="/features" class="hidden text-surface-300 hover:text-surface-50 sm:inline">機能</a>
				<a href="/bgm" class="hidden text-surface-300 hover:text-surface-50 sm:inline">BGM広場</a>
				<a href="/news" class="hidden text-surface-300 hover:text-surface-50 sm:inline">お知らせ</a>
				<a href="/terms" class="hidden text-surface-300 hover:text-surface-50 lg:inline">利用規約</a>
				<a href="/privacy" class="hidden text-surface-300 hover:text-surface-50 lg:inline"
					>プライバシー</a
				>
				<a href="/takedown" class="hidden text-surface-300 hover:text-surface-50 lg:inline"
					>削除対応</a
				>
				<a
					href="https://apps.apple.com/jp/app/humming-studio/id6790151668"
					class="btn preset-filled-primary-500 btn-sm shrink-0 whitespace-nowrap"
					>App Store で入手</a
				>
			</div>
		</nav>
	</header>
	{/if}

	<main class="flex-1">
		{@render children()}
	</main>

	{#if !ownChrome}
	<footer class="border-t border-surface-800">
		<div
			class="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-2 px-6 py-8 text-sm text-surface-400"
		>
			<span
				>運営: <a href="https://tsunagu-hito.com" class="anchor">合同会社ツナギビト</a></span
			>
			<a href="/features" class="hover:text-surface-200">機能</a>
			<a href="/bgm" class="hover:text-surface-200">BGM広場</a>
			<a href="/news" class="hover:text-surface-200">お知らせ</a>
			<a href="/terms" class="hover:text-surface-200">利用規約</a>
			<a href="/privacy" class="hover:text-surface-200">プライバシーポリシー</a>
			<a href="/takedown" class="hover:text-surface-200">削除対応(権利者の方へ)</a>
			<a href="/tokushoho" class="hover:text-surface-200">特定商取引法に基づく表記</a>
			<span class="ml-auto">© 2026 tsunagibito LLC</span>
		</div>
	</footer>
	{/if}
</div>
