// Hiding layer: toggles a CSS class on cards per the hide decision.
// Scans re-apply the decision, so threshold and whitelist changes un-hide
// automatically.

import { browser } from 'wxt/browser';

import { DEFAULT_SETTINGS, getSettings } from '../lib/settings.js';

const HIDDEN_CLASS = 'byf-hidden';

let settings = { ...DEFAULT_SETTINGS };
const whitelist = new Set(); // videoIds flagged "never hide" by the user
const recorderWatched = new Set(); // videoIds the recorder marked watched
const ignored = new Set(); // videoIds with too many recent sightings
const watchLater = new Set(); // videoIds currently in the user's Watch Later playlist

/**
 * Inject the hiding stylesheet and load current settings.
 * Call once from the pipeline before the first scan.
 */
export async function initHider() {
	const style = document.createElement('style');
	style.id = 'byf-hide-style';
	style.textContent = `.${HIDDEN_CLASS} { display: none !important; }`;
	document.documentElement.appendChild(style);

	settings = await getSettings();
	browser.storage.onChanged.addListener((changes, area) => {
		if (area !== 'local' || !changes.settings) return;
		settings = { ...DEFAULT_SETTINGS, ...changes.settings.newValue };
	});
}

/** Replace the never-hide set (pushed by the background script). */
export function setWhitelist(ids) {
	whitelist.clear();
	for (const id of ids) whitelist.add(id);
}

/** Replace the recorder-watched set (pushed by the background script). */
export function setRecorderWatched(ids) {
	recorderWatched.clear();
	for (const id of ids) recorderWatched.add(id);
}

/** Replace the ignored set (pushed by the background script). */
export function setIgnored(ids) {
	ignored.clear();
	for (const id of ids) ignored.add(id);
}

/** Replace the Watch Later set (pushed by the background script). */
export function setWatchLater(ids) {
	watchLater.clear();
	for (const id of ids) watchLater.add(id);
}

/** Whether the video is currently in the user's Watch Later playlist. */
export function isWatchLater(videoId) {
	return watchLater.has(videoId);
}

/** Current settings snapshot, for decisions outside applyHiding. */
export function currentSettings() {
	return settings;
}

/**
 * Whether the extension may act on this surface at all. Missing keys
 * (older stored settings) count as enabled.
 * @param {string} surface - from currentSurface()
 * @returns {boolean}
 */
export function isSurfaceEnabled(surface) {
	return settings.enabledSurfaces?.[surface] !== false;
}

/** Undo any hiding the extension applied to a card (used on disabled surfaces). */
export function clearHiding(card) {
	card.classList.remove(HIDDEN_CLASS);
}

/**
 * Hide/unhide one card and report why.
 * @param {Element} card
 * @param {{watched: boolean, watchedPct: number|null}} info - from extractVideoInfo
 * @param {string} videoId
 * @returns {string|null} 'watched' | 'ignored' when hidden, null otherwise
 */
export function applyHiding(card, info, videoId) {
	const allowed = !whitelist.has(videoId);
	// Two watched signals: YouTube's progress bar, or our own recorder.
	// pct > 0 keeps zero-progress bars unhidden even at a 0% threshold.
	// Watch Later videos are not spared here: once played past the threshold
	// they count as watched like any other video.
	const watched =
		allowed &&
		settings.hideWatched &&
		(recorderWatched.has(videoId) ||
			(info.watchedPct > 0 && info.watchedPct >= settings.watchedThresholdPct));
	// Watch Later membership is a deliberate save, not neglect: such videos
	// never count as ignored no matter how often they resurface unwatched.
	const ignoreAllowed = allowed && !watchLater.has(videoId);
	const reason = watched
		? 'watched'
		: ignoreAllowed && settings.hideIgnored && ignored.has(videoId)
			? 'ignored'
			: null;
	card.classList.toggle(HIDDEN_CLASS, reason != null);
	return reason;
}
