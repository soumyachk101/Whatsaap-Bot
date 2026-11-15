// functions/progressNotifier.js
// Pure, throttle-safe progress notifier for the download pipeline.
//
// The media commands gave users up to 240s of silence (no intermediate status
// while queued/downloading/transcoding). This helper turns a high-frequency
// onProgress callback into a small, bounded number of user-visible updates so
// it never spams and never blocks the event loop.
//
// Zero imports → importable in tests without node_modules.

/**
 * Build a rate-limited progress notifier.
 *
 * @param {object} opts
 * @param {(text:string)=>void|Promise<*>} [opts.send] - send a status line
 *   (fire-and-forget; the notifier never awaits or throws on its failure).
 * @param {number} [opts.intervalMs=10000] - min gap between updates
 * @param {number} [opts.maxUpdates=3]     - hard cap of updates per job
 * @param {number} [opts.delayUntilMs=0]   - suppress updates for this prefix
 *   (e.g. don't announce a download that already finished in 2s)
 * @returns {{ tick: ()=>void, reset: ()=>void, isMuted: ()=>boolean }}
 */
export const createProgressNotifier = (opts = {}) => {
	const send = typeof opts.send === "function" ? opts.send : null;
	const intervalMs = Number.isFinite(opts.intervalMs) ? opts.intervalMs : 10000;
	const maxUpdates = Number.isFinite(opts.maxUpdates) ? opts.maxUpdates : 3;
	const delayUntilMs = Number.isFinite(opts.delayUntilMs) ? opts.delayUntilMs : 0;

	let lastSentAt = 0;
	let count = 0;
	const startedAt = Date.now();

	const emit = (text) => {
		if (!send) return;
		// Never let a status send break or block the download.
		try {
			const p = send(text);
			if (p && typeof p.catch === "function") p.catch(() => {});
		} catch {
			/* ignore */
		}
	};

	const tick = () => {
		if (count >= maxUpdates || !send) return;
		const now = Date.now();
		// Respect the quiet prefix (a download that finishes fast shows nothing).
		if (now - startedAt < delayUntilMs) return;
		if (now - lastSentAt < intervalMs) return;
		lastSentAt = now;
		count += 1;
		emit(count === 1 ? "⬇️ *Downloading…*" : "⬇️ *Downloading…* (in progress)");
	};

	const reset = () => {
		lastSentAt = 0;
		count = 0;
	};

	const isMuted = () => count >= maxUpdates || !send;

	return { tick, reset, isMuted };
};
