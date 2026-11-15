// Unit tests — progressNotifier (rate-limited, non-blocking progress updates)
// Run with: node tests/progress-notifier.test.js

import assert from "node:assert";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

const { createProgressNotifier } = await import(
	path.join(projectRoot, "functions/progressNotifier.js")
);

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

test("no send function → tick is a no-op (never throws)", () => {
	const n = createProgressNotifier();
	assert.doesNotThrow(() => n.tick());
	assert.strictEqual(n.isMuted(), true);
});

test("first tick emits, throttled ticks do not", () => {
	const sent = [];
	const n = createProgressNotifier({
		send: (t) => sent.push(t),
		intervalMs: 10000,
		maxUpdates: 3,
	});
	n.tick(); // emits (first)
	n.tick(); // suppressed (within interval)
	n.tick(); // suppressed
	assert.strictEqual(sent.length, 1, `expected 1 send, got ${sent.length}`);
});

test("respects the maxUpdates cap", () => {
	const sent = [];
	const n = createProgressNotifier({
		send: (t) => sent.push(t),
		intervalMs: 0, // no throttling — cap is the only limiter
		maxUpdates: 2,
	});
	for (let i = 0; i < 10; i++) n.tick();
	assert.strictEqual(sent.length, 2, `expected 2 sends, got ${sent.length}`);
});

test("quiet prefix suppresses fast completions", () => {
	const sent = [];
	const n = createProgressNotifier({
		send: (t) => sent.push(t),
		intervalMs: 0,
		maxUpdates: 5,
		delayUntilMs: 60_000, // 60s quiet prefix
	});
	// A download that finishes in 2s should emit nothing.
	n.tick();
	assert.strictEqual(sent.length, 0, "fast completion must not announce");
});

test("a throwing send never propagates (non-blocking)", () => {
	const n = createProgressNotifier({
		send: () => {
			throw new Error("send exploded");
		},
		intervalMs: 0,
		maxUpdates: 1,
	});
	assert.doesNotThrow(() => n.tick());
});

test("reset() allows a fresh series of updates", () => {
	const sent = [];
	const n = createProgressNotifier({
		send: (t) => sent.push(t),
		intervalMs: 10000,
		maxUpdates: 1,
	});
	n.tick(); // 1
	assert.strictEqual(sent.length, 1);
	n.tick(); // capped
	assert.strictEqual(sent.length, 1);
	n.reset();
	n.tick(); // after reset, allowed again
	assert.strictEqual(sent.length, 2);
});

// ── Print results ───────────────────────────────────────────────────────────
console.log("\n── Progress Notifier Tests ──\n");
for (const r of results) {
	const icon = r.ok ? "✅" : "❌";
	console.log(`${icon} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ""}\n`);
process.exit(failed > 0 ? 1 : 0);
