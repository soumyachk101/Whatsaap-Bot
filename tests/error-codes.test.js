// Unit tests — errorSanitizer HINTS table now covers the structured codes the
// yt-dlp retry pipeline actually throws.
// Run with: node tests/error-codes.test.js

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

const { sanitizeYtDlpError } = await import(path.join(projectRoot, "functions/errorSanitizer.js"));

// Every structured code the pipeline can now attach must map to a
// meaningful, specific message (NOT the generic "Unable to download media."
// fallback, and NOT the raw code echoed back verbatim).
//
// `mustInclude` is a case-insensitive substring the good message contains.
// For codes that are also ordinary English words ("deleted", "cancelled") the
// specific message legitimately contains that word, so we only assert the
// message is *specific* (length + non-generic), not that the word is absent.
const EXPECTED = [
	// [code, mustInclude, allowWordInMessage]
	["deleted", "unavailable", true],
	["private_restricted", "private", false],
	["age_restricted", "private or restricted", false],
	["video_unavailable", "unavailable", false],
	["invalid_url", "valid public link", false],
	["live_stream", "Live", false],
	["bot_check", "bot check", false],
	["cookie_invalid", "cookie", false],
	["auth_required", "cookie", false],
	["http_429", "busy", false],
	["http_403", "bot check", false],
	["network_timeout", "try again", false],
	["extraction_failed", "check the link", false],
	["cancelled", "cancelled", true],
	// Queue codes
	["queue_full", "full", false],
	["queue_timeout", "try again", false],
	["queue_duplicate", "already in progress", false],
	["queue_user_limit", "wait", false],
	["queue_cancelled", "cancelled", true],
	// Backwards-compatible legacy codes
	["not_video", "video", false],
	["not_audio", "Audio stream", false],
	["not_image", "image", false],
	["download_failed", "check the link", false],
	["unknown_error", "check the link", false],
	["validation_error", "check the link", false],
];

const GENERIC = "Unable to download media.";

for (const [code, mustInclude, allowWord] of EXPECTED) {
	test(`HINTS[code=${code}] maps to a specific, meaningful message`, () => {
		const msg = sanitizeYtDlpError("some raw stderr dump that is not useful", code);
		assert.ok(msg.length > 8, `message too short for ${code}: "${msg}"`);
		assert.notStrictEqual(msg, GENERIC, `${code} fell through to the generic message`);
		// Machine codes must not be echoed verbatim; human-word codes may appear.
		if (!allowWord) {
			assert.ok(!new RegExp(`\\b${code}\\b`).test(msg.toLowerCase()), `raw machine code "${code}" leaked: "${msg}"`);
		}
		assert(
			msg.toLowerCase().includes(mustInclude.toLowerCase()),
			`"${msg}" does not mention "${mustInclude}" for ${code}`
		);
	});
}

// Text still wins when no structured code is given (regression guard).
test("no code → falls back to text analysis", () => {
	assert.strictEqual(
		sanitizeYtDlpError("HTTP error 429: Too Many Requests"),
		"Service is busy. Please try again in a moment."
	);
});

// A known code still beats text when both present.
test("known code wins over misleading text", () => {
	const msg = sanitizeYtDlpError("deleted", "deleted");
	assert.strictEqual(msg, "This post was deleted or is unavailable.");
});

// Unknown codes are safe (no raw leak, friendly fallback).
test("unknown code + bad text → friendly generic", () => {
	const msg = sanitizeYtDlpError("", "totally_made_up_code");
	assert.strictEqual(msg, "Unable to download media.");
});

// ── Print results ───────────────────────────────────────────────────────────
console.log("\n── Error Code Hints Tests ──\n");
for (const r of results) {
	const icon = r.ok ? "✅" : "❌";
	console.log(`${icon} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ""}\n`);
process.exit(failed > 0 ? 1 : 0);
