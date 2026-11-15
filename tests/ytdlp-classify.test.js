// Unit tests — ytdlpErrors (pure yt-dlp failure classification + backoff math)
// Run with: node tests/ytdlp-classify.test.js
//
// Zero-import module (functions/ytdlpErrors.js) so these run without node_modules,
// the same way errorSanitizer is tested. Every failure class the pipeline can
// hit is asserted, including the permanent/rotate/transient split that drives
// the new retry policy in downloadWithYtDlp.

import assert from "node:assert";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

let passed = 0;
let failed = 0;
const results = [];

function test(name, fn) {
	try {
		fn();
		passed++;
		results.push({ name, ok: true });
	} catch (err) {
		failed++;
		results.push({ name, ok: false, error: err.message });
	}
}

const mod = await import(path.join(projectRoot, "functions/ytdlpErrors.js"));
const { classifyYtDlpError, YTDLP_POLICY, backoffDelayMs, nextYtDlpStep } = mod;

// ── Module shape ─────────────────────────────────────────────────────────────
test("ytdlpErrors exports classifyYtDlpError, YTDLP_POLICY, backoffDelayMs", () => {
	assert.strictEqual(typeof classifyYtDlpError, "function");
	assert.strictEqual(typeof YTDLP_POLICY, "object");
	assert.strictEqual(typeof backoffDelayMs, "function");
});

// ── Permanent classes (stop the ladder, never retry) ────────────────────────
test("invalid_url is permanent", () => {
	const c = classifyYtDlpError("ERROR: Unsupported URL: not a valid url");
	assert.strictEqual(c, "invalid_url");
	assert.strictEqual(YTDLP_POLICY.invalid_url.permanent, true);
});

test("generic URL parse error is invalid_url", () => {
	assert.strictEqual(classifyYtDlpError("ERROR: URL format error"), "invalid_url");
});

test("video_unavailable is permanent", () => {
	assert.strictEqual(classifyYtDlpError("ERROR: [youtube] Video is unavailable"), "video_unavailable");
});

test("deleted video is permanent and distinct from unavailable", () => {
	assert.strictEqual(classifyYtDlpError("ERROR: [youtube] Video was deleted"), "deleted");
	assert.strictEqual(YTDLP_POLICY.deleted.permanent, true);
});

test("private video is permanent", () => {
	assert.strictEqual(classifyYtDlpError("ERROR: [youtube] This is a private video"), "private_restricted");
});

test("age-restricted content is permanent", () => {
	assert.strictEqual(classifyYtDlpError("ERROR: age-restricted video, sign in to confirm your age"), "age_restricted");
});

// A PUBLIC video TITLE containing 'Age of Empires' must NOT be classified private.
test("title word 'Age of Empires' does not trip private/age branch", () => {
	// No permanent keyword present as a proper phrase → falls to extraction_failed
	const c = classifyYtDlpError("ERROR: [youtube] Age of Empires: failed to download");
	assert.notStrictEqual(c, "private_restricted");
	assert.notStrictEqual(c, "age_restricted");
	assert.strictEqual(c, "extraction_failed");
});

test("membership-only video is permanent", () => {
	assert.strictEqual(classifyYtDlpError("ERROR: [youtube] only channel members can view"), "private_restricted");
});

// ── Rotate classes (skip to next config, no same-config retry) ─────────────
test("bot check is rotate-class, not permanent", () => {
	const c = classifyYtDlpError("Sign in to confirm you're not a bot");
	assert.strictEqual(c, "bot_check");
	assert.strictEqual(YTDLP_POLICY.bot_check.permanent, false);
	assert.strictEqual(YTDLP_POLICY.bot_check.retry, "rotate");
});

test("403 with bot context is bot_check (rotate)", () => {
	assert.strictEqual(classifyYtDlpError("HTTP error 403: 403 Forbidden — bot detected"), "bot_check");
});

test("cookie corruption is rotate-class", () => {
	assert.strictEqual(classifyYtDlpError("ERROR: corrupt cookie file, failed to load"), "cookie_invalid");
});

test("explicit login-required is auth_required (rotate)", () => {
	assert.strictEqual(classifyYtDlpError("You must log in to confirm your age"), "auth_required");
});

// ── Transient classes (backoff + retry same config) ─────────────────────────
test("429 / too many requests is transient", () => {
	assert.strictEqual(classifyYtDlpError("HTTP error 429: Too Many Requests"), "http_429");
	assert.strictEqual(YTDLP_POLICY.http_429.retry, "transient");
});

// Rate-limit wins even when block wording is present ("429 request blocked").
test("429+blocked reads as busy, not bot-check", () => {
	assert.strictEqual(classifyYtDlpError("HTTP 429 request blocked by rate limit"), "http_429");
});

test("network timeout is transient", () => {
	assert.strictEqual(classifyYtDlpError("ERROR: connection timed out"), "network_timeout");
});

test("ETIMEDOUT is transient", () => {
	assert.strictEqual(classifyYtDlpError("ETIMEDOUT: connect timed out"), "network_timeout");
});

test("empty / generic stderr is extraction_failed (transient)", () => {
	assert.strictEqual(classifyYtDlpError(""), "extraction_failed");
	assert.strictEqual(classifyYtDlpError(undefined), "extraction_failed");
	assert.strictEqual(classifyYtDlpError("ERROR: unable to extract <json>"), "extraction_failed");
});

// ── Explicit abort is cancelled (permanent-stop) ────────────────────────────
test("aborted flag forces cancelled regardless of stderr", () => {
	assert.strictEqual(classifyYtDlpError("Sign in to confirm you're not a bot", { aborted: true }), "cancelled");
	assert.strictEqual(YTDLP_POLICY.cancelled.permanent, true);
	assert.strictEqual(YTDLP_POLICY.cancelled.retry, "stop");
});

// ── Backoff math: exponential with full jitter, capped, deterministic ──────
test("backoffDelayMs grows exponentially per attempt", () => {
	// With jitter fixed at 1.0 (max) and random()=1 → full exponential.
	const grow = (a) => backoffDelayMs(a, { baseMs: 1000, capMs: 60000, jitter: 1, random: () => 1 });
	assert.ok(grow(1) >= 1000 && grow(1) <= 1000, `attempt1=${grow(1)}`);
	assert.ok(grow(3) > grow(1), "attempt3 must exceed attempt1");
});

test("backoffDelayMs is capped", () => {
	const d = backoffDelayMs(20, { baseMs: 1000, capMs: 60000, jitter: 1, random: () => 1 });
	assert.ok(d <= 60000, `capped=${d}`);
});

test("backoffDelayMs applies jitter within [0, cap]", () => {
	const d = backoffDelayMs(1, { baseMs: 2000, capMs: 30000, jitter: 0.5, random: () => 0 });
	// attempt=1 → exponential=2000, min=1000, rand=0 → 1000
	assert.strictEqual(d, 1000);
});

test("backoffDelayMs returns an integer", () => {
	const d = backoffDelayMs(2, { baseMs: 1000, capMs: 30000, jitter: 0.5, random: () => 0.4 });
	assert.ok(Number.isInteger(d));
});

// ── Decision table: what happens after a failure of class C at attempt N ────
test("transient error retries the same config while retry budget remains", () => {
	assert.strictEqual(nextYtDlpStep("http_429", 1), "retry");
	assert.strictEqual(nextYtDlpStep("network_timeout", 1), "retry");
});

test("transient error rotates to next config once retry budget is spent", () => {
	// default maxAttempts is 2: after attempt 2 fails, rotate
	assert.strictEqual(nextYtDlpStep("http_429", 2), "rotate");
	// a larger budget still retries on attempt 3
	assert.strictEqual(nextYtDlpStep("http_429", 3, { maxAttempts: 4 }), "retry");
	assert.strictEqual(nextYtDlpStep("http_429", 4, { maxAttempts: 4 }), "rotate");
});

test("permanent error stops the ladder immediately, on any attempt", () => {
	assert.strictEqual(nextYtDlpStep("deleted", 1), "stop");
	assert.strictEqual(nextYtDlpStep("private_restricted", 2), "stop");
	assert.strictEqual(nextYtDlpStep("cancelled", 1), "stop");
	assert.strictEqual(nextYtDlpStep("invalid_url", 1), "stop");
});

test("rotate-class error never retries the same config", () => {
	assert.strictEqual(nextYtDlpStep("bot_check", 1), "rotate");
	assert.strictEqual(nextYtDlpStep("http_403", 1), "rotate");
	assert.strictEqual(nextYtDlpStep("cookie_invalid", 1), "rotate");
});

test("unknown codes default to transient behaviour", () => {
	assert.strictEqual(nextYtDlpStep("made_up_code", 1), "retry");
});

// ── Print results ───────────────────────────────────────────────────────────
console.log("\n── ytdlp Errors Tests ──\n");
for (const r of results) {
	const icon = r.ok ? "✅" : "❌";
	console.log(`${icon} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ""}\n`);
process.exit(failed > 0 ? 1 : 0);
