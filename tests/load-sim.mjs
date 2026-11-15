// HIGH-CONCURRENCY LOAD SIMULATION (CLAUDE.md Step 5)
// Run with: node tests/load-sim.mjs
import assert from "node:assert";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const { DownloadQueue } = await import(path.join(root, "functions/downloadQueue.js"));
const { MessageQueue } = await import(path.join(root, "functions/messageQueue.js"));
const { makeSlidingWindowLimiter } = await import(path.join(root, "functions/slidingWindowLimiter.js"));

const report = [];
const note = (s) => report.push(s);
const hr = () => { const t = process.memoryUsage(); return { rssMB: +(t.rss / 1048576).toFixed(1) }; };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// 1. DownloadQueue: thousands of concurrent users, mixed DM + group senders
{
	const cap = 10;
	const q = new DownloadQueue({ maxConcurrent: cap, maxQueuedPerUser: 5, maxQueueLength: 200, stallThreshold: 60000, heartbeatCheckInterval: 5000, absoluteWaitMs: 120000 });
	const N = 3000;
	const start = hr();
	// Bucketed outcomes: named fields so the report reflects reality. Every
	// acquire either settles (a granted slot) or rejects with a coded error.
	const results = { ok: 0, dup: 0, userLimit: 0, full: 0, other: 0 };
	const codeToField = {
		queue_duplicate: "dup",
		queue_user_limit: "userLimit",
		queue_full: "full",
		queue_timeout: "other",
		queue_cancelled: "other",
	};
	const jobs = [];
	for (let u = 0; u < N; u++) {
		const chat = `group${u % 20}@g.us`;
		const sender = `${u}@s.whatsapp.net`;
		const url = `https://youtu.be/${u}`;
		for (let i = 0; i < 3; i++) {
			jobs.push(
				q.acquire(chat, url, sender)
					.then((r) => { results.ok++; return delay(2).then(() => q.release(r.jobId)); })
					.catch((e) => {
						results[codeToField[e?.code] || "other"]++;
					})
			);
		}
	}
	let peakQueue = 0;
	const poll = setInterval(() => {
		const s = q.getStats();
		peakQueue = Math.max(peakQueue, s.queued);
		if (s.active > cap) throw new Error(`INVARIANT: active(${s.active}) > cap(${cap})`);
		if (s.active < 0) throw new Error(`INVARIANT: active negative`);
	}, 5);
	await Promise.all(jobs);
	clearInterval(poll);
	const end = hr();
	// Every one of the N*3 acquires must have a verdict (settled or coded
	// rejection); "other" catching anything means an unexpected code leaked in.
	const settled =
		results.ok + results.dup + results.userLimit + results.full + results.other;
	assert.strictEqual(settled, N * 3, "DownloadQueue: not every op settled with a verdict");
	assert.strictEqual(results.other, 0, "DownloadQueue: unexpected rejection codes");
	// At least the cap*20 slots worth of grant capacity is exercised (slots
	// recycle as 2ms holds clear), and the second/third same-key submissions
	// for each user are rejected as duplicates.
	assert.ok(results.ok >= cap * 20, `DownloadQueue: only ${results.ok} grants (below cap*${20} capacity)`);
	assert.ok(results.dup > 0, "expected duplicate rejections for same-key re-submissions");
	assert.strictEqual(
		results.dup + results.userLimit + results.full,
		N * 3 - results.ok,
		"DownloadQueue: rejections do not sum to the non-granted ops"
	);
	note(`[DownloadQueue] ${N} users x3 = ${N * 3} ops -> ok=${results.ok} dup=${results.dup} userLimit=${results.userLimit} full=${results.full} other=${results.other}; peakQueue=${peakQueue}; endActive=${q.getStats().active} endJobs=${q.getStats().jobs}; mem+rss=${(end.rssMB - start.rssMB)}MB`);
	assert.strictEqual(q.getStats().active, 0, "DownloadQueue active did not drain to 0");
	assert.strictEqual(q.getStats().jobs, 0, "DownloadQueue job registry leaked entries");
	q.dispose?.();
}

// 2. MessageQueue: many chats, media timeouts + clear under load
{
	const mq = new MessageQueue({ maxConcurrent: 25, perChatMax: 5, mediaTimeoutMs: 200, textTimeoutMs: 200 });
	const CHATS = 400;
	const START = hr();
	const outcomes = { ok: 0, timeout: 0, cleared: 0, other: 0 };
	const tasks = [];
	for (let c = 0; c < CHATS; c++) {
		const chat = `chat${c}@g.us`;
		for (let i = 0; i < 6; i++) {
			tasks.push(
				mq.enqueue(chat, async () => {
					if (i === 5) { await delay(600); return "late"; }
					await delay(10 + Math.random() * 20);
					return "sent";
				}, i === 5 ? 2 : 1)
					.then(() => { outcomes.ok++; })
					.catch((e) => {
						if (e?.code === "send_timeout") outcomes.timeout++;
						else if (e?.code === "queue_cleared") outcomes.cleared++;
						else outcomes.other++;
					})
			);
		}
	}
	await delay(50);
	for (let c = CHATS - 40; c < CHATS; c++) mq.clearQueue(`chat${c}@g.us`);
	await Promise.all(tasks);
	await delay(800);
	const END = hr();
	const s = mq.getStats();
	note(`[MessageQueue] ${CHATS} chats x6 sends; ok=${outcomes.ok} timeout=${outcomes.timeout} cleared=${outcomes.cleared} other=${outcomes.other}; endActive=${s.totalActiveSends} endQueued=${s.totalQueued}; mem+rss=${(END.rssMB-START.rssMB)}MB`);
	assert.strictEqual(s.totalActiveSends, 0, "MessageQueue totalActiveSends did not drain to 0");
	assert.strictEqual(s.totalQueued, 0, "MessageQueue queue did not drain to 0");
	assert.strictEqual(outcomes.other, 0, "unexpected rejection codes in MessageQueue load test");
	mq.dispose?.();
}

// 3. Auth throttle: flood of unique keys - bounded memory, legit user OK
{
	const lim = makeSlidingWindowLimiter({ max: 10, windowMs: 60000, maxKeys: 1000 });
	const S = hr();
	for (let i = 0; i < 20000; i++) {
		for (let k = 0; k < 3; k++) lim.consume(`attacker-${i}`);
	}
	const size = lim.size();
	note(`[Throttle] 20k unique attacker keys (x3) -> store size=${size} (must stay ~<=1000)`);
	assert.ok(size <= 1000 + 10, `throttle store grew unbounded (${size})`);
	let allowed = 0;
	for (let i = 0; i < 10; i++) if (lim.consume("legit-user").allowed) allowed++;
	assert.strictEqual(allowed, 10, "legitimate user was throttled/locked out by the flood");
	const E = hr();
	note(`[Throttle] legit user ${allowed}/10 through; mem+rss=${(E.rssMB-S.rssMB)}MB`);
}

// 4. Hotspot: O(jobs) dedup + per-sender cap scan cost with many in-flight jobs.
// The queue's acquire() runs a linear scan over the whole job registry for both
// duplicate detection and the per-sender cap. With ~1500 jobs in flight that
// scan dominates per-op cost. We benchmark it and confirm the registry drains
// cleanly (no job leak). Cap is set above the backlog so nothing queues, which
// keeps the benchmark deterministic; the cap-constrained drain path is covered
// by section 1 (9000 ops through a cap of 10).
{
	const q = new DownloadQueue({ maxConcurrent: 2000, maxQueuedPerUser: 500, maxQueueLength: 5000, stallThreshold: 600000, heartbeatCheckInterval: 60000, absoluteWaitMs: 600000 });
	const N = 1500;
	const held = [];
	for (let u = 0; u < N; u++) {
		q.acquire(`g@g.us`, `url-${u}`, `s${u}@s.whatsapp.net`).then((r) => held.push(r.jobId));
	}
	await delay(30); // all N become in-flight (active)
	assert.strictEqual(held.length, N, `S4: expected ${N} in-flight, got ${held.length}`);
	note(`[Hotspot] ${N} in-flight jobs (active=${q.getStats().active}, registry=${q.getStats().jobs})`);

	// Time N new acquire() calls; each is an O(registry) scan. Fire them without
	// awaiting (self-recycling via .then) so the cap never blocks the loop.
	const t0 = process.hrtime.bigint();
	const trials = 200;
	for (let i = 0; i < trials; i++) {
		const p = q.acquire("g@g.us", `new-url-${i}`, `probe${i}@s.whatsapp.net`);
		p.then((r) => q.release(r.jobId)).catch(() => {});
	}
	const perAcquireMs = Number(process.hrtime.bigint() - t0) / trials / 1e6;
	note(`[Hotspot] new acquire() over ${N}-job registry ~ ${perAcquireMs.toFixed(3)}ms/op (dedup+cap scan)`);

	// Drain: release every held job; the probes already self-released.
	for (const j of held) q.release(j);
	await delay(50);
	const s = q.getStats();
	assert.strictEqual(s.active, 0, "hotspot active did not drain to 0");
	assert.strictEqual(s.jobs, 0, "job registry leaked entries after drain");
	q.dispose();
}

console.log("\n-- Load Simulation Report --\n");
for (const line of report) console.log(line);
console.log("\nAll invariants held (no counter overflow, no job leak, capped memory, no lockout).\n");
process.exit(0);
