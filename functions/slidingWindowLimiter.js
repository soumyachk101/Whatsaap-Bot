// functions/slidingWindowLimiter.js
// Pure, BOUNDED sliding-window rate limiter.
//
// Replaces the unbounded inline `authAttempts` Map that let an attacker
// (a) share one throttle bucket across all users behind a proxy, and
// (b) grow the Map without limit via spoofed keys (memory DoS).
//
// - Per-key sliding window (each real client IP gets its own quota).
// - Bounded key count: when the store exceeds `maxKeys`, the OLDEST-tracked
//   keys are evicted. Eviction is fail-open (a freshly-seen key is allowed),
//   so a flood of unique keys can't wedge the throttle for legitimate users.
// - Injectable `now()` for tests.

export const makeSlidingWindowLimiter = (opts = {}) => {
	const max = Number.isFinite(opts.max) ? Math.max(1, Math.trunc(opts.max)) : 10;
	const windowMs = Number.isFinite(opts.windowMs) ? opts.windowMs : 60000;
	const maxKeys = Number.isFinite(opts.maxKeys) ? Math.max(1, Math.trunc(opts.maxKeys)) : 5000;
	const nowFn = typeof opts.now === "function" ? opts.now : Date.now;

	// key → [timestamps]. Insertion order ≈ LRU (oldest-inserted first).
	const keys = new Map();

	const trim = (now, tsList) => {
		const cutoff = now - windowMs;
		// Drop entries outside the window from the front.
		while (tsList.length > 0 && tsList[0] < cutoff) tsList.shift();
		return tsList;
	};

	// Evict oldest-inserted keys until we're at or under maxKeys.
	const evict = () => {
		if (keys.size <= maxKeys) return;
		// Deleting by insertion order (first key is oldest).
		let toRemove = keys.size - maxKeys;
		for (const k of keys.keys()) {
			if (toRemove <= 0) break;
			keys.delete(k);
			toRemove--;
		}
	};

	const consume = (key) => {
		const t = nowFn();
		let list = keys.get(key);
		if (!list) {
			list = [];
			keys.set(key, list);
		}
		const trimmed = trim(t, list);
		if (trimmed.length < max) {
			trimmed.push(t);
			evict();
			return { allowed: true, retryAfterMs: 0 };
		}
		// Blocked: retry when the oldest in-window attempt falls out.
		const retryAfterMs = Math.max(1, trimmed[0] + windowMs - t);
		evict();
		return { allowed: false, retryAfterMs };
	};

	return {
		consume,
		peek: (key) => {
			const t = nowFn();
			const list = trim(t, keys.get(key) || []);
			return { allowed: list.length < max, remaining: Math.max(0, max - list.length) };
		},
		size: () => keys.size,
		reset: (key) => {
			if (key === undefined) keys.clear();
			else keys.delete(key);
		},
	};
};
