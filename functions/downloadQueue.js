/**
 * Download queue with controlled concurrency, per-user limits, duplicate
 * detection, job tracking, and cancellation.
 *
 * Backward-compatible singleton API (existing call sites):
 *   downloadQueue.acquire(userId)            → promise { queued, position, jobId }
 *   downloadQueue.heartbeat(userId)         → extends the user's OLDEST queued job
 *   downloadQueue.release()                  → frees one active slot
 *
 * Extended API:
 *   acquire(userId, key)  — `key` (e.g. normalized URL) enables duplicate
 *                           detection; a second in-flight (user, key) rejects
 *                           with code "queue_duplicate".
 *   heartbeat(userId, jobId) — target a specific queued job.
 *   release(jobId)       — free a slot and mark the job done.
 *   cancelAll(userId)    — reject all of a user's QUEUED entries with code
 *                           "queue_cancelled" (running jobs untouched).
 *   getJobs()            — snapshot of running/queued jobs.
 *
 * Rejection codes (error.code):
 *   "queue_full"        — global bounded queue at capacity
 *   "queue_user_limit"  — per-user total (running + queued) at capacity
 *   "queue_duplicate"   — same (user, key) already in flight
 *   "queue_timeout"     — stalled without heartbeat / absolute wait cap
 *   "queue_cancelled"   — cancelAll() settled this entry
 */

const num = (v, d) => (Number.isFinite(v) ? v : d);

class DownloadQueueError extends Error {
	constructor(code, message) {
		super(message || code);
		this.name = "DownloadQueueError";
		this.code = code;
	}
}

class DownloadQueue {
	/**
	 * @param {object} [options]
	 * @param {number} [options.maxConcurrent=10]
	 * @param {number} [options.maxQueuedPerUser=5]
	 * @param {number} [options.maxQueueLength=50]
	 * @param {number} [options.stallThreshold=300000]   ms w/o heartbeat → stalled
	 * @param {number} [options.heartbeatCheckInterval=5000]
	 * @param {number} [options.absoluteWaitMs]  hard total wait cap while queued;
	 *   defaults to `stallThreshold * 2`. A job that is actively heartbeating is
	 *   NOT subject to the stall check but IS subject to this absolute cap, so it
	 *   cannot wait in queue forever.
	 */
	constructor(options = {}) {
		this.maxConcurrent = num(options.maxConcurrent, 10);
		this.maxQueuedPerUser = num(options.maxQueuedPerUser, 5);
		this.maxQueueLength = num(options.maxQueueLength, 50);
		this.stallThreshold = num(options.stallThreshold, 300000);
		this.heartbeatCheckInterval = num(options.heartbeatCheckInterval, 5000);
		this.absoluteWaitMs = num(options.absoluteWaitMs, this.stallThreshold * 2);

		this.active = 0;
		this.queue = []; // { userId, key, jobId, position, resolve, reject, lastHeartbeat }
		this.jobs = new Map(); // jobId → { userId, key, status, enqueuedAt }
		this._seq = 0;
	}

	_newJobId() {
		return `job-${++this._seq}`;
	}

	_userInFlight(ownerKey) {
		let n = 0;
		for (const j of this.jobs.values()) if (j.owner === ownerKey && j.status !== "done") n++;
		return n;
	}

	_hasInFlightKey(ownerKey, key) {
		if (!key) return false;
		for (const j of this.jobs.values()) {
			if (j.owner === ownerKey && j.key === key && j.status !== "done") return true;
		}
		return false;
	}

	/**
	 * Signal that a queued download is still making progress.
	 * @param {string} userId
	 * @param {string} [jobId] — specific queued job; omitted → the user's
	 *                           OLDEST queued entry (legacy behavior, and the
	 *                           fix for the stale-first-entry rejection bug).
	 */
	heartbeat(userId, jobId = null) {
		const entry = this.queue.find((e) =>
			jobId ? e.jobId === jobId && e.userId === userId : e.userId === userId
		);
		if (entry) entry.lastHeartbeat = Date.now();
	}

	/**
	 * @param {string} userId - the chat (group JID or user JID)
	 * @param {string} [key] - stable request key (e.g. normalized URL) for
	 *                         duplicate detection.
	 * @param {string} [ownerKey] - the SENDER's JID. When provided, the
	 *   per-sender cap and duplicate detection are scoped to the sender, so one
	 *   member cannot monopolize a whole group's queue slot. When omitted,
	 *   scoping falls back to `userId` (backward compatible: DMs where the
	 *   sender IS the chat).
	 * @returns {Promise<{ queued:boolean, position:number, jobId:string }>}
	 */
	acquire(userId, key = null, ownerKey = null) {
		// Cap + dedup are scoped to the sender (ownerKey), not the group.
		const scope = ownerKey || userId;

		// 1. Duplicate detection: same (sender, key) already running or queued.
		if (this._hasInFlightKey(scope, key)) {
			return Promise.reject(
				new DownloadQueueError("queue_duplicate", "A download for this link is already in progress.")
			);
		}

		// 2. Per-sender cap (running + queued).
		if (this._userInFlight(scope) >= this.maxQueuedPerUser) {
			return Promise.reject(
				new DownloadQueueError("queue_user_limit", "Too many downloads queued for this user. Please wait.")
			);
		}

		const jobId = this._newJobId();
		this.jobs.set(jobId, { userId, owner: scope, key: key ?? null, status: "running", enqueuedAt: Date.now() });

		if (this.active < this.maxConcurrent) {
			this.active += 1;
			return Promise.resolve({ queued: false, position: 0, jobId });
		}

		// 3. Global bounded queue.
		if (this.queue.length >= this.maxQueueLength) {
			this.jobs.delete(jobId);
			return Promise.reject(
				new DownloadQueueError("queue_full", "The download queue is full. Please try again in a moment.")
			);
		}

		const position = this.queue.length + 1;
		this.jobs.get(jobId).status = "queued";
		const entry = { userId, key: key ?? null, jobId, position, resolve: null, reject: null, lastHeartbeat: Date.now() };
		this.queue.push(entry);

		return new Promise((resolve, reject) => {
			const clearTimers = () => {
				for (const t of entry._timers || []) {
					clearInterval(t);
					clearTimeout(t);
				}
				entry._timers = [];
			};

			entry.resolve = () => {
				const i = this.queue.indexOf(entry);
				if (i !== -1) this.queue.splice(i, 1);
				clearTimers(); // job promoted to running — stop the wait timers
				this.jobs.get(jobId).status = "running";
				this.jobs.get(jobId).enqueuedAt = Date.now();
				this.active += 1;
				resolve({ queued: true, position, jobId });
			};
			entry.reject = (code, message) => {
				const i = this.queue.indexOf(entry);
				if (i !== -1) this.queue.splice(i, 1);
				clearTimers(); // settling — stop the wait timers
				this.jobs.delete(jobId);
				reject(new DownloadQueueError(code, message));
			};

			const onStall = () => {
				if (!this.queue.includes(entry)) {
					clearTimers();
					return;
				}
				// Stall check: reject only when heartbeats stop arriving.
				if (Date.now() - entry.lastHeartbeat > this.stallThreshold) {
					entry.reject("queue_timeout", "Download queue wait timed out. Please try again.");
				}
			};
			const stallCheck = setInterval(onStall, this.heartbeatCheckInterval);
			// Absolute safety net: a hard cap on total queue wait even while
			// heartbeating (a live but slowly-progressing job can't wait forever).
			const absoluteTimeout = setTimeout(() => {
				if (this.queue.includes(entry)) {
					entry.reject("queue_timeout", "Download queue wait timed out. Please try again.");
				}
			}, this.absoluteWaitMs);
			entry._timers = [stallCheck, absoluteTimeout];
		});
	}

	/**
	 * Clear every pending queue timer and reject any queued entries.
	 * Use on process shutdown or in tests so nothing outlives the queue.
	 */
	dispose() {
		for (const entry of [...this.queue]) {
			for (const t of entry._timers || []) {
				clearInterval(t);
				clearTimeout(t);
			}
			entry.reject?.("queue_cancelled", "Download queue was closed.");
		}
		this.queue.length = 0;
		for (const job of this.jobs.values()) if (job.status !== "done") job.status = "done";
	}

	/**
	 * @param {string} [jobId] — mark the job done when provided.
	 */
	release(jobId = null) {
		this.active = Math.max(0, this.active - 1);
		if (jobId) {
			const job = this.jobs.get(jobId);
			if (job) {
				job.status = "done";
				this.jobs.delete(jobId);
			}
		}
		if (this.queue.length > 0 && this.active < this.maxConcurrent) {
			const next = this.queue.shift();
			next.resolve?.();
		}
	}

	/**
	 * Reject all QUEUED entries for a sender/chat. Running jobs are untouched.
	 * @param {string} ownerKey - sender JID (matches the scope used at acquire)
	 * @returns {number} count cancelled
	 */
	cancelAll(ownerKey) {
		let cancelled = 0;
		for (const entry of [...this.queue]) {
			if (entry.owner === ownerKey || entry.userId === ownerKey) {
				entry.reject("queue_cancelled", "Download cancelled.");
				cancelled++;
			}
		}
		return cancelled;
	}

	getJobs() {
		return [...this.jobs.entries()]
			.filter(([, j]) => j.status !== "done")
			.map(([id, j]) => ({
				jobId: id,
				userId: j.userId,
				owner: j.owner,
				key: j.key,
				status: j.status,
				enqueuedAt: j.enqueuedAt,
			}));
	}

	getStats() {
		const per = {};
		for (const e of this.queue) per[e.owner || e.userId] = (per[e.owner || e.userId] || 0) + 1;
		return {
			active: this.active,
			maxConcurrent: this.maxConcurrent,
			queued: this.queue.length,
			queuedPerUser: per,
			jobs: this.jobs.size,
		};
	}
}

export { DownloadQueue };

// Default singleton: legacy call sites do acquire(from), heartbeat(from),
// release() — all still work with the extended options.
export default new DownloadQueue({ maxConcurrent: 10 });
