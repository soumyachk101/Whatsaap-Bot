// Unit tests — slidingWindowLimiter (bounded brute-force throttle)
// Run with: node tests/sliding-window.test.js
//
// Fixes the unbounded-Map + shared-bucket problems of the old inline
// throttle: bounded key count (no memory DoS via spoofed keys), sliding
// window semantics, and a per-key cap that survives key rotation.

import assert from "node:assert";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

const { makeSlidingWindowLimiter } = await import(
	path.join(projectRoot, "functions/slidingWindowLimiter.js")
);

let passed = 0;
let failed = 0;
const results = [];
const runners = [];
function test(name, fn) {
	runners.push({ name, fn });
}

// ── sliding window ──────────────────────────────────────────────────────────
test("allows up to `max` consumptions within the window", () => {
	const lim = makeSlidingWindowLimiter({ max: 3, windowMs: 60000, maxKeys: 100 });
	assert.strictEqual(lim.consume("ip-a").allowed, true);
	assert.strictEqual(lim.consume("ip-a").allowed, true);
	assert.strictEqual(lim.consume("ip-a").allowed, true);
	assert.strictEqual(lim.consume("ip-a").allowed, false, "4th within window must be blocked");
});

test("blocked key reports a positive retryAfterMs", () => {
	const lim = makeSlidingWindowLimiter({ max: 1, windowMs: 60000, maxKeys: 100 });
	lim.consume("ip-a");
	const r = lim.consume("ip-a");
	assert.strictEqual(r.allowed, false);
	assert.ok(r.retryAfterMs > 0 && r.retryAfterMs <= 60000, `retryAfter=${r.retryAfterMs}`);
});

test("window expiry frees quota (time-based)", () => {
	let t0 = Date.now();
	const lim = makeSlidingWindowLimiter({ max: 1, windowMs: 40, maxKeys: 100, now: () => t0 });
	assert.strictEqual(lim.consume("ip").allowed, true);
	assert.strictEqual(lim.consume("ip").allowed, false);
	t0 += 50; // window passed
	assert.strictEqual(lim.consume("ip").allowed, true, "quota must free after the window");
});

test("keys are independent (one key's usage doesn't block another)", () => {
	const lim = makeSlidingWindowLimiter({ max: 1, windowMs: 60000, maxKeys: 100 });
	lim.consume("ip-1");
	assert.strictEqual(lim.consume("ip-2").allowed, true);
	assert.strictEqual(lim.consume("ip-1").allowed, false);
});

// ── bounded memory (finding #3b: unbounded Map under spoofed IPs) ────────
test("key count is bounded: old keys evict, memory can't grow unbounded", () => {
	const lim = makeSlidingWindowLimiter({ max: 100, windowMs: 60000, maxKeys: 50 });
	// Touch 100 distinct keys — the store must stay bounded at maxKeys+slack.
	for (let i = 0; i < 100; i++) lim.consume(`spoof-${i}`);
	const size = lim.size();
	assert.ok(size <= 50, `store grew to ${size}, must stay ≤ maxKeys(50)`);
});

test("a new unknown key is allowed (fail-open), not starved by eviction", () => {
	const lim = makeSlidingWindowLimiter({ max: 2, windowMs: 60000, maxKeys: 2 });
	lim.consume("k1");
	lim.consume("k2");
	// Eviction pressure: a fresh key must still work (we never block a
	// brand-new key just because the map is full — that would let an
	// attacker DoS everyone else's throttle slots).
	assert.strictEqual(lim.consume("k-fresh").allowed, true);
});

// ── wiring: routes/admin.js uses the limiter module (no inline unbounded Map) ─
import fs from "node:fs";
const adminSrc = fs.readFileSync(path.join(projectRoot, "routes/admin.js"), "utf8");

test("routes/admin.js uses the bounded sliding-window limiter", () => {
	assert(
		adminSrc.includes('from "../functions/slidingWindowLimiter.js"'),
		"limiter module not imported"
	);
	assert(adminSrc.includes("makeSlidingWindowLimiter"), "limiter not constructed");
	// The old unbounded inline structure must be gone.
	assert(!/authAttempts\s*=\s*new Map/.test(adminSrc), "inline unbounded authAttempts Map still present");
});

test("index.js trusts a proxy hop only when TRUST_PROXY is set", () => {
	const indexSrc = fs.readFileSync(path.join(projectRoot, "index.js"), "utf8");
	assert.match(indexSrc, /trustProxyEnabled\(\)/);
	assert.doesNotMatch(indexSrc, /app\.set\(\s*["']trust proxy["']\s*,\s*1\s*\)/);
	assert.match(adminSrc, /clientAddress/);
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
console.log("\n── Sliding Window Limiter Tests ──\n");
for (const r of results) {
	const icon = r.ok ? "✅" : "❌";
	console.log(`${icon} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ""}\n`);
process.exit(failed > 0 ? 1 : 0);
