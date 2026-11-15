// functions/messageQueue.js
// Per-chat FIFO send queue with concurrency caps, send budgets, and
// cancel/duplicate-delivery safety.
//
// Backward-compatible API:
//   messageQueue.enqueue(chatId, sendFunction, priority) → Promise<result|rejects>
//   messageQueue.clearQueue(chatId)  → number (how many pending sends rejected)
//   messageQueue.getStats()
//
// Regression fixes:
//  - A send that exceeds its budget rejects the CALLER with a coded error
//    (send_timeout); the late send's promise is then ignored, so a user never
//    sees a duplicate delivery after being told their message timed out.
//  - clearQueue() rejects every pending (not-yet-started) send with
//    code "queue_cleared" instead of silently dropping it.
//  - Per-chat and global concurrency are tracked and reported.

const DEFAULTS = {
	maxConcurrent: 25,
	perChatMax: 5,
	mediaTimeoutMs: 120000, // priority >= 2 (media sends)
	textTimeoutMs: 35000, // priority < 2 (text/status)
	cleanupIntervalMs: 300000,
};

class SendTimeoutError extends Error {
	constructor(ms) {
		super(`Message send timeout (${Math.round(ms / 1000)}s)`);
		this.name = "SendTimeoutError";
		this.code = "send_timeout";
	}
}

class QueueClearedError extends Error {
	constructor() {
		super("Message send queue was cleared");
		this.name = "QueueClearedError";
		this.code = "queue_cleared";
	}
}

class MessageQueue {
	constructor(options = {}) {
		this.queues = new Map(); // chatId → array of entries
		this.processing = new Map();
		this.maxConcurrent = Number.isFinite(options.maxConcurrent) ? options.maxConcurrent : DEFAULTS.maxConcurrent;
		this.perChatMax = Number.isFinite(options.perChatMax) ? options.perChatMax : DEFAULTS.perChatMax;
		this.mediaTimeoutMs = Number.isFinite(options.mediaTimeoutMs) ? options.mediaTimeoutMs : DEFAULTS.mediaTimeoutMs;
		this.textTimeoutMs = Number.isFinite(options.textTimeoutMs) ? options.textTimeoutMs : DEFAULTS.textTimeoutMs;
		this.totalActiveSends = 0;
		this.activeSendsByChat = new Map();
		// Chats that hold pending sends but could not start them because the
		// GLOBAL cap was full. When a slot frees we wake one of these —
		// without this, a chat blocked only by the global cap is never
		// re-pumped (lost-wakeup → permanent stall under load).
		this.waitingChats = new Set();

		this.cleanupInterval = setInterval(() => this.cleanupEmptyQueues(), DEFAULTS.cleanupIntervalMs);
		this.cleanupInterval.unref?.();
	}

	cleanupEmptyQueues() {
		for (const [chatId, queue] of this.queues.entries()) {
			if (queue.length === 0) this.queues.delete(chatId);
		}
		for (const [chatId, status] of this.processing.entries()) {
			if (!status && !this.queues.has(chatId)) this.processing.delete(chatId);
		}
	}

	_budgetFor(priority) {
		return priority >= 2 ? this.mediaTimeoutMs : this.textTimeoutMs;
	}

	/**
	 * Enqueue a send. Resolves with the send's return value, or rejects with a
	 * coded error (send_timeout | queue_cleared | the send's own error).
	 */
	enqueue(chatId, sendFunction, priority = 1) {
		if (!this.queues.has(chatId)) this.queues.set(chatId, []);
		const queue = this.queues.get(chatId);

		return new Promise((resolve, reject) => {
			queue.push({ sendFunction, priority, timestamp: Date.now(), resolve, reject, settled: false });
			this.processQueue(chatId);
		});
	}

	processQueue(chatId) {
		const queue = this.queues.get(chatId);
		if (!queue || queue.length === 0) return;

		let dispatched = 0;
		while (
			queue.length > 0 &&
			(this.activeSendsByChat.get(chatId) || 0) < this.perChatMax &&
			this.totalActiveSends < this.maxConcurrent
		) {
			const message = queue.shift();
			if (!message) break;
			this._dispatch(chatId, message);
			dispatched++;
		}
		if (dispatched === 0 && queue.length > 0) {
			// Nothing in flight for this chat and no slot to start one:
			// register it so a freed global slot re-pumps it later.
			this.waitingChats.add(chatId);
		} else {
			this.waitingChats.delete(chatId);
		}
	}

	_dispatch(chatId, message) {
		if (message.settled) return; // cleared while still in flight
		this.totalActiveSends++;
		this.activeSendsByChat.set(chatId, (this.activeSendsByChat.get(chatId) || 0) + 1);

		const budget = this._budgetFor(message.priority);
		const sendPromise = message.sendFunction();

		// Exactly one of these three settles the caller:
		//  - the send succeeds  → resolve with its value
		//  - the send fails     → reject with a normalised coded error
		//  - the budget elapses → reject with send_timeout; the late real send,
		//    when it finally lands, sees message.settled=true and is ignored,
		//    so a user is never told "timed out" AND gets a late duplicate.
		const finish = (type, value) => {
			if (message.settled) return;
			message.settled = true;
			clearTimeout(timer);
			if (type === "ok") message.resolve(value);
			else message.reject(value);
			this.totalActiveSends = Math.max(0, this.totalActiveSends - 1);
			this.activeSendsByChat.set(chatId, Math.max(0, (this.activeSendsByChat.get(chatId) || 0) - 1));
			this.processQueue(chatId);
			// A freed global slot may unblock a different chat: wake the
			// oldest waiting chat so freed capacity propagates cross-chat.
			if (this.waitingChats.size > 0) {
				const next = this.waitingChats.values().next().value;
				this.waitingChats.delete(next);
				this.processQueue(next);
			}
		};

		let timer = setTimeout(() => finish("err", new SendTimeoutError(budget)), budget);
		timer.unref?.();

		sendPromise.then(
			(result) => finish("ok", result),
			(err) => {
				const normalized = new Error(err?.message || "Message send failed");
				normalized.code = err?.code || "send_failed";
				normalized.cause = err;
				finish("err", normalized);
			}
		);
	}

	/**
	 * Reject every PENDING (queued, not yet started) send for a chat.
	 * In-flight sends are left alone.
	 * @returns {number} how many pending sends were cleared
	 */
	clearQueue(chatId) {
		const queue = this.queues.get(chatId);
		if (!queue) return 0;
		let cleared = 0;
		for (const message of queue) {
			message.settled = true;
			message.reject(new QueueClearedError());
			cleared++;
		}
		queue.length = 0;
		this.queues.delete(chatId);
		this.waitingChats.delete(chatId);
		return cleared;
	}

	getStats() {
		const stats = {
			totalQueued: 0,
			queuesByChat: {},
			totalActiveSends: this.totalActiveSends,
			waitingChats: this.waitingChats.size,
			activeSendsByChat: {},
		};
		for (const [chatId, queue] of this.queues.entries()) {
			stats.totalQueued += queue.length;
			stats.queuesByChat[chatId] = queue.length;
			stats.activeSendsByChat[chatId] = this.activeSendsByChat.get(chatId) || 0;
		}
		return stats;
	}

	/**
	 * Stop the cleanup interval and clear all pending work. Call on shutdown.
	 */
	dispose() {
		clearInterval(this.cleanupInterval);
		for (const chatId of [...this.queues.keys()]) this.clearQueue(chatId);
		this.queues.clear();
		this.processing.clear();
	}
}

// Default singleton: existing callers use `messageQueue.enqueue(...)` etc.
const messageQueue = new MessageQueue();

export { MessageQueue };
export default messageQueue;
