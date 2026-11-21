import NodeCache from "node-cache";
import makeWASocket from "baileys";
import { fetchLatestBaileysVersion } from "baileys";
import { useSQLiteAuthState } from "./useSQLiteAuthState.js";
import P from "pino";

const logger = P({ level: "silent" }); // Set to "error" to allow essential logs but suppress debug spam

import { group } from "../sqlite-DB/groupDataDb.js";
import { rememberOutgoingText, rememberSentMessage } from "./ownMessageGuard.js";

// Optimized caches with reduced memory footprint
const msgRetryCounterCache = new NodeCache({
	stdTTL: 180, // Reduced to 3 minutes
	checkperiod: 30,
	maxKeys: 200, // Reduced from 500
	useClones: false,
});

const messageCache = new NodeCache({
	stdTTL: 120, // Reduced to 2 minutes
	checkperiod: 30,
	maxKeys: 100, // Reduced from 200
	useClones: false,
});

export const groupMetadataCache = new NodeCache({
	stdTTL: 86400, // 24 hours cache (invalidated on participant changes)
	checkperiod: 600,
	maxKeys: 2000,
	useClones: false,
});

const pendingGroupMetaFetches = new Map();

/**
 * Pre-warm group cache from database immediately on startup (0ms lookups, 0 network requests)
 */
export const prewarmGroupCacheFromDb = async () => {
	try {
		const groups = await group.find({}).toArray();
		let count = 0;
		for (const doc of groups) {
			if (!doc || !doc._id || !doc._id.endsWith("@g.us")) continue;
			const jid = doc._id;
			const participants = Array.isArray(doc.participants) && doc.participants.length > 0
				? doc.participants
				: (Array.isArray(doc.members) && doc.members.length > 0
					? doc.members.map(m => ({ id: m.id || m, admin: null }))
					: []);
			const meta = {
				id: jid,
				subject: doc.grpName || "Group",
				desc: doc.desc || "",
				participants: participants.length > 0 ? participants : [{ id: "bot@s.whatsapp.net" }],
				addressingMode: "lid",
			};
			groupMetadataCache.set(jid, meta);
			count++;
		}
		if (count > 0) {
			console.log(`⚡ Pre-warmed group cache from DB for ${count} groups! (0ms lookups active)`);
		}
	} catch (e) {
		console.warn("[prewarmGroupCacheFromDb] Warning:", e.message);
	}
};

/**
 * Thread-safe deduplicated group metadata fetcher with cache & database fallback
 */
export const getOrFetchGroupMetadata = async (sock, jid, force = false) => {
	if (!jid || !jid.endsWith("@g.us")) return null;

	if (!force) {
		const cached = groupMetadataCache.get(jid);
		if (cached && Array.isArray(cached.participants) && cached.participants.length > 0) {
			return cached;
		}
	}

	if (pendingGroupMetaFetches.has(jid)) {
		return await pendingGroupMetaFetches.get(jid);
	}

	const fetchPromise = (async () => {
		try {
			if (!sock || typeof sock.groupMetadata !== "function") {
				return groupMetadataCache.get(jid) || null;
			}
			const meta = await Promise.race([
				sock.groupMetadata(jid),
				new Promise((_, reject) =>
					setTimeout(() => reject(new Error("Group metadata timeout")), 3500)
				),
			]);
			if (meta && Array.isArray(meta.participants)) {
				groupMetadataCache.set(jid, meta);
				// Save participants to database for instant recovery and offline reliability
				try {
					const participantIds = meta.participants.map(p => ({
						id: p.id,
						admin: p.admin || null,
						lid: p.lid || null
					}));
					group.updateOne(
						{ _id: jid },
						{
							$set: {
								grpName: meta.subject || "Group",
								desc: meta.desc ? meta.desc.toString() : "",
								participants: participantIds
							}
						},
						{ upsert: true }
					).catch(() => {});
				} catch (_) {}
				return meta;
			}
		} catch (err) {
			// On network error or timeout, fall back to DB stored participants
			try {
				const dbDoc = await group.findOne({ _id: jid });
				if (dbDoc) {
					const participants = Array.isArray(dbDoc.participants) && dbDoc.participants.length > 0
						? dbDoc.participants
						: (Array.isArray(dbDoc.members) && dbDoc.members.length > 0
							? dbDoc.members.map(m => ({ id: m.id || m, admin: null }))
							: []);
					const recovered = {
						id: jid,
						subject: dbDoc.grpName || "Group",
						desc: dbDoc.desc || "",
						participants: participants.length > 0 ? participants : [{ id: sock?.user?.id || "bot@s.whatsapp.net" }],
						addressingMode: "lid"
					};
					groupMetadataCache.set(jid, recovered, 600);
					return recovered;
				}
			} catch (_) {}

			// Always provide a safe resilient object so Baileys NEVER crashes or hangs calling groupMetadata(jid)
			const botId = sock?.user?.id ? (sock.user.id.includes(":") ? sock.user.id.split(":")[0] + "@s.whatsapp.net" : sock.user.id) : "bot@s.whatsapp.net";
			const fallback = {
				id: jid,
				subject: "Group",
				participants: [{ id: botId }],
				addressingMode: "lid"
			};
			groupMetadataCache.set(jid, fallback, 60);
			return fallback;
		} finally {
			pendingGroupMetaFetches.delete(jid);
		}
		return groupMetadataCache.get(jid) || null;
	})();

	pendingGroupMetaFetches.set(jid, fetchPromise);
	return await fetchPromise;
};

// Store interval references at module level to prevent accumulation on reconnect
let cacheCleanupInterval = null;
let statsInterval = null;
let authStateCleanup = null;

// Clear previous intervals if they exist
if (cacheCleanupInterval) clearInterval(cacheCleanupInterval);

// Cleanup old cache entries periodically
cacheCleanupInterval = setInterval(() => {
	const msgStats = messageCache.getStats();
	const retryStats = msgRetryCounterCache.getStats();

	if (msgStats.keys > 80) {
		messageCache.flushAll();
	}

	if (retryStats.keys > 150) {
		msgRetryCounterCache.flushAll();
	}
}, 120000); // Every 2 minutes

const socket = async () => {
	const { version, isLatest } = await fetchLatestBaileysVersion();
	console.log(`using WA v${version.join(".")}, isLatest: ${isLatest}\n`);

	// Cleanup previous auth state if exists (prevents memory leak on reconnect)
	if (authStateCleanup) {
		authStateCleanup();
		authStateCleanup = null;
	}

	// Clear previous stats interval
	if (statsInterval) {
		clearInterval(statsInterval);
		statsInterval = null;
	}

	// Use custom SQLite auth state instead of file-based auth
	const { state, saveCreds, cleanup } = await useSQLiteAuthState();
	authStateCleanup = cleanup;

	console.log("✅ Using SQLite auth state");
	if (state.creds?.me) {
		console.log(`✅ Authenticated as: ${state.creds.me.id}`);
	} else {
		console.log("⚠️ No existing credentials - QR scan required");
	}

	const socketStartTime = Date.now();

	const sock = makeWASocket({
		version,
		logger,
		auth: {
			creds: state.creds,
			keys: state.keys,
		},

		msgRetryCounterCache,
		generateHighQualityLinkPreview: true,

		getMessage,
		cachedGroupMetadata: async (jid) => {
			let meta = groupMetadataCache.get(jid);
			if (!meta || !Array.isArray(meta.participants) || meta.participants.length === 0) {
				meta = await getOrFetchGroupMetadata(sock, jid);
			}
			if (!meta || !Array.isArray(meta.participants)) {
				const botId = sock?.user?.id ? (sock.user.id.includes(":") ? sock.user.id.split(":")[0] + "@s.whatsapp.net" : sock.user.id) : "bot@s.whatsapp.net";
				meta = { id: jid, subject: "Group", participants: [{ id: botId }], addressingMode: "lid" };
				groupMetadataCache.set(jid, meta, 60);
			}
			return meta;
		},
		markOnlineOnConnect: true,
		syncFullHistory: false,
		shouldSyncHistoryMessage: () => false,

		connectTimeoutMs: 60000,
		defaultQueryTimeoutMs: 60000,
		keepAliveIntervalMs: 30000,

		browser: ["Ubuntu", "Chrome", "20.0.04"],
		emitOwnEvents: false,
		retryRequestDelayMs: 150,
		maxMsgRetryCount: 3,

		uploadTimeoutMs: 60000,
		fireInitQueries: false,

		// keep this minimal
		patchMessageBeforeSending: (msg) => msg,
	});

	const rawSendMessage = sock.sendMessage.bind(sock);
	sock.sendMessage = async (jid, content, options) => {
		if (content && typeof content === "object") {
			rememberOutgoingText(jid, content.text);
			rememberOutgoingText(jid, content.caption);
		}
		const sent = await rawSendMessage(jid, content, options);
		rememberSentMessage(sent?.key);
		return sent;
	};

	async function getMessage(key) {
		try {
			const cacheKey = `${key.remoteJid}:${key.id}`;
			if (messageCache.has(cacheKey)) {
				logger.debug("Retrieved message from cache:", cacheKey);
				return messageCache.get(cacheKey);
			}

			if (msgRetryCounterCache.has(key.id)) {
				logger.debug("Retrieved message from retry cache:", key.id);
				return undefined;
			}

			logger.debug(
				"getMessage called for key:" +
					` ${key.id} in ${key.remoteJid} with fromMe: ${key.fromMe}` +
					" but message not found in cache"
			);

			return undefined;
		} catch (error) {
			logger.error("Error in getMessage function:", error);
			return undefined;
		}
	}

	// Cache incoming messages for getMessage function with size limit
	sock.ev.on("messages.upsert", (m) => {
		try {
			// Add startup delay to prevent processing old messages immediately after restart
			const timeSinceStart = Date.now() - socketStartTime;
			if (timeSinceStart < 5000) {
				// Wait 5 seconds after socket creation
				console.log("⏳ Skipping message during startup period");
				return;
			}

			for (const msg of m.messages) {
				if (msg.message) {
					const cacheKey = `${msg.key.remoteJid}:${msg.key.id}`;
					// Only cache if under limit to prevent memory overflow
					if (messageCache.getStats().keys < 180) {
						messageCache.set(cacheKey, msg.message);
					}
				}
			}
		} catch (error) {
			logger.error("Error caching message:", error);
		}
	});

	// Enhanced session cleanup on errors
	sock.ev.on("creds.update", async () => {
		try {
			await saveCreds();
			console.log("💾 Credentials saved to SQLite");
		} catch (error) {
			console.error("Error updating credentials:", error);
		}
	});

	// SQLite session is local and stable


	// Clear interval and cleanup on socket close
	sock.ws?.on("close", () => {
		if (statsInterval) {
			clearInterval(statsInterval);
			statsInterval = null;
		}
		if (authStateCleanup) {
			authStateCleanup();
			authStateCleanup = null;
		}
		// Clear caches on disconnect
		messageCache.flushAll();
		msgRetryCounterCache.flushAll();
		console.log("🧹 Socket cleanup completed");
	});

	// Handle connection errors gracefully
	sock.ev.on("connection.update", (update) => {
		if (update.lastDisconnect?.error) {
			const error = update.lastDisconnect.error;
			console.log("Connection error details:", error.message);

			// Clear caches on connection issues
			if (error.message.includes("session") || error.message.includes("prekey")) {
				console.log("Clearing message caches due to session issues...");
				messageCache.flushAll();
				msgRetryCounterCache.flushAll();
			}
		}
	});

	// Add startup time to socket for other functions to use
	sock.startupTime = socketStartTime;

	return sock;
};

export default socket;
