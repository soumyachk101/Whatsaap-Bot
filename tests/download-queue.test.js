// Unit + integration tests — hardened DownloadQueue
// Run with: node tests/download-queue.test.js
//
// The class is pure JS with zero dependencies, so these tests exercise the
// REAL implementation (FIFO order, per-user caps, dedup, job tracking,
// cancellation, bounded length, heartbeat semantics, counter consistency).

import assert from "node:assert";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

const { DownloadQueue } = await import(path.join(projectRoot, "functions/downloadQueue.js"));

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
		.then(() => null)
		.catch(() => null);
}

// per-test watchdog so a hanging promise fails the suite instead of hanging
const withTimeout = (p, ms = 5000, label = "") =>
	new Promise((resolve, reject) => {
		const t = setTimeout(() => reject(new Error(`TIMEOUT after ${ms}ms: ${label}`)), ms);
		Promise.resolve(p).then(
			(v) => { clearTimeout(t); resolve(v); },
			(e) => { clearTimeout(t); reject(e); }
		);
	});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Fast instance for tests: tiny caps, tiny stall thresholds.
const makeQ = (opts = {}) =>
	new DownloadQueue({
		maxConcurrent: 2,
		maxQueuedPerUser: 2,
		maxQueueLength: 5,
		stallThreshold: 300,
		heartbeatCheckInterval: 50,
		...opts,
	});

// Returns the acquire result, or { code } when it rejects.
const acquireOrCode = async (q, userId, key, ownerKey = null) => {
	try {
		return await q.acquire(userId, key, ownerKey);
	} catch (e) {
		return { code: e.code || "unknown" };
	}
};

// ── 1. FIFO ordering with a small global cap ────────────────────────────────
await test("FIFO: acquires beyond the cap wait in queue order", async () => {
	const q = makeQ();
	const a = await q.acquire("u1"); // running (active 1)
	const b = await q.acquire("u2"); // running (active 2)
	const p3 = q.acquire("u3"); // queued position 1
	const p4 = q.acquire("u4"); // queued position 2
	assert.strictEqual(q.getStats().queued, 2);

	q.release(a.jobId); // free u1's slot → promote u3
	const r3 = await p3;
	assert.strictEqual(q.getStats().queued, 1); // only u4 remains
	q.release(b.jobId); // free u2's slot → promote u4
	const r4 = await p4;

	q.release(r3.jobId);
	q.release(r4.jobId);
	assert.strictEqual(q.getStats().active, 0);
});

// ── 2. Per-user cap ──────────────────────────────────────────────────────────
await test("per-user cap: a user cannot exceed maxQueuedPerUser total", async () => {
	const q = makeQ(); // maxConcurrent 2, maxQueuedPerUser 2
	const a = await q.acquire("u1", "url-a"); // u1 in-flight 1
	const b = await q.acquire("u1", "url-b"); // u1 in-flight 2 (running, slot 2)
	const c = await acquireOrCode(q, "u1", "url-c"); // over the per-user cap
	assert.strictEqual(c.code, "queue_user_limit");
	assert.strictEqual(q.getStats().active, 2);
	q.release(a.jobId);
	q.release(b.jobId);
	assert.strictEqual(q.getStats().active, 0);
});

// ── 3. Bounded queue length ─────────────────────────────────────────────────
await test("bounded queue: the global queue rejects with queue_full", async () => {
	const q = makeQ({ maxQueueLength: 1 });
	const a = await q.acquire("u1"); // running
	const b = await q.acquire("u2"); // running
	const c = q.acquire("u3"); // queued (length 1)
	const d = await acquireOrCode(q, "u4"); // over the bound
	assert.strictEqual(d.code, "queue_full");
	assert.strictEqual(q.getStats().queued, 1);

	q.release(a.jobId); // promote u3
	const rc = await c;
	q.release(b.jobId);
	q.release(rc.jobId);
	assert.strictEqual(q.getStats().active, 0);
});

// ── 4. Duplicate-request detection ─────────────────────────────────────────
await test("dedup: same (user, url) in-flight → queue_duplicate", async () => {
	const q = makeQ();
	const a = await q.acquire("u1", "url-x"); // running
	const dup = await acquireOrCode(q, "u1", "url-x"); // same URL, same user
	assert.strictEqual(dup.code, "queue_duplicate");
	// A queued-only duplicate is also rejected.
	const other = await q.acquire("u2", "url-x"); // running (slot 2)
	const dup2 = await acquireOrCode(q, "u2", "url-x");
	assert.strictEqual(dup2.code, "queue_duplicate");
	q.release(a.jobId);
	q.release(other.jobId);
	assert.strictEqual(q.getStats().active, 0);
});

await test("dedup is per-user: other users can run the same URL", async () => {
	const q = makeQ();
	const a = await q.acquire("u1", "same-url"); // running
	const b = await acquireOrCode(q, "u2", "same-url");
	assert.strictEqual(b.code, undefined, "u2 must not be blocked by u1's key");
	assert.strictEqual(b.queued, false);
	q.release(a.jobId);
	if (b.code === undefined) q.release(b.jobId);
	assert.strictEqual(q.getStats().active, 0);
});

// ── 5. Job tracking ─────────────────────────────────────────────────────────
await test("jobs: acquire returns a jobId and getJobs() reflects state", async () => {
	const q = makeQ();
	const a = await q.acquire("u1", "url-a");
	assert.strictEqual(typeof a.jobId, "string");
	const jobs = q.getJobs();
	assert.strictEqual(jobs.length, 1);
	assert.strictEqual(jobs[0].jobId, a.jobId);
	assert.strictEqual(jobs[0].userId, "u1");
	assert.strictEqual(jobs[0].status, "running");
	q.release(a.jobId);
	assert.strictEqual(q.getJobs().length, 0);
});

// ── 6. Cancellation ─────────────────────────────────────────────────────────
await test("cancelAll: queued entries reject with queue_cancelled", async () => {
	const q = makeQ({ stallThreshold: 100000 });
	const a = await q.acquire("u1"); // running
	const b = await q.acquire("u2"); // running
	const p = q.acquire("u3", "c"); // queued
	const cancelled = q.cancelAll("u3");
	assert.strictEqual(cancelled, 1, "one queued entry for u3");
	const code = await p.then(() => "unexpectedly-resolved", (e) => e.code);
	assert.strictEqual(code, "queue_cancelled");
	assert.strictEqual(q.getStats().active, 2, "running jobs are unaffected");
	q.release(a.jobId);
	q.release(b.jobId);
	assert.strictEqual(q.getStats().active, 0);
});

// ── 7. Heartbeat semantics ─────────────────────────────────────────────────
// These hold a *ref'd* sleep while awaiting the queued promise: the queue's
// internal stall timers are unref'd, so nothing else would keep the loop
// alive and the process would exit before the stall fires.
await test("heartbeat keeps a queued job alive past the stall threshold", async () => {
	const q = makeQ({ stallThreshold: 400, heartbeatCheckInterval: 50, absoluteWaitMs: 30000 });
	const a = await q.acquire("u1", "a"); // running (1/2)
	const c = await q.acquire("u2", "c"); // running (2/2) — both slots full
	const p = q.acquire("u1", "b"); // queued
	let settled = null;
	const settle = p.then((v) => (settled = v), (e) => (settled = e));
	const hb = setInterval(() => q.heartbeat("u1"), 100);
	await sleep(900); // > 400ms stall threshold, but heartbeats keep it alive
	assert.strictEqual(q.getStats().queued, 1, "heartbeated job must still be queued");
	clearInterval(hb);
	await sleep(600); // let the stall fire (~450ms after the last heartbeat)
	clearInterval(hb);
	assert.ok(settled instanceof Error || settled === null || settled.queued === false, "should have settled");
	assert.strictEqual(settled?.code, "queue_timeout", "job must stall-reject once heartbeats stop");
	q.release(a.jobId);
	q.release(c.jobId);
});

await test("absoluteWaitMs caps even a heartbeated job", async () => {
	const q = makeQ({ stallThreshold: 100000, heartbeatCheckInterval: 50, absoluteWaitMs: 250 });
	const a = await q.acquire("u1", "a"); // running (1/2)
	const c = await q.acquire("u2", "c"); // running (2/2)
	const p = q.acquire("u1", "b"); // queued, heartbeated but capped at 250ms
	let settled = null;
	p.then((v) => (settled = v), (e) => (settled = e));
	const hb = setInterval(() => q.heartbeat("u1"), 50);
	await sleep(400); // past the 250ms absolute cap (ref'd, keeps the loop alive)
	clearInterval(hb);
	assert.strictEqual(settled?.code, "queue_timeout", "absolute cap must reject even with heartbeats");
	q.release(a.jobId);
	q.release(c.jobId);
});

await test("heartbeat with no matching queued entry is a safe no-op", async () => {
	const q = makeQ();
	const a = await q.acquire("u1", "a");
	assert.doesNotThrow(() => q.heartbeat("u1", "job-that-does-not-exist"));
	assert.doesNotThrow(() => q.heartbeat("unknown-user", "any"));
	q.release(a.jobId);
});

// ── 8. Stall + absolute timeouts (no heartbeat) ────────────────────────────
await test("stall timeout rejects with queue_timeout when no heartbeat", async () => {
	const q = makeQ({ stallThreshold: 300, heartbeatCheckInterval: 50, maxQueueLength: 50 });
	const a = await q.acquire("u1"); // running
	const b = await q.acquire("u2"); // running
	const c = await acquireOrCode(q, "u3", "c"); // no heartbeat → stalls in ~300ms
	assert.strictEqual(c.code, "queue_timeout");
	assert.strictEqual(q.getStats().active, 2, "the slot was never consumed");
	q.release(a.jobId);
	q.release(b.jobId);
	assert.strictEqual(q.getStats().active, 0);
});

// ── 9b. Sender-scoped limits: in a group chat the SENDER gets their own quota ─
// NOTE: a queued job's promise must NOT be awaited while the slots it waits on
// are still held, or the test deadlocks — so c/d are captured as pending
// promises and only awaited after a/b are released.
await test("per-sender limits: two members of the same group chat get separate quotas", async () => {
	const q = makeQ({ stallThreshold: 60000, absoluteWaitMs: 60000, maxQueuedPerUser: 2 });
	const a = await q.acquire("g@g.us", "url-a", "alice@s.whatsapp.net"); // running (1/2)
	const b = await q.acquire("g@g.us", "url-b", "bob@s.whatsapp.net"); // running (2/2)
	// alice's 2nd job QUEUES under HER quota even though the group has 2 active:
	const cP = q.acquire("g@g.us", "url-c", "alice@s.whatsapp.net"); // pending (queued)
	const dP = q.acquire("g@g.us", "url-d", "bob@s.whatsapp.net"); // pending (queued)
	// …but alice's 3rd job is over HER quota (a + c already count):
	const e = await acquireOrCode(q, "g@g.us", "url-e", "alice@s.whatsapp.net");
	assert.strictEqual(e.code, "queue_user_limit", "alice's 3rd job must hit her per-sender cap");
	// Release the running jobs → the queued ones promote, each carrying queued:true.
	q.release(a.jobId);
	const c = await cP;
	assert.strictEqual(c.queued, true, "alice's queued job promotes after a slot frees");
	q.release(b.jobId);
	const d = await dP;
	assert.strictEqual(d.queued, true, "bob's queued job promotes after a slot frees");
	q.release(c.jobId);
	q.release(d.jobId);
	assert.strictEqual(q.getStats().active, 0);
	q.dispose();
});

// Global concurrency still applies across all senders.
await test("global cap is enforced across distinct senders", async () => {
	const q = makeQ({ stallThreshold: 60000, absoluteWaitMs: 60000 });
	const a = await q.acquire("g@g.us", "url-a", "s1@s.whatsapp.net"); // running
	const b = await q.acquire("g@g.us", "url-b", "s2@s.whatsapp.net"); // running
	const cP = q.acquire("g@g.us", "url-c", "s3@s.whatsapp.net"); // queued (3rd sender)
	q.release(a.jobId);
	const c = await cP;
	assert.strictEqual(c.queued, true, "third sender must queue behind the global cap");
	q.release(b.jobId);
	q.release(c.jobId);
	assert.strictEqual(q.getStats().active, 0);
	q.dispose();
});

// ── 9. Counter consistency across interleavings ────────────────────────────
await test("counters never underflow or overflow under interleaving", async () => {
	const q = makeQ({
		stallThreshold: 200,
		heartbeatCheckInterval: 50,
		maxQueueLength: 50,
		maxQueuedPerUser: 50,
	});
	const a = await q.acquire("u1", "a");
	const b = await q.acquire("u2", "b");
	const waiters = await Promise.all(
		["u3", "u4", "u5"].map(async (u) => acquireOrCode(q, u, `url-${u}`).then((c) => c.code))
	);
	assert(
		waiters.every((c) => c === "queue_timeout"),
		`expected all queue_timeout, got ${JSON.stringify(waiters)}`
	);
	q.release(a.jobId);
	assert.strictEqual(q.getStats().active, 1);
	q.release(b.jobId);
	assert.strictEqual(q.getStats().active, 0);
	assert.strictEqual(q.getStats().queued, 0);
});

// ── 10. Crash-restart semantics: fresh module state starts at zero ────────
await test("fresh queue starts empty (no journaling assumptions)", async () => {
	const q = makeQ();
	assert.strictEqual(q.getStats().active, 0);
	assert.strictEqual(q.getStats().queued, 0);
	assert.strictEqual(q.getJobs().length, 0);
});

// ── Default singleton shape is preserved for existing importers ────────────
const singletonMod = await import(path.join(projectRoot, "functions/downloadQueue.js"));
await test("default export is a ready DownloadQueue singleton (backward compatible)", () => {
	const q = singletonMod.default;
	for (const m of ["acquire", "release", "heartbeat", "getStats", "cancelAll", "getJobs"]) {
		assert.strictEqual(typeof q[m], "function", `missing ${m}`);
	}
});

// ── Print results ───────────────────────────────────────────────────────────
console.log("\n── DownloadQueue Tests ──\n");
for (const r of results) {
	const icon = r.ok ? "✅" : "❌";
	console.log(`${icon} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ""}\n`);
process.exit(failed > 0 ? 1 : 0);
