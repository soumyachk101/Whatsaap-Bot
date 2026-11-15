// Unit + integration tests — yt-dlp retry/timeout wiring in cobaltHelper.js
// Run with: node tests/ytdlp-retry.test.js
//
// The bare checkout has no node_modules (which is also why the local Cobalt
// engine is dead — see cobaltEngineManager), so these tests exercise the
// classification decision table as PURE functions, and verify the loop wiring
// in cobaltHelper.js by source inspection — the same convention as
// tests/cobalt-fixes.test.js.

import assert from "node:assert";
import fs from "node:fs";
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

const helperSrc = fs.readFileSync(path.join(projectRoot, "functions/cobaltHelper.js"), "utf8");
const { classifyYtDlpError, backoffDelayMs, nextYtDlpStep } = await import(
	path.join(projectRoot, "functions/ytdlpErrors.js")
);

// ── Wiring: the loop uses structured classification, not substring blocks ───
test("loop no longer wraps errors as 'BLOCKED:'", () => {
	assert(!/BLOCKED:/.test(helperSrc), "'BLOCKED:' wrapping still present");
});

test("loop imports the pure classifier from ytdlpErrors.js", () => {
	assert(helperSrc.includes('from "./ytdlpErrors.js"'), "ytdlpErrors import missing");
	assert(helperSrc.includes("classifyYtDlpError"), "classifyYtDlpError not referenced");
	assert(helperSrc.includes("nextYtDlpStep"), "nextYtDlpStep not referenced");
	assert(helperSrc.includes("backoffDelayMs"), "backoffDelayMs not referenced");
});

test("the main yt-dlp media-download path uses a budget, not a fixed 45s cap", () => {
	// runYtDlpAttempt is the wrapper the download loop calls; it must take the
	// computed executionTimeoutMs, not a hard-coded 45000ms.
	const callIdx = helperSrc.indexOf("runYtDlpAttempt(ytDlpPath");
	assert(callIdx !== -1, "runYtDlpAttempt call site not found");
	const call = helperSrc.slice(callIdx, callIdx + 200);
	assert(call.includes("executionTimeoutMs"), "download loop not passing the computed budget");
	assert(!call.includes("45000"), "download loop still hard-codes 45000ms");
	// Env knobs exist so operators can tune the budgets without a code change.
	assert(helperSrc.includes("YTDLP_EXECUTION_TIMEOUT_MS"), "execution budget env knob missing");
	assert(helperSrc.includes("DOWNLOAD_TIMEOUT_SECONDS"), "DOWNLOAD_TIMEOUT_SECONDS still phantom — no consumer");
});

test("attempts are bounded by YOUTUBE_MAX_RETRIES (no unbounded retries)", () => {
	assert(helperSrc.includes("YOUTUBE_MAX_RETRIES"), "YOUTUBE_MAX_RETRIES not honored");
	assert(helperSrc.includes("maxAttemptsPerConfig"), "attempt cap not used in the loop");
});

test("permanent errors stop the ladder and surface a structured code", () => {
	assert(helperSrc.includes('step === "stop"'), "no stop-on-permanent branch");
	assert(helperSrc.includes('thrown.code = finalCode'), "final error does not carry .code");
});

test("transient errors back off with jitter, not a fixed 2s sleep", () => {
	assert(!/setTimeout\(r, 2000\)/.test(helperSrc), "fixed 2s retry sleep still present");
});

test("isolated cookie copy is cleaned up on ALL exit paths (incl. success)", () => {
	// The cleanup must live in a finally block around the attempt loop, not
	// only after it — otherwise `return [comp]` on success leaks the copy.
	const idx = helperSrc.indexOf("for (const config of configsToTry)");
	const block = helperSrc.slice(idx, idx + 9000);
	const finallyIdx = block.indexOf("} finally {");
	assert(finallyIdx !== -1, "no finally block after the attempt loop");
	assert(block.slice(finallyIdx).includes("isolatedCookiePath"), "finally does not clean the isolated cookie copy");
});

// ── Decision table drives the loop correctly (behavioral, pure) ─────────────
test("behavioral: a 429 storm retries then rotates, never burns the whole ladder", () => {
	// Simulate the loop body's decision for a persistent 429 with budget 2:
	assert.strictEqual(nextYtDlpStep("http_429", 1, { maxAttempts: 2 }), "retry");
	assert.strictEqual(nextYtDlpStep("http_429", 2, { maxAttempts: 2 }), "rotate");
	// …and a bot-check on the FIRST attempt already rotates:
	assert.strictEqual(nextYtDlpStep("bot_check", 1, { maxAttempts: 2 }), "rotate");
	// …and a deleted video stops immediately:
	assert.strictEqual(nextYtDlpStep("deleted", 1, { maxAttempts: 2 }), "stop");
});

test("behavioral: backoff delays stay bounded even at attempt 20", () => {
	const d = backoffDelayMs(20, { baseMs: 2000, capMs: 30000, jitter: 0.5, random: () => 0.99 });
	assert.ok(d >= 0 && d <= 30000, `out of bounds: ${d}`);
});

test("behavioral: classification of the real error strings the loop sees", () => {
	// Empty stderr after a hard-killed child (timeout) is pre-classified as
	// network_timeout by the execFile wrapper; verify the pure function also
	// agrees on the raw forms:
	assert.strictEqual(classifyYtDlpError("HTTP error 429: Too Many Requests"), "http_429");
	assert.strictEqual(classifyYtDlpError("Sign in to confirm you're not a bot"), "bot_check");
	assert.strictEqual(classifyYtDlpError("ERROR: [youtube] Video has been removed"), "deleted");
	assert.strictEqual(classifyYtDlpError("Download cancelled", { aborted: true }), "cancelled");
});

// ── Print results ───────────────────────────────────────────────────────────
console.log("\n── ytdlp Retry/Timeout Tests ──\n");
for (const r of results) {
	const icon = r.ok ? "✅" : "❌";
	console.log(`${icon} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ""}\n`);
process.exit(failed > 0 ? 1 : 0);
