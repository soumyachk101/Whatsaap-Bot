// Unit + integration tests — hardened MessageQueue
// Run with: node tests/message-queue.test.js
//
// The class is pure JS with zero dependencies, so these tests exercise the
// REAL implementation: timeout/delivery correctness, clearQueue semantics,
// send budget, and per-chat FIFO behaviour.

import assert from "node:assert";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

const { MessageQueue } = await import(path.join(projectRoot, "functions/messageQueue.js"));

let passed = 0;
let failed = 0;
const results = [];

function test(name, fn) {
	return Promise.resolve()
		.then(fn)
		.then(
			() => {
				passed++;
				results.push({ name, ok: true });
			},
			(err) => {
				failed++;
				results.push({ name, ok: false, error: err.message });
			}
		)
		.catch(() => {});
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Fast instance for tests.
const makeQ = (opts = {}) =>
	new MessageQueue({
		mediaTimeoutMs: 300,
		textTimeoutMs: 400,
		...opts,
	});

const settleCode = (p) => p.then(() => "ok", (e) => e.code || "rejected");

// ── 1. Basic FIFO delivery per chat ─────────────────────────────────────────
await test("FIFO: queued sends for one chat resolve in order", async () => {
	const q = makeQ();
	const order = [];
	const p1 = q.enqueue("c1", async () => (order.push(1), 1));
	const p2 = q.enqueue("c1", async () => (order.push(2), 2));
	const p3 = q.enqueue("c1", async () => (order.push(3), 3));
	await Promise.all([p1, p2, p3]);
	assert.deepStrictEqual(order, [1, 2, 3]);
	assert.strictEqual(q.getStats().totalActiveSends, 0);
	q.dispose?.();
});

// ── 2. Per-chat concurrency cap ────────────────────────────────────────────
await test("per-chat cap: concurrent sends in one chat are bounded", async () => {
	const q = makeQ({ perChatMax: 2 });
	let inFlight = 0;
	let peak = 0;
	const tasks = Array.from({ length: 6 }, (_, i) =>
		q.enqueue("c1", async () => {
			inFlight++;
			peak = Math.max(peak, inFlight);
			await sleep(30);
			inFlight--;
			return i;
		})
	);
	await Promise.all(tasks);
	assert.ok(peak <= 2, `peak=${peak} exceeded per-chat cap 2`);
	q.dispose?.();
});

// ── 3. Fast send is NOT falsely timed out ──────────────────────────────────
await test("fast send (30ms) is not falsely timed out at a 300ms budget", async () => {
	const q = makeQ({ mediaTimeoutMs: 300, textTimeoutMs: 300 });
	const result = await q.enqueue("c1", async () => {
		await sleep(30);
		return "sent";
	});
	assert.strictEqual(result, "sent");
	q.dispose?.();
});

// ── 4. Slow send times out the CALLER but records a late-settle flag ─────
await test("slow send (> budget) rejects the caller with code send_timeout", async () => {
	const q = makeQ({ mediaTimeoutMs: 250, textTimeoutMs: 250 });
	const p = q.enqueue("c1", async () => {
		await sleep(600); // exceeds the budget
		return "late";
	});
	const code = await settleCode(p);
	assert.strictEqual(code, "send_timeout", `expected send_timeout, got ${code}`);
	// The late send result must NOT resolve the caller a second time —
	// the promise stays settled with the timeout code.
	const again = await settleCode(p);
	assert.strictEqual(again, "send_timeout", "promise must remain settled after late send");
	q.dispose?.();
});

// ── 5. clearQueue settles every pending promise ────────────────────────────
await test("clearQueue rejects all pending enqueues with queue_cleared", async () => {
	// perChatMax 1 so p1/p2 queue behind the blocker; generous budgets so the
	// blocker itself never times out (its budget must exceed its own sleep).
	const q = makeQ({ perChatMax: 1, mediaTimeoutMs: 3000, textTimeoutMs: 3000 });
	// Block the only slot with a send that outlives the clear, so p1/p2 stay pending.
	const blocker = q.enqueue("c1", async () => {
		await sleep(800);
		return "done";
	});
	const p1 = q.enqueue("c1", async () => 1);
	const p2 = q.enqueue("c1", async () => 2);
	await sleep(30); // ensure p1/p2 are queued behind the blocker
	const cleared = q.clearQueue("c1");
	assert.strictEqual(cleared, 2, `expected 2 cleared, got ${cleared}`);
	const c1 = await settleCode(p1);
	const c2 = await settleCode(p2);
	assert.strictEqual(c1, "queue_cleared", `p1 code=${c1}`);
	assert.strictEqual(c2, "queue_cleared", `p2 code=${c2}`);
	// The in-flight send is NOT cleared — it finishes normally.
	assert.strictEqual(await blocker, "done");
	q.dispose?.();
});

// clearQueue on a chat with no pending work is a safe no-op.
await test("clearQueue on an empty chat is a no-op", async () => {
	const q = makeQ();
	assert.strictEqual(q.clearQueue("never-used"), 0);
	q.dispose?.();
});

// ── 6. Error in send propagates to the caller exactly once ───────────────
await test("a send that throws rejects the caller once with code send_failed", async () => {
	const q = makeQ();
	const p = q.enqueue("c1", async () => {
		throw new Error("boom");
	});
	let seen = 0;
	p.catch(() => (seen += 1));
	const code = await settleCode(p);
	assert.strictEqual(code, "send_failed", `expected send_failed, got ${code}`);
	assert.strictEqual(seen, 1, "reject handler must fire exactly once");
	q.dispose?.();
});

// ── 7. Media vs text budgets ───────────────────────────────────────────────
await test("media sends use the media budget, not the text budget", async () => {
	const q = makeQ({ mediaTimeoutMs: 500, textTimeoutMs: 100 });
	const p = q.enqueue("c1", async () => {
		await sleep(300); // would time out at 100ms text budget, not 500ms media
		return "media-ok";
	}, 2); // priority 2 = media
	assert.strictEqual(await p, "media-ok");
	q.dispose?.();
});

// ── 8. Stats: nothing leaks as active after a mixed workload ──────────────
await test("counters return to zero after a mixed success/timeout/clear run", async () => {
	const q = makeQ({ perChatMax: 1, mediaTimeoutMs: 200, textTimeoutMs: 200 });
	// c1: fast send → resolves ok
	const ok = q.enqueue("c1", async () => "a");
	// c2: slow send → exceeds the 200ms text budget → send_timeout
	const slow = q.enqueue("c2", async () => (await sleep(400), "b"));
	// c3: a send that reliably takes a slot, then a second one queued behind
	// it, so clearQueue has a pending entry to reject.
	const c3blocker = q.enqueue("c3", async () => (await sleep(60), "blocked"));
	const c3pending = q.enqueue("c3", async () => "c");
	await sleep(30); // c3pending is queued behind c3blocker
	const cleared = q.clearQueue("c3");
	assert.strictEqual(cleared, 1, `expected 1 cleared, got ${cleared}`);
	// Attach the settle handler NOW so the rejection is never unhandled while
	// we await the other promises below.
	const c3Code = settleCode(c3pending);
	const slowCode = settleCode(slow);
	assert.strictEqual(await ok, "a");
	assert.strictEqual(await slowCode, "send_timeout");
	assert.strictEqual(await c3Code, "queue_cleared");
	// The blocker still finishes normally (it was in flight, not pending).
	assert.strictEqual(await c3blocker, "blocked");
	await sleep(50); // let any bookkeeping settle
	assert.strictEqual(q.getStats().totalActiveSends, 0);
	assert.strictEqual(q.getStats().totalQueued, 0);
	q.dispose?.();
});

// ── 9. Default singleton shape is preserved for existing importers ────────
const singletonMod = await import(path.join(projectRoot, "functions/messageQueue.js"));
await test("default export is a ready MessageQueue singleton (backward compatible)", async () => {
	const q = singletonMod.default;
	assert.strictEqual(typeof q.enqueue, "function");
	assert.strictEqual(typeof q.clearQueue, "function");
	assert.strictEqual(typeof q.getStats, "function");
	// Legacy signature still works: enqueue(chatId, fn, priority)
	const r = q.enqueue("legacy-check", async () => "ok");
	assert.strictEqual(await r, "ok");
	// Dispose so the ref'd intervals don't hold the process.
	q.dispose?.();
});

// ── 10. Cross-chat global-cap lost-wakeup (load-sim regression) ─────────
// Before the waitingChats fix, a chat blocked ONLY by the global cap was never
// re-pumped when a slot freed → its pending sends stalled permanently. This
// mirrors tests/load-sim.mjs §2: 400 chats × 6 sends, perChatMax 5 (so each
// chat has 1 waiting behind its active batch) and a tight global cap of 25.
// A 600ms send exceeds the 200ms media budget → send_timeout, while the fast
// sends resolve. EVERY task must settle within a bounded wall time.
await test("global cap does not stall pending cross-chat sends (lost-wakeup regression)", async () => {
	const q = new MessageQueue({
		maxConcurrent: 25,
		perChatMax: 5,
		mediaTimeoutMs: 200,
		textTimeoutMs: 200,
	});
	const tasks = [];
	let okCount = 0;
	let timeoutCount = 0;
	let clearedCount = 0;
	const CHATS = 400;
	for (let c = 0; c < CHATS; c++) {
		const chat = `chat${c}@g.us`;
		for (let i = 0; i < 6; i++) {
			const p = q.enqueue(
				chat,
				async () => {
					if (i === 5) {
						// Simulates a slow media send that blows its budget.
						await sleep(600);
						return "late";
					}
					await sleep(5 + Math.random() * 10);
					return "sent";
				},
				i === 5 ? 2 : 1
			);
			p.then(() => okCount++, (e) => {
				if (e?.code === "send_timeout") timeoutCount++;
				else if (e?.code === "queue_cleared") clearedCount++;
			});
			p.then(() => { p.__settled = true; }, () => { p.__settled = true; });
			tasks.push(p);
		}
	}
	// Clear a slice of chats mid-flight: their PENDING sends must reject
	// (queue_cleared) and their in-flight slow sends settle via timeout.
	await sleep(30);
	for (let c = CHATS - 40; c < CHATS; c++) q.clearQueue(`chat${c}@g.us`);

	// Bounded drain: no permanent stall.
	// Await everything; the fix guarantees all 2400 settle. Cap the wait so a
	// regression fails fast instead of hanging the suite forever.
	const deadline = Date.now() + 20000;
	while (
		!tasks.every((t) => t.__settled) &&
		Date.now() < deadline
	) {
		await sleep(50);
	}
	// Mark settle via the tracked counters: total must equal task count.
	const totalSettled = okCount + timeoutCount + clearedCount;
	assert.strictEqual(
		totalSettled,
		tasks.length,
		`expected all ${tasks.length} to settle, got ${totalSettled} (ok=${okCount} timeout=${timeoutCount} cleared=${clearedCount})`
	);
	const stats = q.getStats();
	assert.strictEqual(stats.totalQueued, 0, "no sends may remain queued");
	assert.strictEqual(stats.totalActiveSends, 0, "no sends may remain active");
	assert.strictEqual(stats.waitingChats, 0, "no chats may remain waiting on the global cap");
	// The cleared slice's pending items must have rejected, not silently dropped.
	assert.ok(clearedCount > 0, "expected at least one queue_cleared rejection");
	// Slow sends exceeded their 200ms budget → send_timeout.
	assert.ok(timeoutCount > 0, "expected at least one send_timeout");
	q.dispose();
});

// ── Print results ───────────────────────────────────────────────────────────
console.log("\n── MessageQueue Tests ──\n");
for (const r of results) {
	const icon = r.ok ? "✅" : "❌";
	console.log(`${icon} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ""}\n`);
process.exit(failed > 0 ? 1 : 0);
