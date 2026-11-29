<template>
	<main class="popup">
		<div class="head">
			<h1 class="title">Better Youtube Feed</h1>
			<AnimateIcon as-child animate-on-hover>
				<button class="icon-btn" type="button" aria-label="Open stats and settings" @click="openSettings">
					<Settings :size="18" />
				</button>
			</AnimateIcon>
		</div>

		<div class="hero">
			<div class="hero-main">
				<div class="hero-row">
					<span class="hero-value">{{ weekHidden.toLocaleString() }}</span>
					<span class="hero-pct">{{ feedPct }}% of your feed removed</span>
				</div>
				<span class="hero-label">hidden this week</span>
			</div>
		</div>

		<div class="bottom">
			<ul class="stat-list">
				<li v-for="item in legend" :key="item.label" class="stat-row">
					<span class="stat-dot" :style="{ background: item.color }"></span>
					<span class="stat-label">{{ item.label }}</span>
					<span class="stat-value">{{ item.value }}</span>
				</li>
			</ul>
			<div class="gauge-area">
				<div class="gauge-wrap">
					<DonutChart :rings="donutRings" :span="90" />
				</div>
			</div>
		</div>
	</main>
</template>

<script setup>
import { AnimateIcon } from '@animate-ui/vue/icons';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { browser } from 'wxt/browser';

import Settings from '../../components/animate-ui/icons/Settings.vue';
import DonutChart from '../../components/ui/DonutChart.vue';
import { getDailyStats, getFeedSummary } from '../../lib/db.js';
import { buildDonutRings, buildLegendItems } from '../../lib/stat-visuals.js';

// Popup root: one weekly story — this week's hides headline with the
// catalog-level removed-share pill (same numbers as the options hero),
// then this week's breakdown beside the corner-quarter gauge.
const stats = ref([]);
const feed = reactive({ total: 0, hidden: 0, hiddenWatched: 0, hiddenIgnored: 0, whitelisted: 0 });
let pollTimer = null;

async function load() {
	stats.value = await getDailyStats(3650); // all-time is tiny; slice locally
	Object.assign(feed, await getFeedSummary());
}

const weekHidden = computed(() => {
	const cutoff = dayKey(-6);
	return stats.value.filter((s) => s.day >= cutoff).reduce((sum, s) => sum + (s.hidden ?? 0), 0);
});

// Same share the options hero shows: of everything ever discovered on a
// feed, how much is currently removed.
const feedPct = computed(() =>
	feed.total === 0 ? 0 : Math.round((feed.hidden / feed.total) * 100),
);

// Last 7 days aggregated into the shapes the shared visuals expect. The
// watched/ignored split isn't a stored counter pair: daily stats track the
// ignored subset, so watched = hidden - ignored.
const week = computed(() => {
	const cutoff = dayKey(-6);
	const agg = { hidden: 0, hiddenIgnored: 0, sent: 0, resurfaced: 0 };
	for (const s of stats.value) {
		if (s.day < cutoff) continue;
		agg.hidden += s.hidden ?? 0;
		agg.hiddenIgnored += s.ignored ?? 0;
		agg.sent += s.feedbackSent ?? 0;
		agg.resurfaced += s.resurfaced ?? 0;
	}
	agg.hiddenWatched = Math.max(0, agg.hidden - agg.hiddenIgnored);
	return agg;
});

const donutRings = computed(() =>
	buildDonutRings(
		{
			hidden: week.value.hidden,
			hiddenWatched: week.value.hiddenWatched,
			hiddenIgnored: week.value.hiddenIgnored,
		},
		{ sent: week.value.sent, resurfaced: week.value.resurfaced },
	),
);

const legend = computed(() =>
	buildLegendItems(
		{ hiddenWatched: week.value.hiddenWatched, hiddenIgnored: week.value.hiddenIgnored },
		{ sent: week.value.sent, resurfaced: week.value.resurfaced },
	),
);

// Open as an explicit full tab; independent of options_ui.open_in_tab state.
function openSettings() {
	browser.tabs.create({ url: browser.runtime.getURL('/options.html') });
}

function dayKey(offsetDays = 0) {
	const d = new Date();
	d.setUTCDate(d.getUTCDate() + offsetDays);
	return d.toISOString().slice(0, 10);
}

onMounted(() => {
	load();
	pollTimer = setInterval(load, 5000);
});
onUnmounted(() => clearInterval(pollTimer));
</script>

<style scoped>
/* overflow:hidden clips the gauge at the popup's own rounded corner; the
   gauge escapes the padding via negative margins so its arcs touch the
   bottom-right edge exactly. */
.popup {
	position: relative;
	overflow: hidden;
	min-width: 340px;
	padding: 12px 16px;
	font-family: Roboto, 'YouTube Sans', system-ui, sans-serif;
	color: var(--byf-text);
	background: var(--byf-surface);
	margin: 0;
}

.head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
	margin-bottom: 10px;
}

.title {
	margin: 0;
	font-size: 15px;
	font-weight: 500;
}

.icon-btn {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	width: 30px;
	height: 30px;
	padding: 0;
	border: none;
	border-radius: 50%;
	background: transparent;
	color: var(--byf-text-dim);
	cursor: pointer;
}

.icon-btn:hover {
	background: var(--byf-hover);
	color: var(--byf-text);
}

.hero {
	display: flex;
	flex-direction: column;
	gap: 4px;
	margin: 6px 0 16px;
}

.hero-main {
	display: flex;
	flex-direction: column;
	gap: 4px;
}

.hero-row {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
}

.hero-value {
	font-size: 34px;
	font-weight: 500;
	line-height: 1;
}

/* Same pill as the options page hero. */
.hero-pct {
	padding: 4px 10px;
	background: var(--byf-hover);
	border-radius: 14px;
	font-size: 13px;
	font-weight: 500;
	color: var(--byf-text);
	white-space: nowrap;
}

.hero-label {
	font-size: 12px;
	color: var(--byf-text-dim);
}

/* Bottom row: bullets left, gauge right. The gauge cancels the popup padding
   on its side (negative margins) so its quarter arcs touch the corner, while
   the bullets keep the normal 16px insets — left and bottom spacing match. */
.bottom {
	display: flex;
	align-items: stretch;
	gap: 12px;
}

.stat-list {
	flex: 1;
	min-width: 0;
	display: flex;
	flex-direction: column;
	gap: 12px;
	list-style: none;
	margin: 0;
	padding: 0;
}

.stat-row {
	display: flex;
	align-items: center;
	gap: 8px;
	font-size: 12px;
}

.stat-dot {
	width: 8px;
	height: 8px;
	border-radius: 50%;
	flex-shrink: 0;
}

.stat-label {
	flex: 1;
	color: var(--byf-text);
}

.stat-value {
	color: var(--byf-text-dim);
	white-space: nowrap;
}

.gauge-area {
	position: relative;
	width: 110px;
	flex-shrink: 0;
	overflow: hidden;
	margin: 0 -16px -16px 0;
}

/* Quarter gauge pinned to the area's bottom-right corner; the wrapper's
   center sits on the corner and overflow:hidden clips the rest. */
.gauge-wrap {
	position: absolute;
	right: 0;
	bottom: 0;
	width: 220px;
	height: 220px;
	transform: translate(50%, 50%);
}
</style>

<style>
:root {
	--byf-text: #0f0f0f;
	--byf-text-dim: #606060;
	--byf-surface: #ffffff;
	--byf-hover: #f2f2f2;
	--byf-chart-1: #065fd4;
	--byf-chart-2: #c9a227;
	--byf-chart-3: #d64a33;
	--byf-chart-4: #7c5cf0;
}

@media (prefers-color-scheme: dark) {
	:root {
		--byf-text: #f1f1f1;
		--byf-text-dim: #aaa;
		--byf-surface: #0f0f0f;
		--byf-hover: #272727;
		--byf-chart-1: #3ea6ff;
		--byf-chart-2: #e0b64a;
		--byf-chart-3: #ff7b5c;
		--byf-chart-4: #a78bfd;
	}
}
</style>
