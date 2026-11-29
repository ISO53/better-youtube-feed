// MAIN-world bridge: the only code that touches page context. Extracts
// feedback tokens from card Polymer data, executes feedback POSTs and Watch
// Later playlist operations with the page's own innertube context. The
// ISOLATED side drives it via window.postMessage (see content/bridge.js).

const CARD_CONTAINERS = [
	'ytd-rich-item-renderer',
	'ytd-video-renderer',
	'ytd-compact-video-renderer',
	'ytd-grid-video-renderer',
	'ytd-playlist-video-renderer',
	'yt-lockup-view-model',
].join(',');

// Outer grid wrappers; the lockup's own .data is an empty object, the real
// payload lives on the wrapper (same normalization as content/extract.js).
const OUTER_CONTAINERS = [
	'ytd-rich-item-renderer',
	'ytd-video-renderer',
	'ytd-compact-video-renderer',
	'ytd-grid-video-renderer',
	'ytd-playlist-video-renderer',
].join(',');

export default defineContentScript({
	matches: ['https://www.youtube.com/*'],
	world: 'MAIN',
	runAt: 'document_idle',
	main() {
		window.addEventListener('message', (event) => {
			if (event.source !== window) return;
			const msg = event.data;
			if (msg?.source !== 'byf-isolated') return; // only our ISOLATED side
			if (msg?.type === 'byf-tokens-request') {
				respond(msg.id, extractTokens(msg.videoId));
			} else if (msg?.type === 'byf-send-request') {
				sendNotInterested(msg.tokens, msg.withReason)
					.then((result) => respond(msg.id, result))
					.catch((err) => respond(msg.id, { ok: false, error: String(err) }));
			} else if (msg?.type === 'byf-wl-fetch') {
				fetchWatchLaterIds()
					.then((ids) => respond(msg.id, { ids }))
					.catch((err) => respond(msg.id, { ids: [], error: String(err) }));
			} else if (msg?.type === 'byf-wl-remove') {
				removeWatchLater(msg.videoId)
					.then((result) => respond(msg.id, result))
					.catch((err) => respond(msg.id, { ok: false, error: String(err) }));
			}
		});

		function respond(id, payload) {
			window.postMessage({ source: 'byf-main', id, payload }, window.location.origin);
		}
	},
});

/**
 * Find the card for a videoId and pull its feedback endpoints.
 * @returns {{ ni: string, undo: string|null }|null}
 */
function extractTokens(videoId) {
	const anchors = document.querySelectorAll('a[href*="/watch?v="]');
	for (const anchor of anchors) {
		const match = /[?&]v=([a-zA-Z0-9_-]{11})/.exec(anchor.getAttribute('href') || '');
		if (match?.[1] !== videoId) continue;
		const nearest = anchor.closest(CARD_CONTAINERS);
		if (!nearest) continue;
		const card = nearest.closest(OUTER_CONTAINERS) || nearest;
		const data =
			card.data ??
			card.querySelector('yt-lockup-view-model')?.data ??
			card.querySelector(':scope > #content')?.data;
		const endpoints = data ? collectFeedbackEndpoints(data) : [];
		// Menu order: "Not interested" comes before "Don't recommend channel".
		if (endpoints.length > 0) {
			return { ni: endpoints[0].token, undo: endpoints[0].undo ?? null };
		}
		return null;
	}
	return null;
}

// Depth-limited walk collecting every feedbackEndpoint, document order.
// Cap is generous: the token path through the sheet view-model is ~20 deep.
function collectFeedbackEndpoints(data) {
	const found = [];
	const seen = new Set();
	(function walk(node, depth) {
		if (!node || typeof node !== 'object' || depth > 40 || seen.has(node)) return;
		seen.add(node);
		if (node.feedbackEndpoint && typeof node.feedbackEndpoint.feedbackToken === 'string') {
			found.push({
				token: node.feedbackEndpoint.feedbackToken,
				undo: node.feedbackEndpoint.undoFeedbackEndpoint?.undoToken ?? null,
			});
		}
		for (const key of Object.keys(node)) walk(node[key], depth + 1);
	})(data, 0);
	return found;
}

/**
 * POST to a youtubei endpoint with the page's own innertube context and auth.
 * Cookies ride along automatically (same-origin, page world).
 * @returns {Promise<{status: number, json: Object}>}
 */
async function innertubePost(endpoint, body) {
	const res = await fetch(`/youtubei/v1/${endpoint}?prettyPrint=false`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			...(await buildAuthHeaders()),
			...(window.ytcfg?.get?.('VISITOR_DATA')
				? { 'X-Goog-Visitor-Id': window.ytcfg.get('VISITOR_DATA') }
				: {}),
		},
		body: JSON.stringify({ context: window.ytcfg?.get?.('INNERTUBE_CONTEXT'), ...body }),
	});
	let json = {};
	try {
		json = await res.json();
	} catch {
		// non-JSON response; callers handle via status
	}
	return { status: res.status, json };
}

/**
 * POST the Not-interested token; optionally follow up with the
 * "already watched" reason token from the response (two-step flow).
 * @returns {Promise<{ok: boolean, reasonSent?: boolean, error?: string}>}
 */
async function sendNotInterested(tokens, withReason) {
	const first = await postFeedback(tokens.ni, false);
	if (!first.isProcessed) {
		return { ok: false, error: first.error ?? `status ${first.status}` };
	}

	if (!withReason) return { ok: true };

	const reasonToken =
		first.json?.feedbackResponses?.[0]?.followUpDialog?.dismissalFollowUpRenderer?.reasons?.[0]
			?.dismissalReasonTextRenderer?.feedbackToken;
	if (!reasonToken) return { ok: true, reasonSent: false };

	const second = await postFeedback(reasonToken, true);
	if (!second.isProcessed) {
		return { ok: false, error: second.error ?? `reason step, status ${second.status}` };
	}
	return { ok: true, reasonSent: true };
}

/** @returns {Promise<{isProcessed: boolean, status: number, json: Object, error?: string}>} */
async function postFeedback(token, isReason) {
	try {
		const { status, json } = await innertubePost('feedback', {
			feedbackTokens: [token],
			isFeedbackTokenUnencrypted: false,
			shouldMerge: isReason,
		});
		return {
			isProcessed: Boolean(json?.feedbackResponses?.[0]?.isProcessed),
			status,
			json,
		};
	} catch (err) {
		return { isProcessed: false, status: 0, json: {}, error: String(err) };
	}
}

// YouTube's Watch Later list caps at 5000 videos; ~100 come back per page.
const WL_MAX_PAGES = 50;

/**
 * Fetch the full Watch Later playlist through the site's own browse endpoint
 * (browseId VLWL is the special Watch Later id), walking continuation pages.
 * @returns {Promise<string[]>} videoIds, WL order
 */
async function fetchWatchLaterIds() {
	const ids = new Set();
	const seenTokens = new Set();
	let body = { browseId: 'VLWL' };
	for (let page = 0; page < WL_MAX_PAGES; page++) {
		const { json } = await innertubePost('browse', body);
		collectPlaylistIds(json, ids);
		const token = findContinuationToken(json);
		if (!token || seenTokens.has(token)) break;
		seenTokens.add(token);
		body = { continuation: token };
	}
	return [...ids];
}

/** Gather video ids from a browse response: classic playlist rows + new lockups. */
function collectPlaylistIds(node, into, depth = 0) {
	if (!node || typeof node !== 'object' || depth > 40) return;
	for (const [key, value] of Object.entries(node)) {
		if (key === 'playlistVideoRenderer' && typeof value?.videoId === 'string') {
			into.add(value.videoId);
		} else if (
			key === 'lockupViewModel' &&
			typeof value?.contentId === 'string' &&
			(!value.contentType || value.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO')
		) {
			into.add(value.contentId);
		}
		collectPlaylistIds(value, into, depth + 1);
	}
}

/** First continuationCommand.token anywhere in a browse response, or null. */
function findContinuationToken(node, depth = 0) {
	if (!node || typeof node !== 'object' || depth > 40) return null;
	for (const [key, value] of Object.entries(node)) {
		if (key === 'continuationCommand' && typeof value?.token === 'string') return value.token;
		const nested = findContinuationToken(value, depth + 1);
		if (nested) return nested;
	}
	return null;
}

/**
 * Remove one video from the Watch Later playlist.
 * @param {string} videoId
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
async function removeWatchLater(videoId) {
	try {
		const { status, json } = await innertubePost('browse/edit_playlist', {
			playlistId: 'WL',
			actions: [{ action: 'ACTION_REMOVE_VIDEO_BY_VIDEO_ID', removedVideoId: videoId }],
		});
		if (json?.status && json.status !== 'STATUS_SUCCEEDED') {
			return { ok: false, error: `edit_playlist returned ${json.status}` };
		}
		return { ok: status === 200 };
	} catch (err) {
		return { ok: false, error: String(err) };
	}
}

// YouTube requires SAPISIDHASH authorization on logged-in feedback posts.
// Hash: sha1(`${ts} ${SAPISID} ${origin}`), header: `SAPISIDHASH ${ts}_${hash}`.
async function buildAuthHeaders() {
	const cookies = Object.fromEntries(
		document.cookie.split('; ').map((pair) => {
			const idx = pair.indexOf('=');
			return [pair.slice(0, idx), pair.slice(idx + 1)];
		}),
	);
	const sid = cookies.SAPISID ?? cookies['__Secure-3PAPISID'] ?? cookies['__Secure-1PAPISID'];
	if (!sid) return {}; // logged out; cookie-authenticated request only

	const ts = Math.floor(Date.now() / 1000);
	const origin = 'https://www.youtube.com';
	const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(`${ts} ${sid} ${origin}`));
	const hash = [...new Uint8Array(digest)]
		.map((byte) => byte.toString(16).padStart(2, '0'))
		.join('');
	return {
		Authorization: `SAPISIDHASH ${ts}_${hash}`,
		'X-Goog-AuthUser': '0',
		'X-Origin': origin,
	};
}
