<script lang="ts">
	// BGM広場(/bgm)。番組用 BGM の無料配布を、音楽アプリ(Spotify・Apple Music のウェブ版)と同じ作法で聴けるページ。
	// - 主役は曲の一覧(行)。行を押すとその曲が鳴り、画面の下のプレーヤーが出続ける
	// - 曲が終わったら、キューに曲があればその先頭へ。空なら、いま見えている並び(絞り込み・並び替えの後)の次の曲へ。
	//   キューは行の「…」の「次に再生」「キューに追加」で入れ、プレーヤーの「キュー」で並べ替え・外す(この端末が覚える)
	// - 再生の計測(再生数・完全視聴・離脱位置)は、ブラウザでためてページを離れる時などにまとめて送る(statsReporter.ts)
	// - 操作(ダウンロード・スター・キュー・絞り込みなど)は Vercel Web Analytics へ送る($lib/bgmUsage.ts)
	// - スターは誰でも付けられる(サインイン不要・1 人 1 曲 1 つ。数えるのはサーバー、自分が付けた曲はこの端末が覚える)
	// - 試聴・ダウンロードは押した時だけ /bgm/file から期限つき URL をもらう(最初の表示では音声を読み込まない)
	// コメントは今回は作らない(誰が書けるか・公開前に確認するかを確認中)。足す時は、行の「…」の中と
	// プレーヤーの右側(ダウンロードの隣)に入口を置く想定(hiroba-impl.md に案)
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import type { BgmCue, BgmTrack } from '$lib/bgm';
	import {
		CUE_LABELS,
		DEFAULT_SORT,
		HIDDEN_TAG_KEYS,
		SEEK_STEP_SEC,
		SORT_OPTIONS,
		canAutoMore,
		filterTracks,
		fmtSec,
		isFiltering,
		keyAction,
		LIST_STEP,
		lengthOf,
		listKey,
		mainTags,
		moreRows,
		rowsToRender,
		sortTracks,
		syncListWindow,
		type ListWindow,
		type SortKey,
		type TrackFilter
	} from '$lib/bgmPlayer';
	import { LS_QUEUE, sanitizeQueue } from '$lib/bgmQueue';
	import { sendUsage, usage } from '$lib/bgmUsage';
	import { BgmPlayer, FileLinkError, fileLink } from './player.svelte';
	import { StatsReporter } from './statsReporter';
	import QueuePanel from './QueuePanel.svelte';
	import Icon from './Icon.svelte';
	import IconSprite from './IconSprite.svelte';
	import PlayerBar from './PlayerBar.svelte';
	import TrackPanel from './TrackPanel.svelte';

	let { data } = $props();

	const STORE = 'https://apps.apple.com/jp/app/humming-studio/id6790151668';
	const NAME = 'BGM広場';
	const TITLE = 'BGM広場 - 番組で使える無料 BGM | Humming Studio';
	const CANONICAL = 'https://humming-studio.com/bgm';
	const OG_IMAGE = 'https://humming-studio.com/default-cover.png';

	// 絞り込みに使うタグの種類。並びは雰囲気 → 用途 → それ以外(届いたタグから作る)
	const KEY_ORDER = ['雰囲気', '用途', 'ジャンル'];
	// 見出しの言い換え。「用途: オープニング」は「使いどころ」の意味で、どの曲にもあるオープニングの
	// ファイル(プレーヤーの「場面」)とは別。「用途」のままだと、絞ると曲が減るのに「ファイルが無い」と読めてしまう。
	// 「場面」はプレーヤーの切り替え(フル・オープニング…)だけに使い、ここでは使わない
	const KEY_LABEL: Record<string, string> = { 用途: '使いどころ' };
	/** 1 つの種類で最初に見せる値の数(多い時は「ほかの N 件」で開く) */
	const VALUES_SHOWN = 10;

	// この端末で覚えておく物(localStorage)。どれも無くてもページは動く
	const LS_STARS = 'bgm-hiroba:stars';
	const LS_COUNTS = 'bgm-hiroba:star-counts';
	const LS_VOLUME = 'bgm-hiroba:volume';

	const tracks = $derived(data.tracks as BgmTrack[]);
	const total = $derived(tracks.length);
	const byId = $derived(new Map(tracks.map((t) => [t.id, t])));
	const starsEnabled = $derived(data.stars != null);
	/** 「よく聴かれている順」を出すか。直近 30 日の再生数を読めて、1 曲でも記録がある時だけ(記録が無いうちは標準の並びと同じになるため) */
	const playsEnabled = $derived(data.plays != null && Object.keys(data.plays.counts).length > 0);
	const description = $derived(
		`ポッドキャスト・ラジオ・動画に使える BGM を${total > 0 ? ` ${total} 曲、` : ''}無料で配布しています。聴きながら選んで、オープニング・トーク用ループ・コーナー転換・エンディングを MP3 / WAV でダウンロードできます。商用利用可・クレジット表記は任意。`
	);

	const groups = $derived.by(() => {
		const byKey = new Map<string, Map<string, number>>();
		for (const t of tracks) {
			for (const g of t.tags) {
				if (HIDDEN_TAG_KEYS.has(g.key)) continue;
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

	// --- スター ---

	// svelte-ignore state_referenced_locally
	let counts = $state<Record<string, number>>({ ...(data.stars?.counts ?? {}) });
	const mine = new SvelteSet<string>();
	const starBusy = new Set<string>();
	/** この端末が覚えている「自分が付けた曲」を読み終えたか。読む前は ☆/★ を出さない(読み込み直後に ☆ → ★ と替わらないように) */
	let ready = $state(false);

	function starCount(id: string): number {
		return Math.max(counts[id] ?? 0, mine.has(id) ? 1 : 0);
	}
	function saveMine() {
		try {
			localStorage.setItem(LS_STARS, JSON.stringify([...mine]));
		} catch {
			/* 保存できない環境(プライベートブラウズ等)では、この表示の間だけ覚える */
		}
	}
	/** 自分の操作の後の数。at はサーバーの時刻(ページの数の時刻 data.stars.at と比べる。端末の時計は使わない) */
	function saveCount(id: string, n: number, at: number) {
		try {
			const all = JSON.parse(localStorage.getItem(LS_COUNTS) ?? '{}') as Record<string, { n: number; at: number }>;
			all[id] = { n, at };
			// 古い物(1 日より前)は捨てる
			for (const [k, v] of Object.entries(all)) if (at - v.at > 86_400_000) delete all[k];
			localStorage.setItem(LS_COUNTS, JSON.stringify(all));
		} catch {
			/* 同上 */
		}
	}

	async function toggleStar(t: BgmTrack) {
		if (!starsEnabled || starBusy.has(t.id)) return;
		const on = !mine.has(t.id);
		const before = counts[t.id] ?? 0;
		starBusy.add(t.id);
		// 押したらすぐ画面に出す(失敗したら戻す)
		if (on) mine.add(t.id);
		else mine.delete(t.id);
		counts[t.id] = Math.max(0, before + (on ? 1 : -1));
		saveMine();
		try {
			const res = await fetch('/bgm/star', {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: JSON.stringify({ track: t.id, on })
			});
			const body = (await res.json().catch(() => null)) as {
				count?: number;
				starred?: boolean;
				changed?: boolean;
				at?: number;
				reason?: 'line' | 'net';
				message?: string;
			} | null;
			if (!res.ok || typeof body?.count !== 'number') throw new FileLinkError(body?.message ?? 'スターを付けられませんでした。');
			// 画面の ★ は、サーバーが返した「このブラウザの分が付いているか」に合わせる
			if (body.starred) mine.add(t.id);
			else mine.delete(t.id);
			saveMine();
			counts[t.id] = body.count;
			if (body.changed) sendUsage(usage.star(t, on));
			saveCount(t.id, body.count, typeof body.at === 'number' ? body.at : (data.stars?.at ?? 0));
			if (on && !body.starred) {
				showNotice(
					body.reason === 'line'
						? '同じ回線(家族・職場・同じ携帯回線など)から、この曲にはもうスターが付いています。数は 1 人分として数えています。'
						: '同じネットワークから、この曲に付けられるスターの数の上限に達しています。'
				);
			} else if (!on && !body.changed) {
				showNotice('このブラウザで付けたスターが見つからなかったため、数は変わりませんでした(付けた時のブラウザから外せます)。');
			}
		} catch (e) {
			if (on) mine.delete(t.id);
			else mine.add(t.id);
			counts[t.id] = before;
			saveMine();
			showNotice(e instanceof FileLinkError ? e.message : '通信できませんでした。接続を確かめて、もう一度お試しください。');
		} finally {
			starBusy.delete(t.id);
		}
	}

	// --- 並びと絞り込み ---

	let selected = $state<Record<string, string>>({});
	let expandedKeys = $state<Record<string, boolean>>({});
	/** タグ・作り方の絞り込みの欄を開いているか(最初は畳んで、一覧を早く見せる) */
	let filtersOpen = $state(false);
	let aiFilter = $state<'all' | 'ai' | 'other'>('all');
	let query = $state('');
	let starredOnly = $state(false);
	let sort = $state<SortKey>(DEFAULT_SORT);
	/** 「スターの多い順」「よく聴かれている順」は選んだ時点の数で並べる(押すたびに並びが動かないように) */
	let sortCounts = $state<Record<string, number>>({});

	/**
	 * 絞り込みに使う検索語。入力のたびに全曲を絞り直すと、日本語入力の変換中に引っかかることがあるので、
	 * 打ち終わってから SEARCH_DEBOUNCE_MS 後に当てる(消した時はすぐ)
	 */
	const SEARCH_DEBOUNCE_MS = 120;
	let appliedQuery = $state('');
	$effect(() => {
		const q = query;
		if (q.trim() === '') {
			appliedQuery = '';
			return;
		}
		const timer = setTimeout(() => (appliedQuery = q), SEARCH_DEBOUNCE_MS);
		return () => clearTimeout(timer);
	});
	const filter: TrackFilter = $derived({ query: appliedQuery, selected, ai: aiFilter, starredOnly, starred: mine });
	const ordered = $derived(sortTracks(tracks, sort, sortCounts));
	const visible = $derived(filterTracks(ordered, filter));
	const filtering = $derived(isFiltering(filter));
	/** 選んでいるタグ(畳んでいる時に、外せる印として見せる) */
	const picked = $derived(Object.entries(selected).filter(([, v]) => v));
	const pickedCount = $derived(picked.length + (aiFilter !== 'all' ? 1 : 0));

	// --- 一覧を少しずつ描く ---
	// 全曲(2,000 曲超)を一度に描くと重いので、visible の先頭 LIST_STEP 曲だけを描き、下の目印が画面に
	// 近づいたら(またはボタンで)足す。描くのは行だけで、件数・行の番号・再生の並び(queue)は visible の全件のまま。
	// 足した数は「どの条件の時の数か」と一緒に持ち、条件が変わったら(鍵が違えば)LIST_STEP に戻す。
	// $effect で戻すと、一度大きい数のまま描いてから減らすことになるので、$derived で決める
	const currentListKey = $derived(listKey(filter, sort));
	let listWindow = $state<ListWindow | null>(null);
	const rendered = $derived(rowsToRender(visible.length, listWindow, currentListKey));
	const rows = $derived(visible.slice(0, rendered));
	const restCount = $derived(visible.length - rendered);
	$effect.pre(() => {
		// 条件が変わったら、足した数を捨てる(描く数は上の $derived ですでに LIST_STEP になっている。
		// ここで捨てないと、条件を元に戻した時に前の数がよみがえる)
		const next = syncListWindow(listWindow, currentListKey);
		if (next !== listWindow) listWindow = next;
	});
	/** 一覧の下の目印(画面に近づいたら足す) */
	let moreEl = $state<HTMLElement | null>(null);
	let listEl = $state<HTMLElement | null>(null);
	/** 目印が画面の下 1,000px 手前の範囲に入っているか(IntersectionObserver が知らせる) */
	let nearEnd = $state(false);
	/** 目印の中のボタンにフォーカスが出入りした(下の自動で足す処理を見直すきっかけ。本当に乗っているかは都度確かめる) */
	let moreFocusTick = $state(0);

	function showMore() {
		if (rendered >= visible.length) return;
		listWindow = { key: currentListKey, count: moreRows(rendered, visible.length) };
	}
	/** ボタンで足した時。キーボードで押した時は、新しく出た最初の行の曲名へ移る(ボタンが下へ動いて見失わないように) */
	async function onMoreClick(e: MouseEvent) {
		const first = rendered;
		const byKeyboard = e.detail === 0;
		showMore();
		if (!byKeyboard) return;
		await tick();
		listEl?.querySelectorAll<HTMLElement>('[data-row-main]')[first]?.focus();
	}
	/**
	 * キーボードでボタンに乗っているか。乗っている間は自動で足さない(Shift+Tab で後ろから戻った時に、
	 * ボタンが画面に出る → 自動で 100 曲足す → ボタンが画面の外へ飛び、押すと自動で出た 100 曲を飛ばす、を防ぐ)。
	 * マウスで押した後もフォーカスはボタンに残るが、その時は :focus-visible にならないので自動で足すのは止めない
	 */
	function keyboardOnMore(): boolean {
		const a = typeof document === 'undefined' ? null : document.activeElement;
		if (!moreEl || !a || !moreEl.contains(a)) return false;
		try {
			return a.matches(':focus-visible');
		} catch {
			return true;
		}
	}
	$effect(() => {
		// rendered が変わるたびに見張り直す。足した後も目印が画面の近くに残っている時(背の高い画面・速いスクロール)は、
		// observe し直した時の最初の知らせで、もう一度足せる。見張り直す時は「近い」を消しておく
		// (古い知らせのまま、下の処理がもう一度足さないように)
		void rendered;
		const el = moreEl;
		nearEnd = false;
		if (!el || typeof IntersectionObserver === 'undefined') return;
		const io = new IntersectionObserver(
			(entries) => {
				nearEnd = entries[entries.length - 1].isIntersecting;
			},
			{ rootMargin: '0px 0px 1000px 0px' }
		);
		io.observe(el);
		return () => io.disconnect();
	});
	$effect(() => {
		// 目印が近づいた・ボタンからフォーカスが外れた時に、自動で足す。足すのは AUTO_MORE_LIMIT 曲まで
		// (その先はボタン。End キーでフッターに着けるように)。rendered 等は見張らない(足した後は上の見張り直しの知らせを待つ)
		void moreFocusTick;
		if (!nearEnd) return;
		untrack(() => {
			if (canAutoMore(rendered, visible.length) && !keyboardOnMore()) showMore();
		});
	});

	function setSort(next: SortKey) {
		if (next === 'stars') sortCounts = Object.fromEntries(tracks.map((t) => [t.id, starCount(t.id)]));
		if (next === 'plays') sortCounts = { ...(data.plays?.counts ?? {}) };
		sort = next;
		sendUsage(usage.sort(next));
	}
	function pick(key: string, value: string) {
		const on = selected[key] !== value;
		selected = { ...selected, [key]: on ? value : '' };
		if (on) sendUsage(usage.filter(key, value)); // 外した時は送らない
	}
	function pickAi(value: typeof aiFilter) {
		if (value !== aiFilter && value !== 'all') sendUsage(usage.filter('作り方', value));
		aiFilter = value;
	}
	/** 検索は、打つのを止めてこの時間たったら 1 回と数える(打っている途中は数えない) */
	const SEARCH_COUNT_MS = 1500;
	$effect(() => {
		if (!appliedQuery.trim()) return;
		const timer = setTimeout(() => sendUsage(usage.search(visible.length)), SEARCH_COUNT_MS);
		return () => clearTimeout(timer);
	});
	function clearFilters() {
		selected = {};
		aiFilter = 'all';
		query = '';
		starredOnly = false;
	}

	// --- 再生 ---

	const stats = new StatsReporter();
	const player = new BgmPlayer({
		track: (id) => byId.get(id),
		queue: () => visible.map((t) => t.id),
		order: () => ordered.map((t) => t.id),
		siteName: `${NAME} - Humming Studio`,
		onPlayed: (e) => stats.record(e)
	});

	/** 開いてから最初に音が出た時に 1 回だけ送る(訪問のうち何割が聴いたかを見るため) */
	let firstPlaySent = false;
	$effect(() => {
		if (firstPlaySent || !player.playing || player.position <= 0) return;
		const t = player.track;
		const cue = player.cue;
		if (!t || !cue) return;
		firstPlaySent = true;
		sendUsage(usage.firstPlay(t, cue));
	});

	// --- キュー ---

	let queueOpen = $state(false);
	/** キューを開いたボタン(閉じたらそこへフォーカスを戻す) */
	let queueOpener: HTMLElement | null = null;
	function openQueue() {
		queueOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		queueOpen = true;
	}
	function closeQueue() {
		queueOpen = false;
		queueOpener?.focus({ preventScroll: true });
		queueOpener = null;
	}
	/** 行の「…」の「次に再生」「キューに追加」 */
	function enqueue(t: BgmTrack, next: boolean) {
		closeMenu(true);
		if (next) {
			player.enqueueNext(t.id);
			sendUsage(usage.queue(t, true));
			showNotice(`「${t.title}」を次に再生します。`);
		} else if (player.enqueue(t.id)) {
			sendUsage(usage.queue(t, false));
			showNotice(`「${t.title}」をキューに追加しました(${player.upNext.length} 曲目)。`);
		} else {
			showNotice('キューがいっぱいです。プレーヤーの「キュー」から曲を外してください。');
		}
	}

	// ページを離れる・隠れる時に、計測をまとめて送る
	function onVisibility() {
		if (document.visibilityState !== 'hidden') return;
		// 鳴っている・止めている再生は締めずに控えだけ残す(裏で鳴り続ける・戻って続きを聴くことがあるため)
		stats.saveOpen(player.sessionSnapshot());
		stats.flush();
	}
	function onPageHide() {
		player.endSession();
		stats.flush();
	}

	/**
	 * 行を押した時。今の曲なら(止まっていれば)続きから、違う曲ならその曲を頭から
	 * (プレーヤーで選んでいる場面で。「…」で場面だけを鳴らしていた曲でも、行を押せばその場面に戻る)。
	 * キーボードで曲名のボタンを押した時(Enter / Space)は、今の曲なら再生・一時停止を切り替える
	 */
	function playRow(t: BgmTrack, byKeyboard = false) {
		pageNotice = null;
		if (player.currentId === t.id && !player.adhoc) {
			if (!player.playing || byKeyboard) player.toggle();
			return;
		}
		void player.play(t);
	}
	function onRowClick(e: MouseEvent, t: BgmTrack) {
		// 行の中のボタン類(スター・…・先頭の再生)を押した時は、行の再生にしない
		const el = e.target as HTMLElement;
		if (el.closest('button:not([data-row-main]), a, input, select, label')) return;
		// detail が 0 = キーボードで押した(マウスのクリックは 1 以上)
		playRow(t, e.detail === 0 && !!el.closest('[data-row-main]'));
	}
	/** 「…」の場面の ▶。その場面が今の物なら再生・一時停止、違えばその場面だけを鳴らす(選んだ場面は変えない) */
	function playCueOf(t: BgmTrack, cue: BgmCue) {
		pageNotice = null;
		if (player.currentId === t.id && player.cue === cue) player.toggle();
		else void player.playCue(t, cue);
	}
	/** 一覧を飛ばしてプレーヤーへ(スキップのリンクと Shift+L) */
	function focusPlayer(e?: Event) {
		e?.preventDefault();
		const el = document.getElementById('bgm-player');
		const target =
			[...(el?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? [])].find((b) => b.offsetParent !== null) ?? el;
		target?.focus();
	}
	function onLeadClick(t: BgmTrack) {
		if (player.currentId === t.id) player.toggle();
		else void player.play(t);
	}

	// --- ダウンロード ---

	let busyKey = $state<string | null>(null);
	let pageNotice = $state<string | null>(null);
	const notice = $derived(pageNotice ?? player.notice);
	/** お知らせを出しっぱなしにしない(一覧の行に重なり続けるため)。読み上げは role=status が行う */
	const NOTICE_MS = 8000;
	function showNotice(text: string) {
		player.notice = null;
		pageNotice = text;
	}
	$effect(() => {
		// 再生の失敗・上限の案内が後から出たら、そちらを出す(古いスターの案内で隠さない)
		if (player.notice) pageNotice = null;
	});
	$effect(() => {
		if (!notice) return;
		const timer = setTimeout(() => {
			pageNotice = null;
			player.notice = null;
		}, NOTICE_MS);
		return () => clearTimeout(timer);
	});

	async function download(e: MouseEvent, t: BgmTrack, cue: BgmCue, fmt: 'mp3' | 'wav') {
		// 新しいタブで開く等の操作はブラウザに任せる(その場合は /bgm/file が 302 で渡す)
		if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
		e.preventDefault();
		const k = `${t.id}:${cue}:${fmt}`;
		if (busyKey === k) return; // 二重押しは数えない
		busyKey = k;
		pageNotice = null;
		try {
			const link = await fileLink(t.id, cue, fmt);
			sendUsage(usage.download(t, cue, fmt)); // URL をもらえた(=ダウンロードが始まる)時だけ数える
			window.location.assign(link.url);
		} catch (err) {
			pageNotice = err instanceof FileLinkError ? err.message : 'ダウンロードを始められませんでした。';
		} finally {
			if (busyKey === k) busyKey = null;
		}
	}

	// --- 行の「…」(その他の操作) ---

	let menu = $state<{ id: string; anchor: HTMLElement } | null>(null);
	let menuEl = $state<HTMLElement | null>(null);
	let menuPos = $state({ top: 0, left: 0 });
	const menuTrack = $derived(menu ? byId.get(menu.id) : undefined);

	function openMenu(t: BgmTrack, anchor: HTMLElement) {
		menu = menu?.id === t.id ? null : { id: t.id, anchor };
	}
	function closeMenu(focusAnchor = false) {
		const a = menu?.anchor;
		menu = null;
		if (focusAnchor) a?.focus();
	}
	$effect(() => {
		if (!menu || !menuEl) return;
		const r = menu.anchor.getBoundingClientRect();
		const h = menuEl.offsetHeight;
		const w = menuEl.offsetWidth;
		const bottomLimit = window.innerHeight - (document.getElementById('bgm-player')?.offsetHeight ?? 0) - 8;
		let top = r.bottom + 6;
		if (top + h > bottomLimit) top = Math.max(8, r.top - h - 6);
		const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w));
		menuPos = { top, left };
		menuEl.querySelector<HTMLElement>('button, a')?.focus({ preventScroll: true });
	});

	function onWindowPointerDown(e: PointerEvent) {
		if (!menu) return;
		const t = e.target as Node;
		if (menuEl?.contains(t) || menu.anchor.contains(t)) return;
		closeMenu();
	}
	function onWindowScroll() {
		// PC 幅の「…」は行の横に出しているので、一覧が動いたら閉じる(スマホ幅は下から出す板なので閉じない)
		if (menu && window.innerWidth >= 640) closeMenu();
	}

	// --- キーボード ---

	let searchInput = $state<HTMLInputElement | null>(null);

	function onWindowKey(e: KeyboardEvent) {
		if (e.key === 'Escape' && menu) {
			closeMenu(true);
			return;
		}
		if (e.defaultPrevented) return;
		const target = e.target as HTMLElement | null;
		// Shift+L: プレーヤーへ移る(一覧を Tab で送らずに、場面の切り替え・ダウンロードへ届くように)
		if (e.shiftKey && (e.key === 'L' || e.key === 'l') && !e.metaKey && !e.ctrlKey && !e.altKey) {
			const tag = target?.tagName?.toLowerCase() ?? '';
			if (!['input', 'textarea', 'select'].includes(tag) && !target?.isContentEditable) {
				focusPlayer(e);
				return;
			}
		}
		let focusVisible = false;
		try {
			focusVisible = !!target?.matches?.(':focus-visible');
		} catch {
			/* :focus-visible を知らない古いブラウザ */
		}
		const action = keyAction({
			key: e.key,
			shiftKey: e.shiftKey,
			metaKey: e.metaKey,
			ctrlKey: e.ctrlKey,
			altKey: e.altKey,
			target: target
				? {
						tagName: target.tagName,
						type: (target as HTMLInputElement).type,
						isContentEditable: target.isContentEditable,
						role: target.getAttribute?.('role') ?? null,
						rowMain: target.hasAttribute?.('data-row-main') ?? false
					}
				: null,
			focusVisible
		});
		if (!action) return;
		e.preventDefault();
		switch (action) {
			case 'toggle':
				return player.toggle();
			case 'back':
				return player.seekBy(-SEEK_STEP_SEC);
			case 'forward':
				return player.seekBy(SEEK_STEP_SEC);
			case 'next':
				return player.next();
			case 'prev':
				return player.prev();
			case 'mute':
				return player.toggleMute();
			case 'search':
				return searchInput?.focus();
		}
	}

	onMount(() => {
		try {
			const saved = JSON.parse(localStorage.getItem(LS_STARS) ?? '[]');
			if (Array.isArray(saved)) for (const id of saved) if (typeof id === 'string' && byId.has(id)) mine.add(id);
			// 自分が操作した後の数(サーバーの数が古い間は、こちらを使う)
			// at はどちらもサーバーの時刻(端末の時計とは比べない)
			const local = JSON.parse(localStorage.getItem(LS_COUNTS) ?? '{}') as Record<string, { n: number; at: number }>;
			const serverAt = data.stars?.at ?? 0;
			for (const [id, v] of Object.entries(local)) {
				if (byId.has(id) && typeof v?.n === 'number' && v.at > serverAt) counts[id] = v.n;
			}
			const vol = Number(localStorage.getItem(LS_VOLUME));
			if (localStorage.getItem(LS_VOLUME) != null && Number.isFinite(vol)) player.setVolume(vol);
		} catch {
			/* 読めない環境では、何も覚えていない状態で始める */
		}
		try {
			player.upNext = sanitizeQueue(JSON.parse(localStorage.getItem(LS_QUEUE) ?? '[]'), (id) => byId.has(id));
		} catch {
			/* 読めない時は空のキューで始める */
		}
		sortCounts = Object.fromEntries(tracks.map((t) => [t.id, starCount(t.id)]));
		ready = true;
		void stats.load();
		document.addEventListener('visibilitychange', onVisibility);
		window.addEventListener('pagehide', onPageHide);
	});
	onDestroy(() => {
		player.destroy();
		stats.flush();
		stats.destroy();
		if (typeof document !== 'undefined') {
			document.removeEventListener('visibilitychange', onVisibility);
			window.removeEventListener('pagehide', onPageHide);
		}
	});
	$effect(() => {
		const q = player.upNext;
		if (!ready) return;
		try {
			localStorage.setItem(LS_QUEUE, JSON.stringify(q));
		} catch {
			/* 保存できなくてもよい(この表示の間だけ覚える) */
		}
	});
	$effect(() => {
		const v = player.volume;
		try {
			localStorage.setItem(LS_VOLUME, String(v));
		} catch {
			/* 保存できなくてもよい */
		}
	});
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

<svelte:window onkeydown={onWindowKey} onpointerdown={onWindowPointerDown} onscroll={onWindowScroll} />

<IconSprite />

<div class="mx-auto max-w-6xl px-4 sm:px-6">
	<!--
		見出しは 2 行まで。利用条件とキーボード操作は畳む(一覧を最初の画面に出すため)。
		利用条件を必ず読ませる場所は、ダウンロードの直前(行の「…」とプレーヤーのダウンロード)に置いてある
	-->
	<div class="pt-5 pb-3 sm:pt-7">
		<div class="flex items-start gap-3">
			<div class="min-w-0 flex-1">
				<h1 class="flex flex-wrap items-baseline gap-x-3 text-2xl font-bold text-surface-50 sm:text-3xl">
					{NAME}<span class="text-xs font-semibold tracking-wide text-primary-300 sm:text-sm">無料の番組用 BGM</span>
				</h1>
				<p class="mt-1 text-sm text-surface-300">
					{#if total > 0}{total} 曲。{/if}行を押すと試聴、オープニング・トーク用ループ・コーナー転換・エンディングを MP3 / WAV
					でダウンロードできます。気に入った曲にはスターを(会員登録は不要)。
				</p>
			</div>
			<details class="relative hidden shrink-0 md:block">
				<summary class="btn btn-sm preset-tonal cursor-pointer list-none" title="キーボード操作">キーボード操作</summary>
				<div class="absolute right-0 z-30 mt-2 w-80 rounded-xl border border-surface-700 bg-surface-900 p-3 text-xs text-surface-300 shadow-2xl">
					<ul class="space-y-1.5">
						<li><kbd>Space</kbd> / <kbd>K</kbd> 再生・一時停止</li>
						<li><kbd>←</kbd><kbd>→</kbd> {SEEK_STEP_SEC} 秒戻す・進める</li>
						<li><kbd>Shift</kbd>+<kbd>N</kbd> / <kbd>P</kbd> 次・前の曲</li>
						<li><kbd>M</kbd> 消音・<kbd>/</kbd> 検索</li>
						<li><kbd>Shift</kbd>+<kbd>L</kbd> プレーヤーへ移る(場面の切り替え・ダウンロード)</li>
					</ul>
				</div>
			</details>
		</div>

		<!-- 利用条件(届いた文言をそのまま出す)。ダウンロードの画面にも必ず同じ物を出す -->
		<details class="group mt-3 rounded-xl border border-primary-500/40 bg-primary-500/5">
			<summary class="flex min-h-10 cursor-pointer list-none items-center gap-2 px-3 py-2 text-sm font-bold text-surface-50">
				<span class="h-4 w-1 shrink-0 rounded-full bg-primary-500"></span><span class="shrink-0">使うときの決まり</span>
				<span class="hidden truncate text-xs font-normal text-surface-400 sm:inline">{data.license.common[0] ?? ''}</span>
				<span class="ml-auto text-surface-400 transition-transform group-open:rotate-90" aria-hidden="true">›</span>
			</summary>
			<div class="px-3 pb-3">
				<ul class="space-y-1 text-xs text-surface-200 sm:text-sm">
					{#each data.license.common as line}
						<li class="flex gap-2"><span class="text-primary-400" aria-hidden="true">✓</span><span>{line}</span></li>
					{/each}
				</ul>
				<p class="mt-2 text-xs text-surface-400">
					「AI生成」の印がある曲は AI で作った曲で、再生・ダウンロードの時に注意書きを出します。ダウンロードの前にも、この決まりを出します。試聴とダウンロードは、混み合いを防ぐため、1
					時間・1 日あたりの回数に上限があります。
				</p>
			</div>
		</details>
	</div>

	<!-- 絞り込み(検索・スター・並びは常に出す。タグと作り方は「絞り込み」で開く) -->
	<section aria-label="曲の絞り込み" class="space-y-2">
		<div class="flex flex-col gap-2 sm:flex-row sm:items-center">
			<label class="flex-1">
				<span class="sr-only">曲名やタグで探す</span>
				<input
					bind:this={searchInput}
					class="input w-full"
					type="search"
					placeholder="曲名やタグで探す( / )"
					bind:value={query}
				/>
			</label>
			<div class="flex items-center gap-2">
				{#if starsEnabled}
					<button
						type="button"
						class="chip fchip shrink-0 {starredOnly ? 'preset-filled-warning-500' : 'preset-tonal'}"
						aria-pressed={starredOnly}
						aria-label="スターを付けた曲だけ"
						onclick={() => (starredOnly = !starredOnly)}
					>
						<Icon name={starredOnly ? 'star-filled' : 'star'} size={14} /><span class="hidden sm:inline">スターを付けた曲</span><span
							class="opacity-70 {ready ? '' : 'invisible'}">{mine.size}</span
						>
					</button>
				{/if}
				<button
					type="button"
					class="chip fchip shrink-0 {filtersOpen || pickedCount ? 'preset-filled-primary-500' : 'preset-tonal'}"
					aria-expanded={filtersOpen}
					aria-controls="bgm-filters"
					onclick={() => (filtersOpen = !filtersOpen)}
				>
					絞り込み{#if pickedCount}<span class="opacity-80">{pickedCount}</span>{/if}<span
						class="inline-flex transition-transform {filtersOpen ? 'rotate-180' : ''}"
						aria-hidden="true"><Icon name="chevron-down" size={14} /></span
					>
				</button>
				<label class="flex min-w-0 flex-1 items-center gap-2 text-sm text-surface-300 sm:flex-none">
					<span class="shrink-0">並び</span>
					<select class="input w-full sm:w-auto" value={sort} onchange={(e) => setSort((e.currentTarget as HTMLSelectElement).value as SortKey)}>
						{#each SORT_OPTIONS as o (o.key)}
							{#if (o.key !== 'stars' || starsEnabled) && (o.key !== 'plays' || playsEnabled)}<option value={o.key}>{o.label}</option>{/if}
						{/each}
					</select>
				</label>
			</div>
		</div>

		<div id="bgm-filters" class="space-y-2 pt-1" hidden={!filtersOpen}>
			{#each groups as g (g.key)}
				{@const values = expandedKeys[g.key] ? g.values : g.values.slice(0, VALUES_SHOWN)}
				<div class="flex items-start gap-3">
					<p class="w-16 shrink-0 pt-2 text-[11px] leading-tight font-semibold text-surface-400 sm:w-24 sm:text-xs">{KEY_LABEL[g.key] ?? g.key}</p>
					<div class="chips flex min-w-0 flex-1 gap-2 overflow-x-auto pb-1 sm:flex-wrap">
						{#each values as v (v.value)}
							<button
								type="button"
								class="chip fchip shrink-0 {selected[g.key] === v.value ? 'preset-filled-primary-500' : 'preset-tonal'}"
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
								class="chip fchip preset-tonal shrink-0 text-surface-400"
								onclick={() => (expandedKeys = { ...expandedKeys, [g.key]: !expandedKeys[g.key] })}
							>
								{expandedKeys[g.key] ? 'たたむ' : `ほかの ${g.values.length - VALUES_SHOWN} 件`}
							</button>
						{/if}
					</div>
				</div>
			{/each}

			{#if aiCount > 0}
				<div class="flex items-start gap-3">
					<p class="w-16 shrink-0 pt-2 text-[11px] leading-tight font-semibold text-surface-400 sm:w-24 sm:text-xs">作り方</p>
					<div class="chips flex min-w-0 flex-1 gap-2 overflow-x-auto pb-1 sm:flex-wrap">
						{#each [['all', 'すべて'], ['other', 'AI生成を除く'], ['ai', 'AI生成だけ']] as [value, label]}
							<button
								type="button"
								class="chip fchip shrink-0 {aiFilter === value ? 'preset-filled-primary-500' : 'preset-tonal'}"
								aria-pressed={aiFilter === value}
								onclick={() => pickAi(value as typeof aiFilter)}>{label}</button
							>
						{/each}
					</div>
				</div>
			{/if}
		</div>

		<div class="flex flex-wrap items-center gap-x-3 gap-y-1">
			<p class="text-sm text-surface-300" aria-live="polite">
				<span class="text-base font-bold text-surface-50">{visible.length}</span> 曲{#if filtering}(全 {total} 曲中){/if}
			</p>
			{#if !filtersOpen}
				{#each picked as [key, value] (key)}
					<button
						type="button"
						class="chip preset-tonal-primary text-xs"
						aria-label={`${KEY_LABEL[key] ?? key}: ${value} の絞り込みを外す`}
						onclick={() => pick(key, value)}>{value}<Icon name="close" size={12} /></button
					>
				{/each}
				{#if aiFilter !== 'all'}
					<button type="button" class="chip preset-tonal-primary text-xs" aria-label="作り方の絞り込みを外す" onclick={() => (aiFilter = 'all')}
						>{aiFilter === 'ai' ? 'AI生成だけ' : 'AI生成を除く'}<Icon name="close" size={12} /></button
					>
				{/if}
			{/if}
			{#if filtering}
				<button type="button" class="text-sm text-primary-300 underline" onclick={clearFilters}>絞り込みを外す</button>
			{/if}
		</div>
	</section>

	<!-- 一覧 -->
	<section class="pt-1 pb-12" aria-label="曲の一覧">
		<!-- キーボードで一覧を飛ばしてプレーヤーへ(1 曲に Tab が 3 回かかるため) -->
		<a href="#bgm-player" class="skip" onclick={focusPlayer}>プレーヤーへ移る(Shift+L)</a>
		{#if total === 0}
			<p class="py-16 text-center text-sm text-surface-400">ただいま公開中の曲がありません。しばらくしてから、もう一度ご覧ください。</p>
		{:else if visible.length === 0}
			<p class="py-16 text-center text-sm text-surface-400">
				{starredOnly && mine.size === 0
					? 'まだスターを付けた曲がありません。曲の ☆ を押すと、ここに集まります。'
					: '条件に合う曲がありません。絞り込みを外してお試しください。'}
			</p>
		{:else}
			<div class="row head" aria-hidden="true">
				<span class="text-right">#</span>
				<span>曲名</span>
				<span class="hidden lg:block">タグ</span>
				<span class="hidden md:block">テンポ</span>
				<span class="hidden sm:block">長さ</span>
				<span class="text-center">{starsEnabled ? 'スター' : ''}</span>
				<span></span>
			</div>
			<!-- 描くのは先頭 rendered 曲だけ(番号 i + 1 は visible の通し番号のまま) -->
			<ol class="list" bind:this={listEl}>
				{#each rows as t, i (t.id)}
					{@const current = player.currentId === t.id}
					{@const sounding = current && player.playing}
					{@const len = fmtSec(lengthOf(t))}
					{@const tags = mainTags(t)}
					<!-- 行のどこを押しても再生(キーボードでは曲名のボタンで同じことができる) -->
					<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
					<!-- 描いているのは一部なので、全体の何曲目かを読み上げに伝える(リストが「100 項目」と読まれ、件数と食い違わないように) -->
					<li
						class="row item"
						class:current
						aria-setsize={visible.length}
						aria-posinset={i + 1}
						onclick={(e) => onRowClick(e, t)}
					>
						<!-- 先頭の再生は、曲名のボタンと同じ役目なので Tab では止めない(キーボードは曲名のボタンで再生する) -->
						<button
							type="button"
							class="lead"
							tabindex="-1"
							aria-label={sounding ? `${t.title} を一時停止` : `${t.title} を再生`}
							onclick={() => onLeadClick(t)}
						>
							{#if sounding && !player.loading}
								<span class="eq" aria-hidden="true"><span></span><span></span><span></span></span>
								<span class="hover-icon"><Icon name="pause" size={16} /></span>
							{:else if current && player.loading}
								<span class="spinner" aria-hidden="true"></span>
							{:else}
								<span class="num {current ? 'text-primary-300' : ''}">{i + 1}</span>
								<span class="hover-icon"><Icon name="play" size={16} /></span>
							{/if}
						</button>
						<div class="min-w-0">
							<div class="flex min-w-0 items-center gap-2">
								<button
									type="button"
									data-row-main
									class="truncate text-left text-sm font-semibold sm:text-[15px] {current ? 'text-primary-300' : 'text-surface-50'}"
									aria-current={current ? 'true' : undefined}>{t.title}</button
								>
								{#if t.aiGenerated}<span class="ai-badge hidden shrink-0 sm:inline">AI生成</span>{/if}
							</div>
							<!-- 2 行目(lg 未満)。スマホ幅は AI生成の印と長さを先に出す(曲名を切らないため・長さを見せるため) -->
							<p class="flex min-w-0 items-center gap-1.5 text-xs text-surface-400 lg:hidden">
								{#if t.aiGenerated}<span class="ai-badge shrink-0 sm:hidden">AI生成</span>{/if}
								{#if len}<span class="shrink-0 tabular-nums sm:hidden">{len}</span>{/if}
								<span class="truncate"
									>{tags.join('・')}<span class="md:hidden"
										>{#if t.tempo}{tags.length ? '・' : ''}{Math.round(t.tempo)} BPM{/if}</span
									></span
								>
							</p>
						</div>
						<span class="hidden truncate text-xs text-surface-400 lg:block">{tags.join('・')}</span>
						<span class="hidden text-xs text-surface-400 tabular-nums md:block">{t.tempo ? `${Math.round(t.tempo)} BPM` : ''}</span>
						<span class="hidden text-xs text-surface-400 tabular-nums sm:block">{len}</span>
						<span class="flex justify-center">
							{#if starsEnabled}
								<button
									type="button"
									class="star {ready && mine.has(t.id) ? 'on' : ''}"
									aria-pressed={ready ? mine.has(t.id) : undefined}
									aria-label={`${t.title} に${mine.has(t.id) ? '付けたスターを外す' : 'スターを付ける'}(${starCount(t.id)})`}
									onclick={() => toggleStar(t)}
								>
									<Icon name={mine.has(t.id) ? 'star-filled' : 'star'} size={18} class={ready ? '' : 'invisible'} /><span
										class="tabular-nums">{starCount(t.id) || ''}</span
									>
								</button>
							{/if}
						</span>
						<button
							type="button"
							class="more"
							aria-label={`${t.title} のメニュー(キュー・場面ごとの試聴・ダウンロード)`}
							aria-haspopup="dialog"
							aria-expanded={menu?.id === t.id}
							title="キュー・場面ごとの試聴・ダウンロード"
							onclick={(e) => openMenu(t, e.currentTarget as HTMLElement)}><Icon name="more" size={18} /></button
						>
					</li>
				{/each}
			</ol>
			{#if restCount > 0}
				<!--
					目印。ここが画面の下 1,000px 手前まで来たら足す(AUTO_MORE_LIMIT 曲まで)。その先・足せない環境・待てない人のためにボタンも置く。
					ボタンは JavaScript が動いてから出す(動かない時は押しても何も起きないため、代わりに案内の文を出す)
				-->
				<div
					bind:this={moreEl}
					class="flex justify-center pt-4"
					onfocusin={() => moreFocusTick++}
					onfocusout={() => moreFocusTick++}
				>
					{#if ready}
						<button type="button" class="btn preset-tonal" onclick={onMoreClick}>
							さらに {Math.min(LIST_STEP, restCount)} 曲を表示(残り {restCount} 曲)
						</button>
					{:else}
						<p class="text-sm text-surface-400">ここまで {rendered} 曲を表示しています。続きは JavaScript を有効にするとご覧になれます。</p>
					{/if}
				</div>
			{/if}
		{/if}
	</section>
</div>

<!-- 自社の宣伝枠(一覧の後ろ。一覧やプレーヤーの邪魔をしない位置) -->
<section class="border-y border-surface-800 bg-surface-900/50">
	<div class="mx-auto grid max-w-5xl gap-6 px-6 py-12 md:grid-cols-2">
		<div>
			<h2 class="text-xl font-bold sm:text-2xl">番組づくりは Humming Studio で</h2>
			<p class="mt-3 text-sm text-surface-300 sm:text-base">
				収録から文字起こし・編集・配信まで、これ一台で。文字を消すだけのブロック編集で、話した言葉がそのまま番組になります。App Store で正式公開中です。
			</p>
			<div class="mt-5 flex flex-wrap gap-3">
				<a href={STORE} class="btn preset-filled-primary-500">App Store で入手</a>
				<a href="/" class="btn preset-tonal">くわしく見る</a>
			</div>
		</div>
		<div class="rounded-2xl border border-surface-700 bg-surface-900 p-6">
			<p class="text-xs font-semibold text-primary-300">ラジオ経済</p>
			<p class="mt-2 text-sm text-surface-300">
				Humming Studio で公開した番組は、当社運営のラジオ経済で紹介・放送されることがあります(番組ごとにいつでも停止できます)。
			</p>
			<a href="https://radio-keizai.com" class="anchor mt-3 inline-block text-sm" target="_blank" rel="noopener">ラジオ経済を見る</a>
		</div>
	</div>
</section>

{#if total > 0}
	<PlayerBar
		{player}
		license={data.license}
		{starsEnabled}
		starred={(id) => mine.has(id)}
		{starCount}
		{busyKey}
		ontogglestar={toggleStar}
		ondownload={download}
		onqueue={openQueue}
	/>
{/if}

{#if queueOpen}
	<QueuePanel {player} track={(id) => byId.get(id)} onclose={closeQueue} />
{/if}

<!-- 行の「…」: キュー(次に再生・キューに追加)と、場面ごとの試聴・ダウンロード(PC 幅は行の横、スマホ幅は下から出す板) -->
{#if menu && menuTrack}
	<button type="button" class="menu-backdrop sm:hidden" aria-label="閉じる" onclick={() => closeMenu()}></button>
	<div
		bind:this={menuEl}
		class="menu rounded-2xl border border-surface-700 bg-surface-900 p-4 shadow-2xl"
		style="top: {menuPos.top}px; left: {menuPos.left}px"
		role="dialog"
		tabindex="-1"
		aria-label={`${menuTrack.title} のメニュー`}
	>
		<!-- 閉じるボタン(スマホ幅の下からの板は、背景を押す以外にも閉じ方を出す) -->
		<div class="mb-1 flex items-center justify-end gap-2 sm:hidden">
			<span class="mr-auto ml-[calc(50%-2.5rem)] h-1 w-10 rounded-full bg-surface-700" aria-hidden="true"></span>
			<button type="button" class="menu-close" aria-label="閉じる" onclick={() => closeMenu(true)}><Icon name="close" size={20} /></button>
		</div>
		<div class="mb-3 grid grid-cols-2 gap-2 border-b border-surface-800 pb-3">
			<button type="button" class="btn btn-sm preset-tonal min-h-11 gap-1.5" onclick={() => enqueue(menuTrack, true)}
				><Icon name="play-next" size={18} />次に再生</button
			>
			<button type="button" class="btn btn-sm preset-tonal min-h-11 gap-1.5" onclick={() => enqueue(menuTrack, false)}
				><Icon name="queue-add" size={18} />キューに追加</button
			>
		</div>
		<TrackPanel
			track={menuTrack}
			license={data.license}
			cues={CUE_LABELS.map((c) => c.cue)}
			playingCue={player.currentId === menuTrack.id ? player.cue : null}
			soundingCue={player.currentId === menuTrack.id && player.playing ? player.cue : null}
			{busyKey}
			onplay={(cue) => playCueOf(menuTrack, cue)}
			ondownload={(e, cue, fmt) => download(e, menuTrack, cue, fmt)}
		/>
	</div>
{/if}

<!-- お知らせ。読み上げの箱(role=status)は常に置き、中の文だけを入れ替える(後から差し込むと読み上げない環境がある) -->
<div class="pointer-events-none fixed inset-x-0 bottom-28 z-50 flex justify-center px-4 md:bottom-32">
	<div
		class="flex max-w-lg items-start gap-3 rounded-xl px-4 py-3 text-sm text-surface-100 {notice
			? 'pointer-events-auto border border-surface-700 bg-surface-900 shadow-xl'
			: 'sr-only'}"
		role="status"
		aria-live="polite"
	>
		<p class="flex-1">{notice ?? ''}</p>
		{#if notice}
			<button
				type="button"
				class="text-surface-400 hover:text-surface-100"
				aria-label="閉じる"
				onclick={() => {
					pageNotice = null;
					player.notice = null;
				}}><Icon name="close" size={16} /></button
			>
		{/if}
	</div>
</div>

<style>
	/* プレーヤーの分だけ、ページの下(フッター)を上げる */
	:global(body:has(#bgm-player)) {
		padding-bottom: 7.5rem;
	}
	@media (min-width: 768px) {
		:global(body:has(#bgm-player)) {
			padding-bottom: 8.5rem;
		}
	}

	kbd {
		margin: 0 0.1rem;
		border: 1px solid var(--color-surface-700);
		border-radius: 0.25rem;
		padding: 0 0.3rem;
		font-family: inherit;
		font-size: 0.7rem;
		color: var(--color-surface-200);
	}

	.chips {
		scrollbar-width: none;
	}
	/* 絞り込みのチップは、スマホ幅で指で押せる高さにする */
	@media (max-width: 639px) {
		.fchip {
			min-height: 2.5rem;
		}
	}
	/* キーボードで一覧を飛ばす(Tab で来た時だけ見える) */
	.skip {
		position: absolute;
		left: -9999px;
	}
	.skip:focus {
		position: static;
		display: inline-block;
		margin: 0.25rem 0;
		border-radius: 0.5rem;
		background: var(--color-primary-500);
		padding: 0.4rem 0.8rem;
		font-size: 0.85rem;
		font-weight: 600;
		color: var(--color-primary-contrast-500, #000);
	}
	.menu-close {
		display: inline-flex;
		width: 2.75rem;
		height: 2.75rem;
		align-items: center;
		justify-content: center;
		border-radius: 9999px;
		color: var(--color-surface-300);
	}
	.chips::-webkit-scrollbar {
		display: none;
	}

	/* 一覧の行。列は 先頭(番号/再生)・曲名・タグ・テンポ・長さ・スター・… */
	.row {
		display: grid;
		align-items: center;
		column-gap: 0.75rem;
		grid-template-columns: 2rem minmax(0, 1fr) 3.5rem 2.75rem;
		padding: 0 0.5rem;
	}
	@media (min-width: 640px) {
		.row {
			grid-template-columns: 2.5rem minmax(0, 1fr) 3.5rem 4rem 2.75rem;
		}
	}
	@media (min-width: 768px) {
		.row {
			grid-template-columns: 2.5rem minmax(0, 1fr) 5rem 3.5rem 4rem 2.75rem;
		}
	}
	@media (min-width: 1024px) {
		.row {
			grid-template-columns: 2.5rem minmax(0, 1.5fr) minmax(0, 1fr) 5rem 3.5rem 4rem 2.75rem;
		}
	}
	.head {
		border-bottom: 1px solid var(--color-surface-800);
		padding-top: 0.5rem;
		padding-bottom: 0.5rem;
		font-size: 0.75rem;
		color: var(--color-surface-400);
	}
	.list {
		margin-top: 0.25rem;
	}
	.item {
		min-height: 3.5rem;
		border-radius: 0.5rem;
		cursor: pointer;
		/*
		 * 描いた行(最大で全曲)の中でも、画面の外の行は描画を後回しにする。行の「…」の板は行の外
		 * (position: fixed で body 側)に出しているので、これで切れることはない
		 */
		content-visibility: auto;
		contain-intrinsic-size: auto 3.5rem;
	}
	.item:hover {
		background: color-mix(in oklab, var(--color-surface-800) 60%, transparent);
	}
	.item.current {
		background: color-mix(in oklab, var(--color-primary-500) 12%, transparent);
	}
	.lead {
		display: flex;
		height: 2.5rem;
		align-items: center;
		justify-content: flex-end;
		color: var(--color-surface-400);
		font-size: 0.8rem;
		font-variant-numeric: tabular-nums;
	}
	.lead .hover-icon {
		display: none;
		color: var(--color-surface-50);
	}
	@media (hover: hover) {
		.item:hover .lead .num,
		.item:hover .lead .eq {
			display: none;
		}
		.item:hover .lead .hover-icon,
		.lead:focus-visible .hover-icon {
			display: inline-flex;
		}
		.lead:focus-visible .num,
		.lead:focus-visible .eq {
			display: none;
		}
	}
	.eq {
		display: inline-flex;
		align-items: flex-end;
		gap: 2px;
		height: 0.9rem;
	}
	.eq span {
		width: 3px;
		height: 40%;
		border-radius: 1px;
		background: var(--color-primary-300);
		animation: eq 0.9s ease-in-out infinite alternate;
	}
	.eq span:nth-child(2) {
		animation-delay: -0.3s;
	}
	.eq span:nth-child(3) {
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
		.eq span {
			animation: none;
			height: 70%;
		}
	}
	.ai-badge {
		border-radius: 0.25rem;
		background: var(--color-surface-800);
		padding: 0.05rem 0.4rem;
		font-size: 0.65rem;
		font-weight: 600;
		color: var(--color-warning-200);
	}
	.star,
	.more {
		display: inline-flex;
		min-height: 2.75rem;
		min-width: 2.75rem;
		align-items: center;
		justify-content: center;
		gap: 0.25rem;
		border-radius: 9999px;
		color: var(--color-surface-400);
		font-size: 0.75rem;
	}
	.star:hover,
	.more:hover {
		color: var(--color-surface-50);
	}
	.star.on {
		color: var(--color-warning-300);
	}
	.spinner {
		width: 1rem;
		height: 1rem;
		border-radius: 9999px;
		border: 2px solid var(--color-primary-300);
		border-right-color: transparent;
		animation: spin 0.8s linear infinite;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}

	.menu {
		position: fixed;
		z-index: 60;
		width: 26rem;
		max-width: calc(100vw - 1rem);
		max-height: calc(100vh - 10rem);
		overflow-y: auto;
	}
	.menu-backdrop {
		position: fixed;
		inset: 0;
		z-index: 55;
		background: rgb(0 0 0 / 0.5);
	}
	@media (max-width: 639px) {
		.menu {
			top: auto !important;
			left: 0 !important;
			right: 0;
			bottom: 0;
			width: auto;
			max-width: none;
			max-height: 85vh;
			border-radius: 1rem 1rem 0 0;
			padding-bottom: calc(1rem + env(safe-area-inset-bottom));
		}
	}
</style>
