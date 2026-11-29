import { browser } from 'wxt/browser';

import {
	addWatchLaterIds,
	completeFeedback,
	enqueueFeedback,
	getIgnoredIds,
	getPendingFeedback,
	getRecorderWatchedIds,
	getWatchLaterIds,
	getWhitelistedIds,
	markVideoWatched,
	recordResurfacesIfDue,
	removeWatchLaterId,
	replaceWatchLater,
	upsertVideos,
} from '../lib/db.js';
import {
	log,
	recordFeedbackFailed,
	recordFeedbackSent,
	recordResurface,
	recordVideoEvents,
	recordWatched,
} from '../lib/events.js';
import { getSettings } from '../lib/settings.js';

export default defineBackground(() => {
	// Single writer: merges content-script batches into IDB, derives log
	// entries + stat counters, and serves/broadcasts per-tab state.
	console.debug(`[byf] background v${browser.runtime.getManifest().version} started`);
	let lastIgnoredKey = '';

	// Watch Later snapshot: fetched through a YouTube tab's page world
	// (background can't reach innertube with the page's cookies), stored in
	// IDB, refreshed at most daily. 0 = never fetched.
	const WL_REFRESH_MS = 24 * 60 * 60 * 1000;
	const WL_REFRESH_TIMEOUT_MS = 60_000;
	let wlRefreshing = false;
	let wlRefreshTimer = null;

	async function lastWlFetch() {
		const got = await browser.storage.local.get('wlFetchedAt');
		return got.wlFetchedAt ?? 0;
	}

	// Ask the tab that just reported in to run the fetch; its result comes
	// back as a wl/ids message. Single-flight, with a watchdog unlock.
	async function maybeRequestWlRefresh(tabId) {
		if (wlRefreshing || !tabId) return;
		if (Date.now() - (await lastWlFetch()) < WL_REFRESH_MS) return;
		wlRefreshing = true;
		clearTimeout(wlRefreshTimer);
		wlRefreshTimer = setTimeout(() => {
			wlRefreshing = false;
		}, WL_REFRESH_TIMEOUT_MS);
		browser.tabs.sendMessage(tabId, { type: 'wl/refresh' }).catch(() => {
			wlRefreshing = false;
		});
	}

	async function onWlFetched(ids) {
		wlRefreshing = false;
		clearTimeout(wlRefreshTimer);
		try {
			await replaceWatchLater(ids);
			await browser.storage.local.set({ wlFetchedAt: Date.now() });
			await log('wl', `Watch Later snapshot: ${ids.length} video(s)`);
			await broadcastState();
		} catch (err) {
			console.error('[byf] WL snapshot store failed:', err);
		}
	}

	// Partial live truth from the WL page DOM: union only, never replaces.
	async function onWlObserved(ids) {
		try {
			if ((await addWatchLaterIds(ids)) > 0) await broadcastState();
		} catch (err) {
			console.error('[byf] WL observation store failed:', err);
		}
	}

	async function onWlRemoved({ videoId, title, ok }) {
		try {
			if (!ok) return;
			await removeWatchLaterId(videoId);
			await log('wl', 'Removed from Watch Later (watched)', { videoId, title });
			await broadcastState();
		} catch (err) {
			console.error('[byf] WL removal handling failed:', err);
		}
	}

	browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
		if (message?.type === 'videos/upsert') {
			upsertVideos(message.videos)
				.then(recordVideoEvents)
				// Honor-rate signal: hidden videos with sent feedback being re-served.
				.then(() =>
					recordResurfacesIfDue(
						message.videos.filter((v) => v.hidden).map((v) => v.videoId),
					).then((counted) => Promise.all(counted.map((c) => recordResurface(c)))),
				)
				.then(() => syncIgnoredState())
				.catch((err) => console.error('[byf] upsert failed:', err));
		} else if (message?.type === 'video/watched') {
			onWatched(message);
		} else if (message?.type === 'state/get') {
			Promise.all([
				getWhitelistedIds(),
				getRecorderWatchedIds(),
				currentIgnored(),
				getWatchLaterIds(),
			]).then(([whitelist, watched, ignored, wl]) => sendResponse({ whitelist, watched, ignored, wl }));
			maybeRequestWlRefresh(sender.tab?.id);
			return true; // async response
		} else if (message?.type === 'state/changed') {
			broadcastState();
		} else if (message?.type === 'wl/ids') {
			onWlFetched(message.ids ?? []);
		} else if (message?.type === 'wl/observed') {
			onWlObserved(message.ids ?? []);
		} else if (message?.type === 'wl/removed') {
			onWlRemoved(message);
		} else if (message?.type === 'feedback/consider') {
			onFeedbackConsider(message);
		} else if (message?.type === 'feedback/drain') {
			getPendingFeedback().then((pending) => sendResponse({ pending }));
			return true; // async response
		} else if (message?.type === 'feedback/result') {
			onFeedbackResult(message);
		}
	});

	// Threshold/window changes re-evaluate which videos count as ignored.
	browser.storage.onChanged.addListener((changes, area) => {
		if (area === 'local' && changes.settings) syncIgnoredState();
	});

	async function onWatched(message) {
		try {
			const first = await markVideoWatched(message);
			if (first) {
				await recordWatched({ videoId: message.videoId, title: message.title }, message.pct);
				await broadcastState();
			}
		} catch (err) {
			console.error('[byf] watched handling failed:', err);
		}
	}

	async function currentIgnored() {
		const settings = await getSettings();
		if (!settings.hideIgnored) return [];
		return getIgnoredIds(settings.ignoreThreshold, settings.ignoreWindowDays);
	}

	// Policy: queue one feedback per video when the setting allows it.
	async function onFeedbackConsider(message) {
		try {
			const settings = await getSettings();
			if (!settings.sendFeedback || !message.tokens?.ni) return;
			// Upgrade-window protection: until the first WL snapshot lands, an
			// "ignored" video could secretly be a WL video. Skip this once —
			// hiding self-corrects on the next broadcast, and the feedback
			// offer returns on a later page load.
			if (message.kind !== 'watched' && !(await lastWlFetch())) return;
			await enqueueFeedback({
				videoId: message.videoId,
				title: message.title ?? '',
				type: message.kind === 'watched' ? 'ni_watched' : 'ni_ignored',
				tokens: message.tokens,
			});
		} catch (err) {
			console.error('[byf] feedback enqueue failed:', err);
		}
	}

	async function onFeedbackResult(message) {
		try {
			await completeFeedback(message.videoId, Boolean(message.ok));
			if (message.ok) {
				await recordFeedbackSent(
					{ videoId: message.videoId, title: message.title },
					Boolean(message.withReason),
				);
			} else {
				await recordFeedbackFailed({ videoId: message.videoId, title: message.title });
			}
		} catch (err) {
			console.error('[byf] feedback result failed:', err);
		}
	}

	// Broadcast only when the ignored set actually changed (upserts are frequent).
	async function syncIgnoredState() {
		const ignored = await currentIgnored();
		const key = ignored.join(',');
		if (key === lastIgnoredKey) return;
		lastIgnoredKey = key;
		await broadcastState(ignored);
	}

	// Push fresh whitelist/watched/ignored/WL sets to every YouTube tab.
	async function broadcastState(ignored) {
		const [whitelist, watched, wl, ignoredSet] = await Promise.all([
			getWhitelistedIds(),
			getRecorderWatchedIds(),
			getWatchLaterIds(),
			ignored ?? currentIgnored(),
		]);
		lastIgnoredKey = ignoredSet.join(',');
		const tabs = await browser.tabs.query({});
		for (const tab of tabs) {
			browser.tabs
				.sendMessage(tab.id, { type: 'state/updated', whitelist, watched, ignored: ignoredSet, wl })
				.catch(() => {});
		}
	}
});
