<script lang="ts">
	// BGM広場の操作アイコン(文字の ▶ ❚❚ は書体で形と幅が変わるので、SVG にそろえる)。
	// 形は IconSprite.svelte(ページに 1 回だけ置く)にあり、ここは <use> で指すだけ
	type IconName =
		| 'play'
		| 'pause'
		| 'next'
		| 'prev'
		| 'star'
		| 'star-filled'
		| 'more'
		| 'download'
		| 'volume'
		| 'muted'
		| 'chevron-down'
		| 'close'
		| 'queue'
		| 'play-next'
		| 'queue-add'
		| 'up';
	let { name, size = 20, class: cls = '' }: { name: IconName; size?: number; class?: string } = $props();
</script>

<svg width={size} height={size} aria-hidden="true" focusable="false" class={cls}><use href="#bgm-i-{name}" /></svg>
