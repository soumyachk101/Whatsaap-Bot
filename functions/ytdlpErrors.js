// functions/ytdlpErrors.js
// Pure yt-dlp failure classification + backoff math.
//
// Design notes:
//  - Zero imports → importable in any environment (production, Docker,
//    tests without node_modules), and trivially unit-testable, the same way
//    errorSanitizer.js is.
//  - classifyYtDlpError() turns raw yt-dlp stderr (or an execution error
//    message) into a STRUCTURED failure code. The code drives the retry
//    policy in downloadWithYtDlp: `stop` (permanent), `rotate` (try the
//    next client/config), or `transient` (back off, retry the same config).
//  - Order of checks is intentional: rate-limit (429) before bot-check (a
//    "429 request blocked" dump must read as busy, not restricted), and
//    hyphenated age-restriction phrasings before generic auth-required.
//  - backoffDelayMs() implements exponential backoff with full jitter,
//    capped, and deterministic when `random` is injected (tests).

export const YTDLP_POLICY = {
	// permanent — never retry, never rotate; surface immediately
	cancelled: { permanent: true, retry: "stop" },
	invalid_url: { permanent: true, retry: "stop" },
	video_unavailable: { permanent: true, retry: "stop" },
	deleted: { permanent: true, retry: "stop" },
	private_restricted: { permanent: true, retry: "stop" },
	age_restricted: { permanent: true, retry: "stop" },
	live_stream: { permanent: true, retry: "stop" },
	// A media with no audio stream is a property of the CONTENT, not the
	// client/config — rotating players can never fix it.
	no_audio_stream: { permanent: true, retry: "stop" },
	// rotate — a different player client / cookie config may succeed, but
	// retrying the identical config is pointless
	bot_check: { permanent: false, retry: "rotate" },
	http_403: { permanent: false, retry: "rotate" },
	cookie_invalid: { permanent: false, retry: "rotate" },
	auth_required: { permanent: false, retry: "rotate" },
	// transient — back off and retry the same config
	http_429: { permanent: false, retry: "transient" },
	network_timeout: { permanent: false, retry: "transient" },
	extraction_failed: { permanent: false, retry: "transient" },
	// The ffmpeg compatibility pass failed once (flaky disk/timeout); a single
	// retry is reasonable before giving up.
	media_transcode_failed: { permanent: false, retry: "transient" },
};

/**
 * Classify a yt-dlp failure into a structured code.
 *
 * @param {string} [rawMsg] - yt-dlp stderr or execution error message
 * @param {object} [opts]
 * @param {boolean} [opts.aborted] - the caller's AbortController fired
 * @returns {string} a key of YTDLP_POLICY
 */
export const classifyYtDlpError = (rawMsg, opts = {}) => {
	if (opts.aborted) return "cancelled";

	const msg = (typeof rawMsg === "string" ? rawMsg : String(rawMsg || "")).toLowerCase();
	const has = (re) => re.test(msg);

	// 0. Explicit cancellation wording
	if (has(/\bcancelled\b|\baborted\b|download cancelled/)) return "cancelled";

	// 1. Rate limiting — checked BEFORE bot-check/block wording on purpose.
	if (has(/\b429\b|too many requests|rate.?limit/)) return "http_429";

	// 2. Bot checks (datacenter-IP flagging, sign-in walls)
	if (
		has(/you'?re not a bot|not a bot|anti.?bot|human verification|bot (check|detection|detected|challenge)/) ||
		(has(/\b4[0-9]{2}\b/) && has(/\bblocked\b|blocking/))
	) {
		return "bot_check";
	}

	// 3. Corrupt / expired / unloadable cookie files
	if (has(/\bcookie/i) && has(/corrupt|invalid|expired|reject|fail|error|not found|could not load|unable to load/)) {
		return "cookie_invalid";
	}

	// 4. Hyphenated age-restriction phrasings (yt-dlp / YouTube wording)
	if (has(/age.?restricted|age.?restriction|age.?gat/)) return "age_restricted";

	// 5. Generic authentication required (login wall that is NOT an age gate)
	if (has(/you must (log|sign) in|log in to confirm|sign in to confirm|authentication required|must authenticate|youtube\.login/)) {
		return "auth_required";
	}

	// 6. HTTP 403 without bot context — IP/client flagging; rotating client
	//    or cookies is the recovery, retrying the same config is not.
	if (has(/\b403\b|forbidden/)) return "http_403";

	// 7. Permanent content conditions (order matters: restricted/private before generic "isn't available")
	if (has(/isn'?t available to everyone|can'?t be seen by certain audiences|\bprivate\b|only (channel )?members|membership/)) {
		return "private_restricted";
	}
	if (has(/\bdeleted\b|has been removed|isn'?t available\b/)) return "deleted";
	if (has(/\bunavailable\b|cannot (be )?downloaded|video could not (be )?downloaded/)) return "video_unavailable";
	if (has(/\blive(stream)?\b/)) return "live_stream";

	// 8. Bad / unsupported input
	if (has(/unsupported url|url format error|invalid url|no extractor matched|unrecognized url/)) return "invalid_url";

	// 9. Network transport problems (timeouts, DNS, connection drops)
	if (has(/timed out|\btimeout\b|etimedout|esockethangup|socket hang up|econnaborted|econnreset|eai_again|enotfound|network (unreachable|is down)/)) {
		return "network_timeout";
	}

	// 10. Everything else: player-protocol drift, extractor bugs, transient
	//     fetch failures. One backoff'd retry is worth it, then rotate.
	return "extraction_failed";
};

/**
 * Exponential backoff delay with full jitter (equal-weighted jitter), capped.
 *
 * delay = floor(min + rand * (exp - min))
 *   where exp = min(base * 2^(attempt-1), cap)
 *         min = exp * (1 - jitter)
 *
 * @param {number} attempt - 1-based attempt number that just failed
 * @param {object} [opts]
 * @param {number} [opts.baseMs=2000]
 * @param {number} [opts.capMs=60000]
 * @param {number} [opts.jitter=0.5] - fraction of the exponential delay that
 *   may be randomized away; 0 = pure exponential, 1 = full jitter
 * @param {() => number} [opts.random] - injectable random in [0,1) for tests
 * @returns {number} integer delay in ms
 */
export const backoffDelayMs = (attempt, opts = {}) => {
	const baseMs = Number.isFinite(opts.baseMs) ? opts.baseMs : 2000;
	const capMs = Number.isFinite(opts.capMs) ? opts.capMs : 60000;
	const jitter = Number.isFinite(opts.jitter) ? opts.jitter : 0.5;
	const random = typeof opts.random === "function" ? opts.random : Math.random;

	const exp = Math.min(baseMs * 2 ** Math.max(0, attempt - 1), capMs);
	const min = exp * (1 - jitter);
	const delay = min + random() * (exp - min);
	return Math.floor(delay);
};

/**
 * Pure decision table for the yt-dlp retry loop.
 *
 * @param {string} code - a YTDLP_POLICY key (unknown codes → transient)
 * @param {number} attempt - 1-based attempt that just failed
 * @param {object} [opts]
 * @param {number} [opts.maxAttempts=2] - retries allowed per config before
 *   rotating to the next config
 * @returns {"retry"|"rotate"|"stop"}
 *   "retry"  — back off and retry the same config (transient errors with
 *              retry budget left)
 *   "rotate" — skip to the next config (rotate-class errors, or transient
 *              errors with the retry budget spent)
 *   "stop"   — abort the ladder and surface the error immediately
 *              (permanent errors, or cancellation)
 */
export const nextYtDlpStep = (code, attempt, opts = {}) => {
	const policy = YTDLP_POLICY[code] || YTDLP_POLICY.extraction_failed;
	if (policy.permanent || policy.retry === "stop") return "stop";
	if (policy.retry === "rotate") return "rotate";
	const maxAttempts = Number.isFinite(opts.maxAttempts) ? opts.maxAttempts : 2;
	return attempt < maxAttempts ? "retry" : "rotate";
};
