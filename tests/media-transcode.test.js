// Unit + behavioral tests — transcode failure surfacing (finding #8)
// Run with: node tests/media-transcode.test.js
//
// Previously ensureWhatsAppCompatibleMedia swallowed EVERY transcode error
// (including the structured no_audio_stream throw) and returned the original
// file, which then failed later inside Baileys as a cryptic upload error.
// Now:
//   - structured/coded errors propagate to the caller (retry loop /
//     orchestrator surfaces them with a meaningful user message)
//   - "transcode attempted but produced no output" throws a coded error
//   - missing ffmpeg binary → documented passthrough (nothing to do)

import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

let passed = 0;
let failed = 0;
const results = [];
const runners = [];
function test(name, fn) {
	runners.push({ name, fn });
}

const helperSrc = fs.readFileSync(path.join(projectRoot, "functions/cobaltHelper.js"), "utf8");
const policySrc = fs.readFileSync(path.join(projectRoot, "functions/ytdlpErrors.js"), "utf8");
const hintsSrc = fs.readFileSync(path.join(projectRoot, "functions/errorSanitizer.js"), "utf8");

// ── Source checks: the swallowing catch is gone ─────────────────────────────
test("outer catch no longer swallows coded media errors", () => {
	// The old catch was: catch (err) { console.warn(...); } → return filePath
	// Now it must rethrow errors carrying a structured code.
	const m = helperSrc.match(/catch \(err\) \{\s*console\.warn\(`\[MediaFix\] Transcoding skipped or failed[^)]*\);\s*\}/);
	assert(!m, "the old swallow-all catch is still present");
});

test("transcode attempts throw a coded media_transcode_failed error", () => {
	assert(helperSrc.includes('"media_transcode_failed"'), "coded transcode failure missing");
	assert(
		helperSrc.includes("ffmpegAvailable") && /if \(!ffmpegAvailable\)/.test(helperSrc),
		"missing-ffmpeg passthrough guard absent"
	);
});

test("retry policy knows the two new codes (no_audio_stream=stop, transcode=transient)", () => {
	assert(/no_audio_stream:\s*\{\s*permanent:\s*true/.test(policySrc), "no_audio_stream must be permanent/stop");
	assert(/media_transcode_failed:\s*\{\s*permanent:\s*false/.test(policySrc), "media_transcode_failed must be transient");
});

test("the retry loop prefers an explicit err.code over re-classifying the text", () => {
	// e.g. a thrown no_audio_stream must stop the ladder on attempt 1 instead of
	// rotating 8 configs against an error no client rotation can fix.
	assert(
		/err\.code\s*\|\|\s*err\.classified\s*\|\|\s*classifyYtDlpError/.test(helperSrc),
		"loop must use err.code || err.classified || classifyYtDlpError(...)"
	);
});

test("errorSanitizer has a user-facing message for media_transcode_failed", () => {
	// HINTS object keys are unquoted in source:  media_transcode_failed: "..."
	assert(/media_transcode_failed:\s*["']/.test(hintsSrc), "HINTS missing media_transcode_failed entry");
});

// ── Behavioral: structured errors now propagate out of the function ────────
test("audioOnly + no audio stream → throws no_audio_stream (not swallowed)", async () => {
	const { execFileSync } = await import("node:child_process");
	let ffmpegPresent = false;
	try {
		execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
		ffmpegPresent = true;
	} catch {}
	if (!ffmpegPresent) {
		console.log("   (skipped: ffmpeg not on PATH — passthrough is documented behavior)");
		return;
	}
	const mod = await import(path.join(projectRoot, "functions/cobaltHelper.js"));
	// A non-media garbage file: ffprobe can't parse it → no streams → the
	// audio-only branch must throw the structured error, not swallow it.
	const garbage = path.join(os.tmpdir(), `media_tx_garbage_${Date.now()}.mp4`);
	fs.writeFileSync(garbage, Buffer.from("this is definitely not a media file, just text bytes 0123"));
	let threw = null;
	try {
		const out = await mod.ensureWhatsAppCompatibleMedia(garbage, true);
		threw = { returned: out };
	} catch (e) {
		threw = e;
	} finally {
		try { fs.unlinkSync(garbage); } catch {}
	}
	assert(threw instanceof Error, `expected a thrown error, got ${JSON.stringify(threw)}`);
	assert.strictEqual(threw.code, "no_audio_stream", `expected no_audio_stream, got ${threw.code}`);
});

// ── Run + print ─────────────────────────────────────────────────────────────
for (const { name, fn } of runners) {
	try {
		await fn();
		passed++;
		results.push({ name, ok: true });
	} catch (err) {
		failed++;
		results.push({ name, ok: false, error: err.message });
	}
}
console.log("\n── Media Transcode Tests ──\n");
for (const r of results) {
	const icon = r.ok ? "✅" : "❌";
	console.log(`${icon} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ""}\n`);
process.exit(failed > 0 ? 1 : 0);
