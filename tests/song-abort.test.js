// Unit tests — song.js passes AbortController signal + queue heartbeat into
// every download call, so a 240s watchdog abort kills the underlying pipeline
// (no orphaned 12-minute yt-dlp storms) and queued entries can't stall-reject.
// Run with: node tests/song-abort.test.js
//
// song.js pulls in yt-search (no local node_modules in this checkout), so the
// wiring is verified by source inspection, matching tests/cobalt-fixes.test.js.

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

const songSrc = fs.readFileSync(path.join(projectRoot, "commands/group/members/song.js"), "utf8");
const mp3Src = fs.readFileSync(path.join(projectRoot, "commands/public/mp3.js"), "utf8");

// ── The downloadViaCobalt call in song.js ─────────────────────────────────────
// Before the fix: downloadViaCobalt(URL, null, true) — no signal, no heartbeat.
// After: it must pass a signal + a queue-heartbeat callback. Calls may be
// single- or multi-line; slice from the call's start to the matching close.
const callText = (src, marker) => {
	const i = src.indexOf(marker);
	if (i === -1) return "";
	// Walk forward counting parens to find the call's real closing ")".
	let depth = 0;
	let j = i + marker.length - 1; // at the opening "("
	for (; j < src.length; j++) {
		const ch = src[j];
		if (ch === "(") depth++;
		else if (ch === ")") {
			depth--;
			if (depth === 0) break;
		}
	}
	return src.slice(i, j + 1);
};

test("song.js passes the abort signal into downloadViaCobalt", () => {
	const call = callText(songSrc, "downloadViaCobalt(");
	assert.ok(call.length > 0, "downloadViaCobalt call not found");
	assert(call.includes("msgInfoObj?.signal"), `no signal in call: ${call}`);
});

test("song.js passes a heartbeat callback into downloadViaCobalt", () => {
	const call = callText(songSrc, "downloadViaCobalt(");
	// Accept either legacy heartbeat(from) or the job-targeted heartbeat(from, job).
	assert(
		/downloadQueue\.heartbeat\(from(,|[\s)]|[\)\s])/i.test(call),
		`no heartbeat in call: ${call}`
	);
});

test("song.js passes the abort signal into the SoundCloud fallback", () => {
	const call = callText(songSrc, "downloadWithYtDlp(");
	assert.ok(call.length > 0, "SoundCloud fallback call not found");
	assert(call.includes("scsearch1:"), "call is not the scsearch fallback");
	assert(call.includes("msgInfoObj?.signal"), `no signal in fallback: ${call}`);
});

// ── The catch path must preserve the userNotified dedup contract ────────────
test("song.js catch path sets err.userNotified and rethrows", () => {
	assert(songSrc.includes("err.userNotified = true"), "userNotified not set on error");
	// Re-throw so getMessagesEvent suppresses the duplicate generic message.
	const catchIdx = songSrc.indexOf("catch (err)");
	assert(catchIdx !== -1, "outer catch not found");
	const catchBody = songSrc.slice(catchIdx, songSrc.indexOf("finally"));
	assert(catchBody.includes("throw err"), "catch path does not rethrow");
});

test("song.js catch path suppresses the duplicate message on cancellation", () => {
	// When the 240s watchdog aborts the signal, runHandler already sends
	// "Command Timeout" + sets userNotified. song.js must NOT also send a
	// "❌ Download was cancelled" line. Guard: skip notify when cancelled or
	// when userNotified is already set by an upstream handler.
	const catchIdx = songSrc.indexOf("catch (err)");
	const catchBody = songSrc.slice(catchIdx, songSrc.indexOf("finally"));
	assert(
		catchBody.includes("err.code === \"cancelled\"") || catchBody.includes('err.code === "cancelled"'),
		"catch path has no cancellation guard"
	);
	assert(
		catchBody.includes("err.userNotified === true") || catchBody.includes("err.userNotified") && catchBody.includes("return") || /if \(\s*err\.userNotified\s*===?\s*true\s*\)/.test(catchBody),
		"catch path has no userNotified dedup guard"
	);
});

// ── Regression: mp3.js delegates to download.js ──────────────────────────────
test("mp3.js delegates to download.js handler (no duplicate logic)", () => {
	assert.ok(mp3Src.includes("download.js"), "mp3.js should import download.js");
	assert.ok(mp3Src.includes("handler"), "mp3.js should call download.js handler");
});

// ── Print results ───────────────────────────────────────────────────────────
console.log("\n── song.js Abort Wiring Tests ──\n");
for (const r of results) {
	const icon = r.ok ? "✅" : "❌";
	console.log(`${icon} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ""}\n`);
process.exit(failed > 0 ? 1 : 0);
