/**
 * [INPUT]: depends on Express, session storage, WhatsApp connection and admin routes
 * [OUTPUT]: starts the HTTP, WebSocket and WhatsApp bot services
 * [POS]: application composition root; wires transport, authentication and lifecycle modules
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import "dotenv/config";

// Ensure Homebrew and standard system binary paths are available globally
const standardBinPaths = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
process.env.PATH = Array.from(new Set([...standardBinPaths, ...(process.env.PATH || "").split(":")])).filter(Boolean).join(":");

import { randomBytes } from "node:crypto";

// Mint a cryptographically-random session secret when the operator has not
// provided one (replaces the old hardcoded static key). Sessions minted this
// way do not survive a restart — set SESSION_SECRET for that.
const cryptoRandomSessionSecret = () => randomBytes(32).toString("hex");

import startSock, { onNewSock } from "./connection.js";
import getDate from "./functions/getDate.js";
import memoryManager from "./functions/memoryUtils.js";
import performanceMonitor from "./functions/performanceMonitor.js";
import { normalizeJID } from "./functions/lidUtils.js";
import { startBirthdayCron } from "./functions/birthdayCron.js";
import adminRouter, { requireAdmin } from "./routes/admin.js";
import { createBotData } from "./sqlite-DB/botDataDb.js";
import cobaltEngineManager from "./functions/cobaltEngineManager.js";
import { trustProxyEnabled } from "./functions/requestIp.js";

import cors from "cors";
import express from "express";
import session from "express-session";
import SQLiteSessionStore from "./sessionStore.js";
import bodyParser from "body-parser";
import { WebSocketServer, WebSocket } from "ws";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

// Trust a proxy hop only when one is actually in front. On a direct EC2
// listener, trusting the hop makes X-Forwarded-For the client address and
// the login/pairing throttle can be rotated away. Set TRUST_PROXY=1 behind
// a reverse proxy so req.ip is the real client.
const proxyHops = trustProxyEnabled() ? 1 : 0;
if (proxyHops) app.set("trust proxy", proxyHops);

// CORS: never run wide-open (the old `origin: true` + credentials: true let
// any attacker page make credentialed cross-origin calls to /api/admin/*).
// Allow an explicit origin list from env, else same-origin only.
const corsOrigins = (process.env.CORS_ORIGINS || "")
	.split(",")
	.map((s) => s.trim())
	.filter(Boolean);
app.use(
	cors({
		credentials: true,
		origin: corsOrigins.length > 0 ? corsOrigins : false,
		optionsSuccessStatus: 200,
	})
);

// Session secret: fail-safe — when SESSION_SECRET is unset we mint a
// per-process secret instead of a static known string (which would allow
// signature-less session forgery). Operators should still set SESSION_SECRET
// for stable logins across restarts.
const sessionSecret =
	typeof process.env.SESSION_SECRET === "string" && process.env.SESSION_SECRET.trim().length >= 16
		? process.env.SESSION_SECRET
		: (() => {
				console.warn(
					"[session] SESSION_SECRET is unset or too short — minting a per-process secret; sessions will not survive restarts. Set SESSION_SECRET."
				);
				return cryptoRandomSessionSecret();
			})();

// Improved session configuration for both local and production
const sessionMiddleware = session({
	store: new SQLiteSessionStore(),
	secret: sessionSecret,
	resave: false,
	saveUninitialized: false,
	cookie: {
		// "auto" marks the cookie Secure on HTTPS (including a trusted proxy's
		// X-Forwarded-Proto) and leaves it usable on plain HTTP localhost.
		secure: "auto",
		httpOnly: true,
		maxAge: 24 * 60 * 60 * 1000, // 24 hours
		sameSite: "lax"
	},
});

app.use(sessionMiddleware);
app.use(bodyParser.json({ limit: "10mb" }));
app.use(
	express.static(path.join(__dirname, "public"), {
		maxAge: 0,
		etag: true,
	})
);

// Serve the React dashboard build (public/app/) at /admin
app.use(
	"/admin",
	express.static(path.join(__dirname, "public", "app"), { maxAge: 0, etag: true })
);

app.set("views", path.join(__dirname, "./public"));
app.set("view engine", "ejs");

app.use(express.urlencoded({ extended: true, limit: "10mb" }));

app.get("/", (_req, res) => {
	res.render("index");
});

app.get("/login", (_req, res) => {
	res.redirect("/admin/login");
});

app.get("/qr", (_req, res) => {
	res.render("index");
});

app.use("/", adminRouter);

// SPA catch-all: any /admin/* path that wasn't handled above → serve React index.html
const reactIndex = path.join(__dirname, "public", "app", "index.html");
app.get(["/admin", "/admin/*"], (req, res, next) => {
	if (req.path.startsWith("/api/")) return next();
	res.sendFile(reactIndex);
});

let port = Number(process.env.PORT) || 8000;
let httpServer = null;
let shuttingDown = false;

const wss = new WebSocketServer({
	noServer: true,
	maxPayload: 10 * 1024 * 1024,
	perMessageDeflate: true,
});

function listenPort(p) {
	const server = app.listen(p, "0.0.0.0", () => {
		console.log(`\nWeb-server running on port ${p}!\n` + getDate());
		console.log(`🔗 QR / Pairing Page: http://localhost:${p}/`);
		console.log(`🔗 Admin Dashboard  : http://localhost:${p}/admin\n`);
		console.log(`Memory usage at startup: ${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)}MB`);
		startServer();
		cobaltEngineManager.ensureEngineRunning().catch((err) => {
			console.warn("[CobaltEngine] Startup notice:", err.message);
		});
	});
	httpServer = server;
	server.on("upgrade", (request, socket, head) => {
		wss.handleUpgrade(request, socket, head, (webSocket) => {
			wss.emit("connection", webSocket, request);
		});
	});
	server.on("error", (err) => {
		if (err.code === "EADDRINUSE") {
			console.warn(`⚠️ Port ${p} is in use. Retrying on port ${p + 1}...`);
			listenPort(p + 1);
		} else {
			console.error("Web-server error:", err.message);
		}
	});
	return server;
}

listenPort(port);

// Helper to access session in WebSocket
const getSession = (req) => {
	return new Promise((resolve) => {
		sessionMiddleware(req, {}, () => {
			resolve(req.session);
		});
	});
};

let botConnected = false;
let lastQR = null;   
let lastQRTimer = null;   

function broadcast(payload) {
	const msg = JSON.stringify(payload);
	wss.clients.forEach((client) => {
		if (client.readyState === WebSocket.OPEN) client.send(msg);
	});
}

function handleNewSock(sock) {
	app.locals.sock = sock;
	app.locals.botConnected = false; // Reset on new socket

	// Start the birthday cron (auto-wishes users in groups on their birthday)
	startBirthdayCron(sock);

	sock.ev.on("connection.update", (update) => {
		const { qr, isOnline, connection } = update;

		if (qr) {
			botConnected = false;
			app.locals.botConnected = false;
			lastQR = qr;
			clearTimeout(lastQRTimer);
			lastQRTimer = setTimeout(() => { lastQR = null; }, 60_000);
			broadcast({ type: "qr", qr });
		}

		if (isOnline || connection === "open") {
			botConnected = true;
			app.locals.botConnected = true;
			lastQR = null;
			clearTimeout(lastQRTimer);
			broadcast({ type: "status", status: "connected" });
		}

		if (connection === "close") {
			botConnected = false;
			app.locals.botConnected = false;
			broadcast({ type: "status", status: "disconnected" });
		}
	});
}

onNewSock(handleNewSock);

app.locals.reconnect = () => startSock("manual-reconnect");
app.locals.getLastQR = () => lastQR;

// ── WebSocket server ──────────────────────────────────────────────────────────
wss.on("connection", async (ws, req) => {
	// Origin validation — accept same-origin, configured ALLOWED_ORIGIN, or localhost
	const originHeader = req.headers.origin || req.headers.referer || "";
	let origin;
	try {
		origin = new URL(originHeader).origin;
	} catch {
		origin = "";
	}
	const host = req.headers.host;
	const requestProtocol = req.socket.encrypted || (trustProxyEnabled() && req.headers["x-forwarded-proto"] === "https") ? "https:" : "http:";
	let isSameOrigin = false;
	try {
		const requestHost = new URL(`${requestProtocol}//${host}`).host;
		isSameOrigin = Boolean(origin) && new URL(origin).host === requestHost && new URL(origin).protocol === requestProtocol;
	} catch {}
	const allowedOrigins = [process.env.ALLOWED_ORIGIN, "http://localhost:8000", "http://127.0.0.1:8000", "http://localhost:5173", "http://localhost:3000"].filter(Boolean);
	const isAllowed = isSameOrigin || allowedOrigins.some((allowed) => {
		try { return new URL(allowed).origin === origin; } catch { return false; }
	});
	if (!isAllowed) {
		console.warn(`[WS] Rejected connection from untrusted origin: ${origin}`);
		try { ws.close(1008, "Unauthorized origin"); } catch {}
		return;
	}

	const session = await getSession(req);
	const isAdmin = session?.isAdmin;

	const isConnected = botConnected;
	if (isConnected) {
		ws.send(JSON.stringify({ type: "status", status: "connected" }));
	} else if (isAdmin && lastQR) {
		ws.send(JSON.stringify({ type: "qr", qr: lastQR }));
	}

	const heartbeat = setInterval(() => {
		if (ws.readyState === WebSocket.OPEN) ws.ping();
	}, 30_000);

	ws.on("pong", () => { });

	ws.on("message", async (raw) => {
		if (!isAdmin) {
			ws.send(JSON.stringify({ type: "error", error: "Unauthorized: Admin session required" }));
			return;
		}

		try {
			const { to, message } = JSON.parse(raw);
			if (!to || !message) {
				ws.send(JSON.stringify({ type: "error", error: "Invalid request" }));
				return;
			}
			if (message.length > 4096) {
				ws.send(JSON.stringify({ type: "error", error: "Message too long" }));
				return;
			}
			const sock = app.locals.sock;
			if (!sock) throw new Error("Bot not connected");
			
			await sock.sendMessage(to.includes("@") ? to : to + "@s.whatsapp.net", { text: message });
			console.log("Admin message sent to", to);
			ws.send(JSON.stringify({ type: "success", success: "Message sent" }));
		} catch (err) {
			console.error("Error handling WebSocket message:", err);
			ws.send(JSON.stringify({ type: "error", error: "Failed to send message: " + err.message }));
		}
	});

	ws.on("close", () => clearInterval(heartbeat));
	ws.on("error", (err) => { console.error("WebSocket error:", err); clearInterval(heartbeat); });
});

// ── Bot start ─────────────────────────────────────────────────────────────────
async function startServer() {
	await createBotData();
	await startSock("start");
	
	// Protected endpoint for sending messages via API
	app.post("/send", requireAdmin, async (req, res) => {
		const { to, message } = req.body;
		if (!to || !message) {
			performanceMonitor.incrementErrorCount();
			return res.status(400).send({ message: "Invalid request" });
		}

		try {
			const sock = app.locals.sock; 
			if (!sock) return res.status(503).json({ error: "Bot not connected" });

			if (Array.isArray(to)) {
				const jids = await Promise.all(to.map((r) => normalizeJID(sock, r)));
				await Promise.all(jids.map((jid) => sock.sendMessage(jid, { text: message })));
				console.log("Admin API: Message sent to multiple recipients");
				performanceMonitor.incrementCommandCount();
				return res.send({ message: "Messages sent" });
			} else {
				const recipientJid = await normalizeJID(sock, to);
				await sock.sendMessage(recipientJid, { text: message });
				console.log("Admin API: Message sent to", to);
				performanceMonitor.incrementCommandCount();
				return res.send({ message: "Message sent" });
			}
		} catch (error) {
			console.error("Error sending message via API:", error);
			performanceMonitor.incrementErrorCount();
			return res.status(500).send({ message: "Failed to send message", error: error.message });
		}
	});
}

process.on("unhandledRejection", (reason, p) => {
	console.error("Unhandled Rejection at: ", p, "reason:", reason);
	performanceMonitor.incrementErrorCount();
});

process.on("uncaughtException", function (err) {
	console.error("Uncaught Exception:", err);
	performanceMonitor.incrementErrorCount();
	gracefulShutdown("UNCAUGHT_EXCEPTION");
});

function gracefulShutdown(signal) {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(`\n🔄 Received ${signal}. Starting graceful shutdown...`);
	const finish = () => {
		try { wss.clients.forEach((client) => client.close()); } catch {}
		try { cobaltEngineManager.stopEngine(); } catch {}
		try { memoryManager.destroy(); } catch {}
		try { performanceMonitor.saveMetrics(); } catch {}
		console.log("✅ Graceful shutdown completed");
		process.exit(0);
	};
	setTimeout(() => {
		console.error("❌ Forced shutdown due to timeout");
		process.exit(1);
	}, 10_000);
	if (httpServer && typeof httpServer.close === "function") {
		httpServer.close(() => {
			console.log("✅ HTTP server closed");
			finish();
		});
	} else {
		finish();
	}
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

if (process.env.NODE_ENV === "development") {
	setInterval(() => {
		const mem = process.memoryUsage();
		if (mem.heapUsed > 1024 * 1024 * 1024) {
			console.warn("⚠️  Potential memory leak detected");
			performanceMonitor.triggerMemoryCleanup();
		}
	}, 120_000);
}
