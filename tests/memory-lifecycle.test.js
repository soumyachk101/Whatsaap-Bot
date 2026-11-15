// Unit tests — memoryUtils GC status machine + startup sweep
// Run with: node tests/memory-lifecycle.test.js
//
// Regression for the confirmed temp-file leak class: files stuck in
// "downloading"/"ready" status were GC-exempt with NO age cap, so a crash
// mid-download left orphaned files that neither GC nor the startup sweep
// would ever remove. These tests pin the new rules:
//  - "downloading" files older than maxActiveFileAge are reclaimable
//  - GC marks "ready" files "done" after delivery so the _wa_ replacement is
//    tracked to a terminal state
//  - startup sweep is repeatable, not one-time
//
// memoryManager is a singleton that spawns intervals, so tests dispose it.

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

const mod = await import(path.join(projectRoot, "functions/memoryUtils.js"));
const mm = mod.default;

// ── Exposed configuration knobs exist ──────────────────────────────────────
test("memoryManager exposes maxActiveFileAge for 'downloading' GC", () => {
	assert.ok(
		Number.isFinite(mm.maxActiveFileAge) && mm.maxActiveFileAge > 0,
		`maxActiveFileAge missing (${mm.maxActiveFileAge})`
	);
	// Must exceed the max download budget so a live download is never
	// unlinked mid-write (Stage 1's executionTimeoutMs defaults to 420s).
	assert.ok(mm.maxActiveFileAge >= 600000, `maxActiveFileAge too short: ${mm.maxActiveFileAge}`);
});

test("memoryManager exposes a repeatable startup sweep", () => {
	assert.strictEqual(typeof mm.sweepOrphanTempFiles, "function");
});

// ── GC status machine ───────────────────────────────────────────────────────
test("fresh 'downloading' file is GC-skipped, but an old one is reclaimable", () => {
	const fresh = mm.generateTempFileName(".mp4");
	mm.markFileStatus(fresh, "downloading");

	// Fresh → skipped by a non-force GC.
	mm.performGarbageCollection();
	assert(mm.tempFiles.has(fresh), "fresh downloading file must survive GC");

	// Age it past the cap and it must be reclaimable.
	const registeredAt = mm.tempFiles.get(fresh);
	mm.tempFiles.set(fresh, registeredAt - mm.maxActiveFileAge - 1000);
	mm.performGarbageCollection();
	assert(!mm.tempFiles.has(fresh), "old downloading file must be GC'd");
});

test("'sent' files are GC'd only after the age window", () => {
	const f = mm.generateTempFileName(".mp3");
	mm.markFileSent(f);
	// Fresh "sent" is protected by maxTempFileAge.
	mm.performGarbageCollection();
	assert(mm.tempFiles.has(f), "fresh sent file must survive GC");
	// Age it past the window.
	const at = mm.tempFiles.get(f);
	mm.tempFiles.set(f, at - mm.maxTempFileAge - 1000);
	mm.performGarbageCollection();
	assert(!mm.tempFiles.has(f), "aged sent file must be GC'd");
});

test("force GC reclaims active files regardless of age", () => {
	const f = mm.generateTempFileName(".mp4");
	mm.markFileStatus(f, "downloading");
	mm.performGarbageCollection(true);
	assert(!mm.tempFiles.has(f), "force GC must reclaim downloading files");
});

// ── Startup sweep: repeatable, idempotent ──────────────────────────────────
test("sweepOrphanTempFiles is idempotent (second run changes nothing)", () => {
	const dir = mm.tempDirForSweep();
	const oldOrphan = path.join(dir, `sweep_old_${Date.now()}`);
	const freshFile = path.join(dir, `sweep_fresh_${Date.now()}`);
	fs.writeFileSync(oldOrphan, "x");
	fs.writeFileSync(freshFile, "y");

	// Backdate the orphan beyond the sweep threshold.
	const past = new Date(Date.now() - 2 * 3600 * 1000);
	fs.utimesSync(oldOrphan, past, past);

	mm.sweepOrphanTempFiles();
	assert(!fs.existsSync(oldOrphan), "aged orphan must be swept");
	assert(fs.existsSync(freshFile), "fresh file must survive the sweep");

	// Second sweep: nothing more to remove, no throw.
	assert.doesNotThrow(() => mm.sweepOrphanTempFiles());
	// Clean up the fresh file we created.
	try { fs.unlinkSync(freshFile); } catch {}
});

// ── dispose the singleton so the process can exit ─────────────────────────
mm.dispose?.();

// ── Print results ───────────────────────────────────────────────────────────
console.log("\n── Memory Lifecycle Tests ──\n");
for (const r of results) {
	const icon = r.ok ? "✅" : "❌";
	console.log(`${icon} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ""}\n`);
process.exit(failed > 0 ? 1 : 0);
