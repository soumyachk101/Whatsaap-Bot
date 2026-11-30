import axios from "axios";
import crypto from "crypto";
import fs from "fs";
import stream from "stream";
import { promisify } from "util";
import path from "path";
import { execFile, execFileSync } from "child_process";
import { lookup } from "dns";
import snapsave from "snapsave-downloader";
import memoryManager from "./memoryUtils.js";
import instanceHealth from "./instanceHealth.js";
import { classifyYtDlpError, backoffDelayMs, nextYtDlpStep } from "./ytdlpErrors.js";
import { resolvePoTokenOptions } from "./poTokenProvider.js";
import { safeAxiosGet } from "./safeStream.js";
import ffmpegStatic from "ffmpeg-static";
import cobaltEngineManager from "./cobaltEngineManager.js";
import { cobaltEndpointsForUrl, youtubeClientConfigs } from "./youtubeDownloadPlan.js";

// Prepend standard system, homebrew, and deno paths to process.env.PATH
const userHomeDir = process.env.HOME || "";
const standardBinPaths = [
	"/opt/homebrew/bin",
	"/usr/local/bin",
	"/usr/bin",
	"/bin",
	...(userHomeDir ? [path.join(userHomeDir, ".deno/bin"), path.join(userHomeDir, ".local/bin")] : []),
];
process.env.PATH = Array.from(new Set([...standardBinPaths, ...(process.env.PATH || "").split(":")])).filter(Boolean).join(":");

const findBinarySync = (name) => {
	// Quick existence check (no execFileSync) — safe at module load
	const candidates = [
		path.join("/usr/local/bin", name),
		path.join("/opt/homebrew/bin", name),
		path.join("/usr/bin", name),
		path.join("/bin", name),
		...(userHomeDir ? [path.join(userHomeDir, ".deno/bin", name), path.join(userHomeDir, ".local/bin", name)] : []),
	];
	for (const c of candidates) {
		try { if (fs.existsSync(c)) return c; } catch {}
	}
	return null;
};

const findBinary = (name) => findBinarySync(name) || name;

const ytDlpPath = findBinarySync("yt-dlp");
const ytDlpAvailable = Boolean(ytDlpPath);

const getYtDlpJsRuntimeArgs = () => {
	const denoPath = findBinarySync("deno");
	if (denoPath) {
		return ["--js-runtimes", "deno", "--remote-components", "ejs:github"];
	}
	return ["--remote-components", "ejs:github"];
};

const resolvedFfmpeg = process.env.FFMPEG_PATH || ffmpegStatic || findBinarySync("ffmpeg") || "ffmpeg";
const ffmpegAvailable = Boolean(findBinarySync("ffmpeg") || ffmpegStatic);
const ffmpegPath = resolvedFfmpeg;

if (!ytDlpAvailable) {
	console.warn("[BinaryCheck] yt-dlp not found on PATH; YouTube downloads will fall back to Cobalt.");
}
if (!ffmpegAvailable) {
	console.warn("[BinaryCheck] ffmpeg not found on PATH; some yt-dlp conversions may fail.");
}

const pipeline = promisify(stream.pipeline);

/**
 * SSRF protection: reject URLs pointing to internal/private network addresses
 */
const SSRF_BLOCKED_RANGES = [
	{ name: "loopback", start: "127.0.0.0", end: "127.255.255.255" },
	{ name: "private-10", start: "10.0.0.0", end: "10.255.255.255" },
	{ name: "private-172", start: "172.16.0.0", end: "172.31.255.255" },
	{ name: "private-192", start: "192.168.0.0", end: "192.168.255.255" },
	{ name: "link-local", start: "169.254.0.0", end: "169.254.255.255" },
];

// ── SSRF: hardened pure guard (functions/ssrfGuard.js) ──────────────────────
// Handles decimal / octal / hex IP literals, IPv6 ranges, localhost suffixes,
// and treats a failed / empty DNS lookup as UNSAFE. The legacy helpers below
// now defer their real work to it so every call site gets the same coverage.
import { isBlockedIp, isSafeUrl as isSafeUrlGuard, followSafeRedirects } from "./ssrfGuard.js";

export { isBlockedIp, isSafeUrlGuard, followSafeRedirects };

const isPrivateIp = (ip) => {
	const parts = ip.split(".").map(Number);
	if (parts.length !== 4 || parts.some((p) => isNaN(p) || p < 0 || p > 255)) return false;
	const ipNum = (parts[0] << 24) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
	const toNum = (r) => {
		const p = r.start.split(".").map(Number);
		return (p[0] << 24) + (p[1] << 16) + (p[2] << 8) + p[3];
	};
	const toNumEnd = (r) => {
		const p = r.end.split(".").map(Number);
		return (p[0] << 24) + (p[1] << 16) + (p[2] << 8) + p[3];
	};
	return SSRF_BLOCKED_RANGES.some((r) => ipNum >= toNum(r) && ipNum <= toNumEnd(r));
};

/**
 * Re-validate every redirect hop of a download/tunnel URL BEFORE the media
 * client connects to it. Closes the second-order SSRF gap: a public host that
 * 302-redirects to 127.0.0.1 or 169.254.169.125 is rejected here.
 *
 * EXEMPTION: the bot's OWN local Cobalt engine (LOCAL_COBALT_PORT, default
 * 9000) is trusted — its tunnel/stream responses legitimately point back at
 * 127.0.0.1, and blocking it would break the primary download path.
 *
 * @param {string} url - the URL about to be streamed.
 * @returns {Promise<string>} the safe final URL to fetch.
 * @throws {Error} code "ssrf_blocked" when a hop points at an internal target.
 */
const safeMediaUrl = async (url) => {
	// The bot's own local engine is a trusted first-party host.
	const localPort = process.env.LOCAL_COBALT_PORT || "9000";
	const localBase = `http://127.0.0.1:${localPort}`;
	const parsed = new URL(url);
	if (parsed.hostname === "127.0.0.1" && parsed.port === localPort) {
		return url;
	}
	const { url: finalUrl } = await followSafeRedirects(url);
	return finalUrl;
};

/**
 * Fetch a media URL with pinned DNS + validated redirects (finding #1/#2/#4).
 *
 * - The starting URL's host and every redirect hop are validated against
 *   their public IP set BEFORE connecting, and the connect is pinned to that
 *   set (rebinding-resistant).
 * - The bot's own local Cobalt engine (127.0.0.1:LOCAL_COBALT_PORT) is a
 *   trusted first-party host, so it is never blocked.
 * - An unvalidated / private / cloud-metadata redirect target FAILS CLOSED
 *   with a coded `ssrf_blocked` error instead of being silently followed.
 *
 * @param {string} url - the media/tunnel URL to stream.
 * @param {object} [cfg] - axios request config (responseType, signal, …).
 * @returns {Promise<import("axios").AxiosResponse>}
 */
const fetchMediaPinned = (url, cfg = {}) => {
	// Trust only the local engine's port. A bare 127.0.0.1 entry would
	// also allow every other port on loopback.
	const localPort = String(process.env.LOCAL_COBALT_PORT || "9000");
	return safeAxiosGet(url, cfg, { trusted: [`127.0.0.1:${localPort}`] });
};

const isPrivateHostname = async (hostname) => {
	// Direct IP check
	if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) {
		return isPrivateIp(hostname);
	}
	// DNS resolve + check
	return new Promise((resolve) => {
		lookup(hostname, { all: true }, (err, addresses) => {
			// A failed lookup must be treated as UNSAFE (cannot prove public).
			if (err) return resolve(true);
			if (!addresses || addresses.length === 0) return resolve(true);
			if (addresses.some((a) => isPrivateIp(a.address))) return resolve(true);
			resolve(false);
		});
	});
};

const isSafeUrl = async (url) => {
	try {
		const parsed = new URL(url);
		if (!["http:", "https:"].includes(parsed.protocol)) return false;
		// Delegate the real work to the hardened guard (IP literals, IPv6,
		// localhost suffixes, DNS-failure = unsafe).
		return await isSafeUrlGuard(url);
	} catch {
		return false;
	}
};

export { safeMediaUrl };

/**
 * Validate that a URL is a safe HTTP/HTTPS link
 */
const validateUrl = (url) => {
	try {
		const parsed = new URL(url);
		return ["http:", "https:"].includes(parsed.protocol);
	} catch {
		return false;
	}
};

/**
 * Custom Error for Cobalt API issues
 */
export class CobaltDownloadError extends Error {
	constructor(code, message) {
		super(message || code);
		this.name = "CobaltDownloadError";
		this.code = code;
	}
}

/**
 * Validate that a URL is a safe HTTP/HTTPS link (existing, with hostname check)
 */
const isValidHttpUrl = (url) => {
	try {
		const u = new URL(url);
		return ["http:", "https:"].includes(u.protocol) && u.hostname.length > 2;
	} catch {
		return false;
	}
};

/**
 * Validate downloaded file by magic bytes / file signature
 */
const validateDownloadedFile = (filePath, expectedType = "auto") => {
	try {
		if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
			return { valid: false, reason: "empty_or_missing" };
		}

		const buffer = Buffer.alloc(16);
		const fd = fs.openSync(filePath, "r");
		try {
			fs.readSync(fd, buffer, 0, 16, 0);
		} finally {
			fs.closeSync(fd);
		}

		const signature = buffer.toString("hex").toLowerCase();

		// Video signatures (narrow — avoids false positives from 4 zero bytes)
		const videoSigs = ["000001", "667479", "6d6f6f", "464c56", "41564931", "1a45dfa3"];
		// Image signatures
		const imageSigs = ["ffd8", "89504e", "474946", "524946", "504b03"];
		// Audio signatures
		const audioSigs = [
			"fff",
			"ffe",
			"4944", // ID3
			"474554",
			"4f6767", // OggS
			"664c6143", // FLAC
			"52494646", // RIFF
			"6674797",
			"4d344120", // M4A
		];

		const isWebP = signature.startsWith("52494646") && signature.slice(16, 24) === "57454250";
		const isWave = signature.startsWith("52494646") && signature.slice(16, 24) === "57415645";
		const hasVideo = videoSigs.some((s) => signature.startsWith(s)) || signature.slice(8, 16) === "66747970";
		const hasImage = !isWave && (isWebP || imageSigs.some((s) => signature.startsWith(s)));
		const hasAudio = audioSigs.some((s) => signature.startsWith(s)) && !isWebP;

		if (expectedType === "video" && !hasVideo)
			return {
				valid: false,
				reason: "not_video",
				detected: hasImage ? "image" : hasAudio ? "audio" : "unknown",
			};
		if (expectedType === "audio" && !hasAudio && !hasVideo) return { valid: false, reason: "not_audio" };
		if ((expectedType === "photo" || expectedType === "image") && !hasImage) return { valid: false, reason: "not_image" };

		return { valid: true, type: hasVideo ? "video" : hasImage ? "image" : hasAudio ? "audio" : "unknown" };
	} catch (err) {
		return { valid: false, reason: "validation_error", error: err.message };
	}
};

/**
 * Normalize Instagram URL: strip tracking query params, enforce https and www, fix /reels/ to /reel/
 */
export const normalizeInstagramUrl = (rawUrl) => {
	try {
		let clean = String(rawUrl || "").trim();
		if (!clean.startsWith("http://") && !clean.startsWith("https://")) {
			clean = "https://" + clean;
		} else if (clean.startsWith("http://")) {
			clean = clean.replace("http://", "https://");
		}
		const parsed = new URL(clean);
		const imgIndex = parsed.searchParams.get("img_index") || parsed.searchParams.get("index");
		parsed.search = "";
		if (imgIndex) {
			parsed.searchParams.set("img_index", imgIndex);
		}
		if (parsed.hostname === "instagram.com") {
			parsed.hostname = "www.instagram.com";
		}
		parsed.pathname = parsed.pathname.replace(/\/reels\//i, "/reel/");
		if (!parsed.pathname.endsWith("/")) {
			parsed.pathname += "/";
		}
		return parsed.toString();
	} catch {
		return rawUrl;
	}
};

/**
 * Check if a cookie file exists, has content, and is not an HTML error page.
 */
export const isValidCookieFile = (filePath) => {
	try {
		if (!filePath || typeof filePath !== "string" || !fs.existsSync(filePath)) return false;
		const stat = fs.statSync(filePath);
		if (stat.size < 10) return false;
		const buf = Buffer.alloc(Math.min(1024, stat.size));
		const fd = fs.openSync(filePath, "r");
		try {
			fs.readSync(fd, buf, 0, buf.length, 0);
		} finally {
			fs.closeSync(fd);
		}
		const text = buf.toString("utf8");
		if (text.includes("<!DOCTYPE") || text.includes("<html") || text.includes("<HTML")) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
};

/**
 * Locate the final file produced by yt-dlp, handling extension transforms or doubled extensions.
 */
export const resolveDownloadedFile = (targetFile) => {
	if (!targetFile) return null;
	if (fs.existsSync(targetFile) && fs.statSync(targetFile).size > 0) {
		return targetFile;
	}
	const ext = path.extname(targetFile);
	const doubleExt = targetFile + ext;
	if (fs.existsSync(doubleExt) && fs.statSync(doubleExt).size > 0) {
		try {
			fs.renameSync(doubleExt, targetFile);
			return targetFile;
		} catch {
			return doubleExt;
		}
	}
	const base = ext ? targetFile.slice(0, -ext.length) : targetFile;
	const altExts = [".mp3", ".m4a", ".webm", ".opus", ".aac", ".ogg", ".mp4", ".mkv"];
	for (const alt of altExts) {
		const cand = base + alt;
		if (fs.existsSync(cand) && fs.statSync(cand).size > 0) {
			return cand;
		}
		const candDouble = targetFile + alt;
		if (fs.existsSync(candDouble) && fs.statSync(candDouble).size > 0) {
			return candDouble;
		}
	}
	return null;
};

/**
 * Helper to locate or build a Netscape cookie file for yt-dlp
 */
export function getYouTubeCookieFilePath() {
	// 1. From YOUTUBE_COOKIE environment variable (takes top priority so dynamically updated secrets work immediately)
	const raw = (process.env.YOUTUBE_COOKIE || "").trim();
	if (raw) {
		const targetFile = path.join(process.env.TEMP_DIR || "/tmp", "youtube_active_cookies.txt");
		if (fs.existsSync(raw) && isValidCookieFile(raw)) {
			return raw;
		}
		// Netscape format
		if (raw.includes("# Netscape") || (raw.includes("\t") && raw.includes(".youtube.com"))) {
			try {
				fs.writeFileSync(targetFile, raw, "utf8");
				if (isValidCookieFile(targetFile)) return targetFile;
			} catch {}
		}
		// JSON array format
		if (raw.startsWith("[") && raw.endsWith("]")) {
			try {
				const parsed = JSON.parse(raw);
				if (Array.isArray(parsed) && parsed.length > 0) {
					let netscape = "# Netscape HTTP Cookie File\n# Generated by bot\n\n";
					for (const c of parsed) {
						const domain = c.domain || ".youtube.com";
						const flag = domain.startsWith(".") ? "TRUE" : "FALSE";
						const p = c.path || "/";
						const secure = c.secure ? "TRUE" : "FALSE";
						const expiry = Math.floor(c.expirationDate || Date.now() / 1000 + 86400 * 365);
						netscape += `${domain}\t${flag}\t${p}\t${secure}\t${expiry}\t${c.name}\t${c.value}\n`;
					}
					fs.writeFileSync(targetFile, netscape, "utf8");
					if (isValidCookieFile(targetFile)) return targetFile;
				}
			} catch (e) {
				console.warn("[CookieHelper] Failed to parse YOUTUBE_COOKIE JSON:", e.message);
			}
		}
		// Key=Value string
		if (raw.includes("=")) {
			try {
				const pairs = raw.split(";").map((s) => s.trim()).filter(Boolean);
				let netscape = "# Netscape HTTP Cookie File\n# Generated by bot\n\n";
				for (const pair of pairs) {
					const eqIdx = pair.indexOf("=");
					if (eqIdx > 0) {
						const name = pair.slice(0, eqIdx).trim();
						const val = pair.slice(eqIdx + 1).trim();
						const expiry = Math.floor(Date.now() / 1000 + 86400 * 365);
						netscape += `.youtube.com\tTRUE\t/\tTRUE\t${expiry}\t${name}\t${val}\n`;
					}
				}
				fs.writeFileSync(targetFile, netscape, "utf8");
				if (isValidCookieFile(targetFile)) return targetFile;
			} catch {}
		}
	}

	// 2. Explicit env path
	const explicit = process.env.YOUTUBE_COOKIES_PATH;
	if (explicit && isValidCookieFile(explicit)) {
		return explicit;
	}

	// 3. Default local files
	const candidates = [
		path.join(process.cwd(), "youtube-cookies.txt"),
		path.join(process.cwd(), "cookies.txt"),
	];
	for (const cand of candidates) {
		if (isValidCookieFile(cand)) {
			return cand;
		}
	}

	return null;
}

/**
 * Helper to locate or build a Netscape cookie file for Instagram
 */
export function getInstagramCookieFilePath() {
	// 1. Explicit env path
	const explicit = process.env.INSTAGRAM_COOKIES_PATH;
	if (explicit && isValidCookieFile(explicit)) {
		return explicit;
	}

	// 2. Default local files
	const candidates = [
		path.join(process.cwd(), "instagram-cookies.txt"),
		path.join(process.cwd(), "cookies.txt"),
	];
	for (const cand of candidates) {
		if (isValidCookieFile(cand)) {
			return cand;
		}
	}

	// 3. From INSTAGRAM_COOKIE environment variable
	const raw = (process.env.INSTAGRAM_COOKIE || "").trim();
	if (raw) {
		const targetFile = path.join(process.cwd(), "instagram-cookies.txt");
		if (fs.existsSync(raw) && isValidCookieFile(raw)) {
			return raw;
		}
		// Netscape format
		if (raw.includes("# Netscape") || (raw.includes("\t") && raw.includes(".instagram.com"))) {
			try {
				fs.writeFileSync(targetFile, raw, "utf8");
				if (isValidCookieFile(targetFile)) return targetFile;
			} catch {}
		}
		// Key=Value string (e.g. "sessionid=...; ds_user_id=...; csrftoken=...")
		if (raw.includes("=")) {
			try {
				const pairs = raw.split(";").map((s) => s.trim()).filter(Boolean);
				let netscape = "# Netscape HTTP Cookie File\n# Generated by bot\n\n";
				for (const pair of pairs) {
					const eqIdx = pair.indexOf("=");
					if (eqIdx > 0) {
						const name = pair.slice(0, eqIdx).trim();
						const val = pair.slice(eqIdx + 1).trim();
						const expiry = Math.floor(Date.now() / 1000 + 86400 * 365);
						netscape += `.instagram.com\tTRUE\t/\tTRUE\t${expiry}\t${name}\t${val}\n`;
					}
				}
				fs.writeFileSync(targetFile, netscape, "utf8");
				if (isValidCookieFile(targetFile)) return targetFile;
			} catch {}
		}
	}

	return null;
}

/**
 * Fallback downloader using yt-dlp binary
 */
const YOUTUBE_PLAYER_CLIENTS = ["android", "web", "ios", "tv", "mediaconnect", "mweb"];

/**
 * Build yt-dlp args for a specific YouTube player client or platform.
 */
function buildYtDlpArgsForClient(url, outputDir, audioOnly, playerClient, cookiePath = undefined, extraArgs = []) {
	const ext = audioOnly ? ".mp3" : ".mp4";
	const tempFile = outputDir
		? path.join(outputDir, `ytdlp_${Date.now()}_${crypto.randomUUID().split("-")[0]}${ext}`)
		: memoryManager.generateTempFileName(ext);

	memoryManager.markFileStatus(tempFile, "downloading");

	const isYouTube = url.includes("youtube.com") || url.includes("youtu.be");
	const isInstagram = url.includes("instagram.com");
	const igCookie = process.env.INSTAGRAM_COOKIE || "";

	const clientArgs = isYouTube && playerClient && playerClient !== "default"
		? ["--extractor-args", `youtube:player_client=${playerClient}`]
		: [];

	const activeCookiePath = cookiePath !== undefined
		? cookiePath
		: (isYouTube ? getYouTubeCookieFilePath() : (isInstagram ? getInstagramCookieFilePath() : null));

	// Make a temporary isolated copy of the cookie file so yt-dlp's writeback does not corrupt the master cookie file
	let isolatedCookiePath = null;
	const tempCookieBase = path.join(
		process.env.TEMP_DIR || "/tmp",
		`ytdlp_cookie_${Date.now()}_${crypto.randomUUID().slice(0, 8)}.txt`
	);
	if (activeCookiePath && fs.existsSync(activeCookiePath)) {
		try {
			isolatedCookiePath = tempCookieBase;
			fs.copyFileSync(activeCookiePath, isolatedCookiePath);
			// Ensure the temp file is writable so yt-dlp does not throw PermissionError on save_cookies
			try { fs.chmodSync(isolatedCookiePath, 0o600); } catch {}
		} catch {
			isolatedCookiePath = activeCookiePath;
		}
	} else if (!isolatedCookiePath && isInstagram && igCookie) {
		// No cookie FILE resolved but a cookie VALUE exists in the env var.
		// Materialise it to a 0600 Netscape file and use --cookies, instead of
		// putting the raw cookie on the command line (visible via `ps`).
		try {
			isolatedCookiePath = tempCookieBase;
			const isNetscape = igCookie.includes("# Netscape") || igCookie.includes("\t");
			const body = isNetscape
				? igCookie
				: `# Netscape HTTP Cookie File\n${igCookie.split(";").map((s) => s.trim()).filter(Boolean).map((pair) => {
					const eq = pair.indexOf("=");
					const name = pair.slice(0, eq).trim();
					const val = pair.slice(eq + 1).trim();
					const expiry = Math.floor(Date.now() / 1000 + 86400 * 365);
					return `.instagram.com\tTRUE\t/\tFALSE\t${expiry}\t${name}\t${val}`;
				}).join("\n")}\n`;
			fs.writeFileSync(isolatedCookiePath, body, "utf8");
			try { fs.chmodSync(isolatedCookiePath, 0o600); } catch {}
		} catch {
			isolatedCookiePath = null; // fall back to no cookies on failure
		}
	}

	const cookieArgs = isolatedCookiePath
		? ["--cookies", isolatedCookiePath]
		: [];

	const formatArg = audioOnly
		? "bestaudio/best"
		: isYouTube
			? "bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720]+bestaudio/best[height<=720]/best"
			: "best[height<=720][ext=mp4]/best[ext=mp4]/best";

	return {
		args: [
			"--no-playlist",
			"--no-update",
			"--windows-filenames",
			"--restrict-filenames",
			...getYtDlpJsRuntimeArgs(),
			"--retries",
			"3",
			"--extractor-retries",
			"3",
			"--fragment-retries",
			"3",
			"--concurrent-fragments",
			"1",
			...clientArgs,
			...extraArgs,
			...cookieArgs,
			...(ffmpegPath ? ["--ffmpeg-location", ffmpegPath] : []),
			"--max-filesize",
			"200M",
			"-f",
			formatArg,
			...(audioOnly ? ["-x", "--audio-format", "mp3", "--audio-quality", "0"] : ["--merge-output-format", "mp4"]),
			"-o",
			tempFile,
			url,
		],
		tempFile,
		isolatedCookiePath,
	};
}

export const downloadWithYtDlp = async (url, outputDir = null, audioOnly = false, signal = null) => {
	// yt-dlp follows redirects itself. Reject a chain that leaves the public
	// internet before the binary ever sees the URL. Search syntax (scsearch1:)
	// is not an HTTP URL and is left to yt-dlp.
	if (typeof url === "string" && /^https?:\/\//i.test(url)) {
		await followSafeRedirects(url);
	}
	const isYouTube = url.includes("youtube.com") || url.includes("youtu.be");
	const isInstagram = url.includes("instagram.com");
	const cookiePath = isYouTube
		? getYouTubeCookieFilePath()
		: (isInstagram ? getInstagramCookieFilePath() : null);

	// PO-token provider (bgutil-compatible PTP). OFF by default: when the
	// operator has not explicitly enabled it, this is a pure no-op (no args,
	// no network). When enabled + healthy, we add `--plugin-dirs` so yt-dlp
	// loads the PTP package and fetches live tokens at extract time. A
	// provider that is down degrades back to the normal cookie/client ladder.
	let poArgs = [];
	if (isYouTube) {
		try {
			const po = await resolvePoTokenOptions();
			poArgs = po.args || [];
			if (po.enabled) {
				console.log(`[yt-dlp] PO-token provider active (${po.args.join(" ")}).`);
			} else if (process.env.PO_TOKEN_PROVIDER_ENABLED && !po.healthy) {
				console.warn(`[yt-dlp] PO-token provider disabled (unhealthy or misconfigured); falling back to the cookie/client ladder.`);
			}
		} catch (e) {
			// Never let PTP wiring break a download.
			console.warn(`[yt-dlp] PO-token setup failed (${e.message}); continuing without it.`);
			poArgs = [];
		}
	}

	const configsToTry = [];
	if (isYouTube) {
		configsToTry.push(...youtubeClientConfigs(cookiePath));
	} else {
		configsToTry.push({ client: "", cookies: cookiePath });
		if (cookiePath) {
			configsToTry.push({ client: "", cookies: null });
		}
	}

	const env = { ...process.env };
	const ffmpegDir = ffmpegPath ? path.dirname(ffmpegPath) : "";
	const userHome = process.env.HOME || "";
	const pathList = [
		ffmpegDir,
		"/opt/homebrew/bin",
		"/usr/local/bin",
		"/usr/bin",
		"/bin",
		userHome ? `${userHome}/.deno/bin` : null,
		userHome ? `${userHome}/.local/bin` : null,
		userHome ? `${userHome}/Library/Python/3.9/bin` : null,
		userHome ? `${userHome}/Library/Python/3.10/bin` : null,
		userHome ? `${userHome}/Library/Python/3.11/bin` : null,
		userHome ? `${userHome}/Library/Python/3.12/bin` : null,
		userHome ? `${userHome}/Library/Python/3.14/bin` : null,
		env.PATH,
	].filter(Boolean);
	env.PATH = pathList.join(path.delimiter);

	// Budgets: extraction (player API, challenges) and media transfer are now
	// SEPARATE so a 60+ second video download is no longer killed by a 45s cap
	// that also covered the extraction. Env-overridable, sized conservatively
	// for a 200MB file on a typical VPS uplink. DOWNLOAD_TIMEOUT_SECONDS was
	// advertised in .env.example but had no consumer; it now sets the overall
	// execution budget when YTDLP_EXECUTION_TIMEOUT_MS is not set.
	const extractTimeoutMs = Number(process.env.YTDLP_EXTRACT_TIMEOUT_MS) || 120000;
	const downloadTimeoutMs = Number(process.env.YTDLP_DOWNLOAD_TIMEOUT_MS) || 300000;
	const executionTimeoutMs =
		Number(process.env.YTDLP_EXECUTION_TIMEOUT_MS) ||
		(Number(process.env.DOWNLOAD_TIMEOUT_SECONDS) > 0
			? Number(process.env.DOWNLOAD_TIMEOUT_SECONDS) * 1000
			: Math.max(extractTimeoutMs + downloadTimeoutMs, 600000));
	const maxAttemptsPerConfig = Number(process.env.YOUTUBE_MAX_RETRIES) || 2;
	const retryBaseMs = Number(process.env.YOUTUBE_RETRY_DELAY) || 2000;

	const runYtDlpAttempt = (bin, args, timeoutMs) =>
		new Promise((resolve, reject) => {
			const opts = {
				timeout: timeoutMs,
				env,
				maxBuffer: 4 * 1024 * 1024, // verbose EJS/JSON failures overflow the 1MB default
				killSignal: "SIGKILL",
			};
			if (signal) opts.signal = signal;
			const child = execFile(bin, args, opts, (err, stdout, stderr) => {
				if (err) {
					// A killed-on-timeout child dies before it can write to stderr,
					// so an empty stderr + non-zero exit is classified as a timeout.
					const msg = stderr ? stderr.trim() : err.message;
					return reject(Object.assign(new Error(msg || "yt-dlp timed out"), {
						classified: msg.length > 0 ? null : "network_timeout",
					}));
				}
				resolve();
			});
			if (signal) {
				signal.addEventListener(
					"abort",
					() => {
						try { child.kill("SIGKILL"); } catch {}
						reject(Object.assign(new Error("Download cancelled"), { classified: "cancelled" }));
					},
					{ once: true }
				);
			}
		});

	let lastErr;
	let firstBlockedErr = null;

	for (const config of configsToTry) {
		if (signal?.aborted) break;
		const client = config.client;
		const activeCookies = config.cookies;
		const { args, tempFile, isolatedCookiePath } = buildYtDlpArgsForClient(url, outputDir, audioOnly, client, activeCookies, poArgs);
		const clientLabel = isYouTube
			? ` (client=${client}, cookies=${Boolean(activeCookies)})`
			: (isInstagram ? ` (instagram, cookies=${Boolean(activeCookies)})` : "");

		try {
			for (let attempt = 1; attempt <= maxAttemptsPerConfig; attempt++) {
				try {
					console.log(`[yt-dlp] Trying${clientLabel} attempt ${attempt}/${maxAttemptsPerConfig}...`);
					await runYtDlpAttempt(ytDlpPath || findBinary("yt-dlp") || "yt-dlp", args, executionTimeoutMs);

					const resolvedFile = resolveDownloadedFile(tempFile);
					if (resolvedFile && fs.existsSync(resolvedFile) && fs.statSync(resolvedFile).size > 0) {
						console.log(`[yt-dlp] Downloaded successfully with client=${client}: ${resolvedFile}`);
						const comp = await ensureWhatsAppCompatibleMedia(resolvedFile, audioOnly);
						if (comp && fs.existsSync(comp) && fs.statSync(comp).size > 0) {
							memoryManager.markFileStatus(comp, "ready");
							return [comp];
						}
					}
					// An empty result after a nominally-successful exit is transient.
					lastErr = Object.assign(new Error("yt-dlp produced an empty file"), { code: "extraction_failed" });
				} catch (err) {
					lastErr = err;

					// Classify the failure; structured codes drive the retry policy.
					// A structured .code (e.g. media_transcode_failed,
					// no_audio_stream) wins over re-classifying the text:
					// those codes already encode the failure, and policies
					// like no_audio_stream must STOP the ladder, not rotate.
					const code = err.code || err.classified || classifyYtDlpError(err.message, { aborted: signal?.aborted });
					if (code === "cancelled") {
						if (fs.existsSync(tempFile)) memoryManager.safeUnlink(tempFile);
						throw Object.assign(new Error("Download cancelled"), { code: "cancelled" });
					}
					// Preserve the first meaningful failure so it can be surfaced
					// if every config fails — but rotate-class failures get priority
					// context: a bot-check 403 is more actionable than a later
					// cookieless extraction glitch.
					if (!firstBlockedErr || code === "bot_check" || code === "http_403") {
						firstBlockedErr = Object.assign(new Error(err.message), { code });
					}
					if (fs.existsSync(tempFile)) memoryManager.safeUnlink(tempFile);

					const step = nextYtDlpStep(code, attempt, { maxAttempts: maxAttemptsPerConfig });
					if (step === "stop") {
						// Permanent failure (deleted/private/age-gate/invalid URL):
						// rotating clients or retrying is pointless, surface now.
						console.warn(`[yt-dlp] Permanent failure (${code}); stopping.`);
						throw Object.assign(new Error(err.message || code), { code });
					}
					if (step === "rotate") {
						console.warn(`[yt-dlp] ${code} on client=${client || "default"}; trying next config...`);
						break; // to the next config
					}
					// "retry": transient — exponential backoff with jitter.
					if (attempt < maxAttemptsPerConfig) {
						const delay = backoffDelayMs(attempt, { baseMs: retryBaseMs, capMs: 30000, jitter: 0.5 });
						console.warn(`[yt-dlp] Transient failure (${code}); backing off ${delay}ms...`);
						try {
							await new Promise((resolve, reject) => {
								const t = setTimeout(resolve, delay);
								if (signal) signal.addEventListener("abort", () => {
									clearTimeout(t);
									reject(Object.assign(new Error("Download cancelled"), { code: "cancelled" }));
								}, { once: true });
							});
						} catch {
							throw Object.assign(new Error("Download cancelled"), { code: "cancelled" });
						}
						continue; // to the next attempt of the same config
					}
					break; // retry budget spent → next config
				}
			}
		} finally {
			// Clean up the per-attempt isolated cookie copy whether we succeeded,
			// rotated, or aborted — matches the pre-existing writeback-safety guard.
			if (isolatedCookiePath && isolatedCookiePath !== activeCookies && fs.existsSync(isolatedCookiePath)) {
				try { fs.unlinkSync(isolatedCookiePath); } catch {}
			}
		}
	}

	// Structured throw: carries .code so errorSanitizer's HINTS can key on it.
	const finalCode = firstBlockedErr?.code || lastErr?.code || "extraction_failed";
	const thrown = new Error(firstBlockedErr?.message || lastErr?.message || "yt-dlp failed");
	thrown.code = finalCode;
	throw thrown;
};

/**
 * Ensures any downloaded video/audio file is 100% compatible with WhatsApp's native mobile/desktop player:
 * - Videos: H.264 (avc1) video + AAC audio + yuv420p + faststart (if silent, adds silent AAC track).
 * - Audios: Clean standard MP3 (libmp3lame) audio.
 */
export async function ensureWhatsAppCompatibleMedia(filePath, audioOnly = false) {
	if (!filePath || !fs.existsSync(filePath)) return filePath;
	if (!ffmpegAvailable) {
		// No ffmpeg at all: transcoding is impossible. Pass the original file
		// through (documented) rather than failing every download — it may
		// still be playable as-is, and the download itself succeeded.
		console.warn(`[MediaFix] ffmpeg not available; skipping WhatsApp compatibility pass for ${filePath}`);
		return filePath;
	}
	try {
		const stats = await fs.promises.stat(filePath);
		if (stats.size === 0) return filePath;

		const ffprobeBin = findBinary("ffprobe")
			|| (process.env.FFMPEG_DIR ? path.join(process.env.FFMPEG_DIR, "ffprobe") : null)
			|| "ffprobe";
		const probeOutput = await new Promise((resolve, reject) => {
			execFile(
				ffprobeBin,
				["-v", "error", "-show_entries", "stream=index,codec_name,codec_type,pix_fmt", "-of", "json", filePath],
				{ timeout: 15000 },
				(err, stdout, stderr) => {
					if (err) return reject(new Error(stderr || err.message));
					resolve(stdout.toString());
				}
			);
		}).catch((err) => {
			console.warn(`[MediaFix] ffprobe check skipped: ${err.message}`);
			return "{}";
		});

		const info = JSON.parse(probeOutput || "{}");
		const streams = info.streams || [];
		const videoStream = streams.find((s) => s.codec_type === "video");
		const audioStream = streams.find((s) => s.codec_type === "audio");

		const ffmpegBin = ffmpegPath || findBinary("ffmpeg") || "ffmpeg";

		// 1. Audio-only requested
		if (audioOnly) {
			if (!audioStream && !videoStream) {
				throw new CobaltDownloadError("no_audio_stream", "The requested media has no audio track.");
			}
			const isMp3 = audioStream && audioStream.codec_name === "mp3";
			if (isMp3 && !videoStream && filePath.endsWith(".mp3")) {
				return filePath;
			}
			console.log(`[MediaFix] Extracting/transcoding audio ${filePath} to clean MP3 for WhatsApp (acodec=${audioStream?.codec_name || "unknown"})...`);
			const ext = path.extname(filePath) || ".mp3";
			const fixedFile = filePath.replace(new RegExp(`\\${ext}$`), `_wa_${Date.now()}.mp3`);

			await new Promise((resolve, reject) => {
				execFile(ffmpegBin, [
					"-y", "-i", filePath,
					"-vn",
					"-c:a", "libmp3lame",
					"-b:a", "192k",
					fixedFile
				], { timeout: 60000 }, (err, stdout, stderr) => {
					if (err) return reject(new Error(stderr || err.message));
					resolve();
				});
			});

			if (fs.existsSync(fixedFile) && fs.statSync(fixedFile).size > 0) {
				memoryManager.safeUnlink(filePath);
				memoryManager.markFileStatus(fixedFile, "ready");
				return fixedFile;
			}
			const txErr = new Error("Transcode produced no output (audio extraction failed)");
			txErr.code = "media_transcode_failed";
			throw txErr;
		}

		// 1b. Still images (ffprobe reports images as 1-frame codec_type="video" with mjpeg/png/webp/etc.)
		// Must be checked BEFORE video transcoding so images are never converted to MP4 videos.
		if (!audioOnly && !audioStream) {
			const IMAGE_CODECS = new Set(["mjpeg", "png", "webp", "bmp", "tiff", "avif", "heic"]);
			const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tiff", ".avif", ".heic"]);
			const fileExtLower = path.extname(filePath).toLowerCase();
			const fileCheck = validateDownloadedFile(filePath, "auto");
			const isImageCodec = videoStream && IMAGE_CODECS.has(videoStream.codec_name);
			const isImageFile = fileCheck.type === "image" || isImageCodec || IMAGE_EXTS.has(fileExtLower);

			if (isImageFile) {
				let targetExt = ".jpg";
				if (videoStream?.codec_name === "png" || fileExtLower === ".png") targetExt = ".png";
				else if (videoStream?.codec_name === "webp" || fileExtLower === ".webp") targetExt = ".webp";

				if (targetExt === ".webp") {
					const jpgOut = filePath.replace(/\.[^.]+$/, `_wa_${Date.now()}.jpg`);
					try {
						await new Promise((resolve, reject) => {
							execFile(ffmpegBin, ["-y", "-i", filePath, "-q:v", "2", jpgOut], { timeout: 30000 }, (err, _stdout, stderr) => {
								if (err) return reject(new Error(stderr || err.message));
								resolve();
							});
						});
						if (fs.existsSync(jpgOut) && fs.statSync(jpgOut).size > 0) {
							memoryManager.safeUnlink(filePath);
							memoryManager.markFileStatus(jpgOut, "ready");
							return jpgOut;
						}
					} catch (webpErr) {
						console.warn(`[MediaFix] WebP->JPG conversion failed (${webpErr.message}), returning original`);
					}
				}

				if (fileExtLower === ".mp4" || fileExtLower === ".bin" || !fileExtLower) {
					const fixedImgPath = filePath.replace(/\.[^.]+$/, "") + targetExt;
					if (fixedImgPath !== filePath) {
						fs.renameSync(filePath, fixedImgPath);
						memoryManager.markFileStatus(fixedImgPath, "ready");
						return fixedImgPath;
					}
				}
				return filePath;
			}
		}

		// 2. Video files
		if (videoStream) {
			const isH264 = videoStream.codec_name === "h264";
			const isYuv420p = videoStream.pix_fmt === "yuv420p";
			const hasAac = audioStream && audioStream.codec_name === "aac";

			// Already 100% WhatsApp compliant
			if (isH264 && isYuv420p && hasAac) {
				return filePath;
			}

			console.log(`[MediaFix] Transcoding video ${filePath} for WhatsApp compatibility (vcodec=${videoStream.codec_name}, acodec=${audioStream?.codec_name || "none"})...`);
			const ext = path.extname(filePath) || ".mp4";
			const fixedFile = filePath.replace(new RegExp(`\\${ext}$`), `_wa_${Date.now()}${ext}`);

			const args = ["-y", "-i", filePath];
			if (!audioStream) {
				// Inject silent stereo audio track so WhatsApp player does not reject video
				args.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100");
			}

			args.push(
				"-c:v", isH264 && isYuv420p ? "copy" : "libx264",
				...(isH264 && isYuv420p ? [] : ["-pix_fmt", "yuv420p", "-preset", "ultrafast", "-crf", "24", "-threads", "2"]),
				"-c:a", hasAac ? "copy" : "aac",
				...(hasAac ? [] : ["-b:a", "128k"]),
				"-shortest",
				"-movflags", "+faststart",
				fixedFile
			);

			await new Promise((resolve, reject) => {
				execFile(ffmpegBin, args, { timeout: 120000 }, (err, stdout, stderr) => {
					if (err) return reject(new Error(stderr || err.message));
					resolve();
				});
			});

			if (fs.existsSync(fixedFile) && fs.statSync(fixedFile).size > 0) {
				memoryManager.safeUnlink(filePath);
				memoryManager.markFileStatus(fixedFile, "ready");
				return fixedFile;
			}
			const videoTxErr = new Error("Transcode produced no output (video compatibility pass failed)");
			videoTxErr.code = "media_transcode_failed";
			throw videoTxErr;
		} else if (audioStream) {
			// 3. Audio files
			const isMp3 = audioStream.codec_name === "mp3";
			if (isMp3 && filePath.endsWith(".mp3")) {
				return filePath;
			}

			console.log(`[MediaFix] Transcoding audio ${filePath} to clean MP3 for WhatsApp (acodec=${audioStream.codec_name})...`);
			const ext = path.extname(filePath) || ".mp3";
			const fixedFile = filePath.replace(new RegExp(`\\${ext}$`), `_wa_${Date.now()}.mp3`);

			await new Promise((resolve, reject) => {
				execFile(ffmpegBin, [
					"-y", "-i", filePath,
					"-vn",
					"-c:a", "libmp3lame",
					"-b:a", "192k",
					fixedFile
				], { timeout: 60000 }, (err, stdout, stderr) => {
					if (err) return reject(new Error(stderr || err.message));
					resolve();
				});
			});

			if (fs.existsSync(fixedFile) && fs.statSync(fixedFile).size > 0) {
				memoryManager.safeUnlink(filePath);
				memoryManager.markFileStatus(fixedFile, "ready");
				return fixedFile;
			}
			const audioTxErr = new Error("Transcode produced no output (audio conversion failed)");
			audioTxErr.code = "media_transcode_failed";
			throw audioTxErr;
		}
	} catch (err) {
		// A coded media error is a DEFINITIVE failure of the compatibility
		// pass (e.g. "no audio stream", "transcode produced no output") —
		// surface it so the user gets a meaningful message instead of a
		// cryptic Baileys upload failure later (finding #8). Everything else
		// (probe skipped, unexpected) still degrades to the original file.
		if (err && err.code && (err.code === "media_transcode_failed" || err.code === "no_audio_stream")) {
			console.warn(`[MediaFix] Compatibility pass failed (${err.code}): ${err.message}`);
			throw err;
		}
		console.warn(`[MediaFix] Transcoding skipped or failed: ${err.message}`);
	}

	return filePath;
}

/**
 * Dedicated Downloader for Instagram using yt-dlp with authenticated cookies
 * Handles Reels, TV videos, single photos, and multi-slide carousel posts.
 */
export const downloadInstagramMedia = async (url, outputDir = null, audioOnly = false, signal = null) => {
	const normalizedUrl = normalizeInstagramUrl(url);
	if (typeof normalizedUrl === "string" && /^https?:\/\//i.test(normalizedUrl)) {
		await followSafeRedirects(normalizedUrl);
	}
	const cookiePath = getInstagramCookieFilePath();
	const outDir = outputDir || process.env.TEMP_DIR || path.join(process.cwd(), "temp");
	if (!fs.existsSync(outDir)) {
		fs.mkdirSync(outDir, { recursive: true });
	}

	let imgIndex = null;
	try {
		const parsed = new URL(normalizedUrl);
		imgIndex = parsed.searchParams.get("img_index") || parsed.searchParams.get("index");
	} catch (_) {}

	const isReel = normalizedUrl.includes("/reel/") || normalizedUrl.includes("/reels/") || normalizedUrl.includes("/tv/");

	const env = { ...process.env };
	const ffmpegDir = ffmpegPath ? path.dirname(ffmpegPath) : "";
	const userHome = process.env.HOME || "";
	const pathList = [
		ffmpegDir,
		"/opt/homebrew/bin",
		"/usr/local/bin",
		"/usr/bin",
		"/bin",
		userHome ? `${userHome}/.local/bin` : null,
		env.PATH,
	].filter(Boolean);
	env.PATH = pathList.join(path.delimiter);

	// Case 1: Simple single Reel or TV video without specific index
	if (isReel && !imgIndex) {
		console.log(`[Instagram DL] Downloading single reel/video for ${normalizedUrl}...`);
		const ext = audioOnly ? ".mp3" : ".mp4";
		const tempFile = path.join(outDir, `ig_${Date.now()}_${crypto.randomUUID().split("-")[0]}${ext}`);
		memoryManager.markFileStatus(tempFile, "downloading");

		const args = [
			"--no-update",
			"--windows-filenames",
			"--restrict-filenames",
			...getYtDlpJsRuntimeArgs(),
			...(cookiePath ? ["--cookies", cookiePath] : []),
			...(ffmpegPath ? ["--ffmpeg-location", ffmpegPath] : []),
			"--max-filesize", "200M",
			"-f", audioOnly ? "bestaudio/best" : "best[vcodec^=avc1]/best[vcodec^=h264]/bestvideo[vcodec^=avc1]+bestaudio[acodec^=mp4a]/bestvideo[vcodec^=h264]+bestaudio/best[height<=720][ext=mp4]/best[ext=mp4]/best",
			...(audioOnly ? ["-x", "--audio-format", "mp3", "--audio-quality", "0"] : ["--merge-output-format", "mp4"]),
			"-o", tempFile,
			normalizedUrl,
		];

		await new Promise((resolve, reject) => {
			const opts = { timeout: 60000, env };
			if (signal) opts.signal = signal;
			const child = execFile(ytDlpPath || findBinary("yt-dlp") || "yt-dlp", args, opts, (err, stdout, stderr) => {
				if (err && !resolveDownloadedFile(tempFile)) {
					return reject(new Error(stderr || err.message));
				}
				resolve();
			});
			if (signal) {
				signal.addEventListener("abort", () => {
					child.kill("SIGTERM");
					reject(new Error("Download cancelled"));
				}, { once: true });
			}
		});

		const resolvedFile = resolveDownloadedFile(tempFile);
		if (resolvedFile && fs.existsSync(resolvedFile) && fs.statSync(resolvedFile).size > 0) {
			const comp = await ensureWhatsAppCompatibleMedia(resolvedFile, audioOnly);
			if (comp && fs.existsSync(comp) && fs.statSync(comp).size > 0) {
				memoryManager.markFileStatus(comp, "ready");
				return [comp];
			}
		}
	}

	// Case 2: Post / Carousel (contains photos, videos, or specific img_index)
	console.log(`[Instagram DL] Extracting metadata for post ${normalizedUrl} (index=${imgIndex || "all"})...`);
	const jsonArgs = [
		"--no-update",
		"--windows-filenames",
		"--restrict-filenames",
		...getYtDlpJsRuntimeArgs(),
		...(cookiePath ? ["--cookies", cookiePath] : []),
		"--ignore-no-formats-error",
		"--ignore-errors",
		"-j",
	];
	if (imgIndex) {
		jsonArgs.push("--playlist-items", String(imgIndex));
	}
	jsonArgs.push(normalizedUrl);

	const items = await new Promise((resolve, reject) => {
		const opts = { timeout: 45000, maxBuffer: 15 * 1024 * 1024, env };
		if (signal) opts.signal = signal;
		const child = execFile(ytDlpPath || findBinary("yt-dlp") || "yt-dlp", jsonArgs, opts, (err, stdout, stderr) => {
			if (!stdout && err) return reject(new Error(stderr || err.message));
			const lines = (stdout || "").trim().split("\n").filter(Boolean);
			const parsedItems = [];
			for (const line of lines) {
				try {
					parsedItems.push(JSON.parse(line));
				} catch (_) {}
			}
			resolve(parsedItems);
		});
		if (signal) {
			signal.addEventListener("abort", () => {
				child.kill("SIGTERM");
				reject(new Error("Download cancelled"));
			}, { once: true });
		}
	});

	if (!items || items.length === 0) {
		throw new Error("No media items found for Instagram post");
	}

	const downloadedFiles = [];
	let hadAudioCandidate = false;
	for (let i = 0; i < items.length; i++) {
		if (signal?.aborted) throw new Error("Download cancelled");
		const item = items[i];
		const playlistIndex = item.playlist_index || (imgIndex ? imgIndex : (i + 1));

		if (audioOnly) {
			const hasMedia = Boolean(item.url) || (item.formats && item.formats.length > 0);
			if (hasMedia) {
				hadAudioCandidate = true;
				console.log(`[Instagram DL] Downloading audio for item ${playlistIndex}...`);
				const tempFile = path.join(outDir, `ig_audio_${Date.now()}_${playlistIndex}_${crypto.randomUUID().split("-")[0]}.mp3`);
				memoryManager.markFileStatus(tempFile, "downloading");

				try {
					await new Promise((resolve, reject) => {
						const opts = { timeout: 60000, env };
						if (signal) opts.signal = signal;
						const child = execFile(ytDlpPath || findBinary("yt-dlp") || "yt-dlp", [
							"--no-update",
							"--windows-filenames",
							"--restrict-filenames",
							...getYtDlpJsRuntimeArgs(),
							...(cookiePath ? ["--cookies", cookiePath] : []),
							...(ffmpegPath ? ["--ffmpeg-location", ffmpegPath] : []),
							"--playlist-items", String(playlistIndex),
							"-f", "bestaudio/best",
							"-x", "--audio-format", "mp3", "--audio-quality", "0",
							"-o", tempFile,
							normalizedUrl,
						], opts, (err, stdout, stderr) => {
							if (err && !resolveDownloadedFile(tempFile)) {
								return reject(new Error(stderr || err.message));
							}
							resolve();
						});
						if (signal) {
							signal.addEventListener("abort", () => {
								child.kill("SIGTERM");
								reject(new Error("Download cancelled"));
							}, { once: true });
						}
					});

					const resolved = resolveDownloadedFile(tempFile);
					if (resolved && fs.existsSync(resolved) && fs.statSync(resolved).size > 0) {
						memoryManager.markFileStatus(resolved, "ready");
						downloadedFiles.push(resolved);
						break;
					}
				} catch (aErr) {
					console.warn(`[Instagram DL] Audio item ${playlistIndex} download failed:`, aErr.message);
					if (fs.existsSync(tempFile)) memoryManager.safeUnlink(tempFile);
				}
			}
		} else {
			const hasVideo = Boolean(item.url) || (item.formats && item.formats.length > 0 && item.vcodec !== "none");
			if (hasVideo) {
				console.log(`[Instagram DL] Downloading video item ${playlistIndex}...`);
				const tempFile = path.join(outDir, `ig_${Date.now()}_${playlistIndex}_${crypto.randomUUID().split("-")[0]}.mp4`);
				memoryManager.markFileStatus(tempFile, "downloading");

				try {
					await new Promise((resolve, reject) => {
						const opts = { timeout: 60000, env };
						if (signal) opts.signal = signal;
						const child = execFile(ytDlpPath || findBinary("yt-dlp") || "yt-dlp", [
							"--no-update",
							"--windows-filenames",
							"--restrict-filenames",
							...getYtDlpJsRuntimeArgs(),
							...(cookiePath ? ["--cookies", cookiePath] : []),
							...(ffmpegPath ? ["--ffmpeg-location", ffmpegPath] : []),
							"--playlist-items", String(playlistIndex),
							"-f", "bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best[height<=720][ext=mp4]/best",
							"--merge-output-format", "mp4",
							"-o", tempFile,
							normalizedUrl,
						], opts, (err, stdout, stderr) => {
							if (err && !resolveDownloadedFile(tempFile)) {
								return reject(new Error(stderr || err.message));
							}
							resolve();
						});
						if (signal) {
							signal.addEventListener("abort", () => {
								child.kill("SIGTERM");
								reject(new Error("Download cancelled"));
							}, { once: true });
						}
					});

					const resolved = resolveDownloadedFile(tempFile);
					if (resolved && fs.existsSync(resolved) && fs.statSync(resolved).size > 0) {
						memoryManager.markFileStatus(resolved, "ready");
						downloadedFiles.push(resolved);
					}
				} catch (vErr) {
					console.warn(`[Instagram DL] Video item ${playlistIndex} download failed:`, vErr.message);
					if (fs.existsSync(tempFile)) memoryManager.safeUnlink(tempFile);
				}
			} else {
				// Photo item
				const thumbs = item.thumbnails || [];
				const bestThumb = thumbs.length > 0 ? thumbs[thumbs.length - 1] : { url: item.thumbnail };
				const thumbUrl = bestThumb?.url || item.url;
				if (thumbUrl) {
					console.log(`[Instagram DL] Downloading photo item ${playlistIndex} (${bestThumb?.resolution || "best"})...`);
					const tempFile = path.join(outDir, `ig_${Date.now()}_${playlistIndex}_${crypto.randomUUID().split("-")[0]}.jpg`);
					memoryManager.markFileStatus(tempFile, "downloading");
					const fileStream = fs.createWriteStream(tempFile);
					try {
						const dlRes = await fetchMediaPinned(thumbUrl, {
							responseType: "stream",
							timeout: 30000,
							signal: signal,
						});
						await pipeline(dlRes.data, fileStream);
						if (fs.existsSync(tempFile) && fs.statSync(tempFile).size > 0) {
							memoryManager.markFileStatus(tempFile, "ready");
							downloadedFiles.push(tempFile);
						} else if (fs.existsSync(tempFile)) {
							memoryManager.safeUnlink(tempFile);
						}
					} catch (pErr) {
						if (fileStream && !fileStream.destroyed) fileStream.destroy();
						if (fs.existsSync(tempFile)) memoryManager.safeUnlink(tempFile);
						console.warn(`[Instagram DL] Photo item ${playlistIndex} download failed:`, pErr.message);
					}
				}
			}
		}
	}

	const finalFiles = [];
	for (const f of downloadedFiles) {
		try {
			const comp = await ensureWhatsAppCompatibleMedia(f, audioOnly);
			if (comp && fs.existsSync(comp) && fs.statSync(comp).size > 0) {
				finalFiles.push(comp);
			}
		} catch (compErr) {
			// One slide's compatibility pass failing must not sink the whole
			// carousel — skip it and keep the rest (finding #8).
			console.warn(`[Instagram DL] Skipping ${f}: ${compErr.code || ""} ${compErr.message}`);
			if (fs.existsSync(f)) memoryManager.safeUnlink(f);
		}
	}

	if (finalFiles.length === 0) {
		if (audioOnly && !hadAudioCandidate) {
			throw new CobaltDownloadError("no_audio_stream", "This Instagram post contains only image(s) with no audio track.");
		}
		throw new Error("Instagram download yielded no valid files");
	}

	console.log(`[Instagram DL] Successfully downloaded ${finalFiles.length} file(s)`);
	return finalFiles;
};

// Backwards compatibility alias
export const downloadWithSnapSave = downloadInstagramMedia;

/**
 * Processes Cobalt response data (tunnel, stream, redirect, picker) and downloads the media file(s).
 */
const downloadFromCobaltData = async (data, url, outputDir, audioOnly, signal, onProgress) => {
	const isReelOrTv = url.includes("/reel/") || url.includes("/reels/") || url.includes("/tv/");
	const items = [];

	const urlExt = (u) => {
		try {
			const pathname = new URL(u).pathname;
			const dotIdx = pathname.lastIndexOf(".");
			if (dotIdx >= 0) return pathname.slice(dotIdx + 1).toLowerCase();
		} catch {}
		return null;
	};

	const isVideoUrl = (item) => {
		const ext = urlExt(item.url);
		if (ext && ["mp4", "webm", "mov", "m3u8"].includes(ext)) return true;
		if (item.type === "video") return true;
		return false;
	};

	const IMAGE_URL_EXTS = ["jpg", "jpeg", "png", "webp", "gif", "bmp", "avif"];
	const inferTypeFromMeta = (itemUrl, filename) => {
		if (audioOnly) return "audio";
		const extFromUrl = urlExt(itemUrl);
		const extFromName = filename ? path.extname(filename).slice(1).toLowerCase() : null;
		if ((extFromUrl && IMAGE_URL_EXTS.includes(extFromUrl)) || (extFromName && IMAGE_URL_EXTS.includes(extFromName))) {
			return "photo";
		}
		return "auto";
	};

	if (data.status === "picker" && Array.isArray(data.picker)) {
		if (audioOnly) {
			if (data.url) {
				items.push({ url: data.url, type: "audio" });
			} else if (data.audio) {
				items.push({ url: data.audio, type: "audio" });
			} else {
				const audioItem = data.picker.find((item) => item.type === "audio");
				if (audioItem?.url) {
					items.push({ url: audioItem.url, type: "audio" });
				} else {
					const videoItem = data.picker.find(isVideoUrl);
					if (videoItem?.url) {
						items.push({ url: videoItem.url, type: "audio" });
					}
				}
			}
		} else {
			const videoItems = data.picker.filter(isVideoUrl);
			const otherItems = data.picker.filter((item) => !isVideoUrl(item));

			if (videoItems.length > 0) {
				const sorted = [...videoItems].sort((a, b) => {
					const extA = urlExt(a.url);
					const extB = urlExt(b.url);
					if (["mp4", "webm", "mov", "m3u8"].includes(extA) && !["mp4", "webm", "mov", "m3u8"].includes(extB)) return -1;
					if (!["mp4", "webm", "mov", "m3u8"].includes(extA) && ["mp4", "webm", "mov", "m3u8"].includes(extB)) return 1;
					return 0;
				});
				sorted.forEach((item) => {
					if (item.url) items.push({ url: item.url, type: "video" });
				});
			} else if (otherItems.length > 0 && !isReelOrTv) {
				otherItems.forEach((item) => {
					if (item.url) items.push({ url: item.url, type: item.type || "photo" });
				});
			} else if (isReelOrTv) {
				for (const item of data.picker) {
					if (item.url) items.push({ url: item.url, type: item.type || "auto" });
				}
			}
		}
	} else if (data.status === "tunnel" || data.status === "redirect") {
		if (data.url) {
			items.push({ url: data.url, type: inferTypeFromMeta(data.url, data.filename) });
		}
	} else if (data.status === "local-processing") {
		if (Array.isArray(data.tunnel)) {
			data.tunnel.forEach((tUrl) => items.push({ url: tUrl, type: inferTypeFromMeta(tUrl, data.filename) }));
		}
	} else if (data.status === "success" || data.status === "stream") {
		if (data.url) {
			items.push({ url: data.url, type: inferTypeFromMeta(data.url, data.filename) });
		}
	}

	if (items.length === 0) return [];

	const downloadedFiles = [];
	for (const itemObj of items) {
		if (signal?.aborted) break;

		const itemUrl = typeof itemObj === "string" ? itemObj : itemObj.url;
		const itemType = typeof itemObj === "string" ? "auto" : itemObj.type;
		if (!itemUrl) continue;

		const isExplicitPhoto = itemType === "photo" || itemType === "image";
		const expectedType = audioOnly ? "audio" : isExplicitPhoto ? "photo" : itemType === "video" ? "video" : "auto";
		const ext = audioOnly ? ".mp3" : isExplicitPhoto ? ".jpg" : ".mp4";

		const tempFile = outputDir
			? path.join(outputDir, `cobalt_${Date.now()}_${crypto.randomUUID().split("-")[0]}${ext}`)
			: memoryManager.generateTempFileName(ext);

		const streamController = new AbortController();
		if (signal) {
			signal.addEventListener("abort", () => streamController.abort(), { once: true });
		}
		const fileStream = fs.createWriteStream(tempFile);
		let lastProgress = Date.now();
		onProgress?.();
		let downloadedBytes = 0;

		try {
			// Pinned-DNS + redirect-validated stream (findings #1/#2/#4): every
			// hop is validated against a public IP set before connecting, and an
			// unvalidated / private / metadata target fails closed. The local
			// engine host is trusted so the primary path still works.
			const downloadReq = await fetchMediaPinned(itemUrl, {
				responseType: "stream",
				timeout: 90000,
				signal: streamController.signal,
				maxContentLength: 200 * 1024 * 1024,
				headers: {
					"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
					Accept: "*/*",
				},
				onDownloadProgress: (progress) => {
					downloadedBytes = progress.loaded;
					lastProgress = Date.now();
					onProgress?.();
				},
			});

			downloadReq.data.on("data", (chunk) => {
				downloadedBytes += chunk.length;
				lastProgress = Date.now();
				onProgress?.();
			});

			// Stall detection: abort if no progress for 30s
			const stallInterval = setInterval(() => {
				if (Date.now() - lastProgress > 30000) {
					streamController.abort();
					if (downloadReq.data?.destroy) downloadReq.data.destroy();
				}
			}, 5000);

			try {
				await pipeline(downloadReq.data, fileStream);
			} finally {
				clearInterval(stallInterval);
			}
		} catch (dlErr) {
			if (fileStream && !fileStream.destroyed) fileStream.destroy();
			if (fs.existsSync(tempFile)) memoryManager.safeUnlink(tempFile);
			console.warn(`[Cobalt] Stream download error for ${itemUrl}:`, dlErr.message);
			continue;
		}

		const validation = validateDownloadedFile(tempFile, expectedType);
		if (!validation.valid) {
			console.warn(`[Cobalt] File validation failed (${validation.reason}): ${tempFile}`);
			if (fs.existsSync(tempFile)) memoryManager.safeUnlink(tempFile);
			continue;
		}

		let finalTempFile = tempFile;
		if (validation.type === "image" && tempFile.toLowerCase().endsWith(".mp4")) {
			const renamed = tempFile.replace(/\.mp4$/i, ".jpg");
			fs.renameSync(tempFile, renamed);
			finalTempFile = renamed;
		}

		memoryManager.markFileStatus(finalTempFile, "ready");
		downloadedFiles.push(finalTempFile);
	}

	const finalFiles = [];
	for (const f of downloadedFiles) {
		try {
			const comp = await ensureWhatsAppCompatibleMedia(f, audioOnly);
			if (comp && fs.existsSync(comp) && fs.statSync(comp).size > 0) {
				finalFiles.push(comp);
			}
		} catch (compErr) {
			// One item's compatibility pass failing must not sink the rest (finding #8).
			console.warn(`[Cobalt] Skipping ${f}: ${compErr.code || ""} ${compErr.message}`);
			if (fs.existsSync(f)) memoryManager.safeUnlink(f);
		}
	}
	return finalFiles;
};

/**
 * Dedicated Downloader for Twitter / X using modern GraphQL API
 * Handles video, GIF, photos, and provides exact error reasons (e.g. deleted post).
 */
export const downloadTwitterMedia = async (url, outputDir = null, audioOnly = false, signal = null) => {
	const tweetIdMatch = url.match(/(?:twitter|x)\.com\/(?:#!\/)?(?:\w+)\/status(?:es)?\/(\d+)/i);
	if (!tweetIdMatch || !tweetIdMatch[1]) {
		throw new CobaltDownloadError("invalid_twitter_url", "Invalid Twitter/X URL format.");
	}
	const tweetId = tweetIdMatch[1];
	const outDir = outputDir || process.env.TEMP_DIR || path.join(process.cwd(), "temp");
	if (!fs.existsSync(outDir)) {
		fs.mkdirSync(outDir, { recursive: true });
	}

	console.log(`[TwitterDL] Fetching Twitter/X tweet ${tweetId}...`);

	// 1. Get Guest Token from X
	const guestTokenRes = await axios.post(
		"https://api.x.com/1.1/guest/activate.json",
		null,
		{
			headers: {
				authorization: "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA",
				"user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
			},
			timeout: 10000,
			signal,
		}
	).catch((err) => {
		console.warn(`[TwitterDL] Guest token activation failed: ${err.message}`);
		return null;
	});

	const guestToken = guestTokenRes?.data?.guest_token;
	if (!guestToken) {
		throw new CobaltDownloadError("twitter_token_failed", "Could not obtain Twitter guest token.");
	}

	// 2. Query TweetResultByRestId GraphQL API
	const variables = JSON.stringify({
		tweetId,
		withCommunity: false,
		includePromotedContent: false,
		withVoice: false,
	});
	const features = JSON.stringify({
		creator_subscriptions_tweet_preview_api_enabled: true,
		communities_web_enable_tweet_community_results_fetch: true,
		c9s_tweet_anatomy_moderator_badge_enabled: true,
		tweetypie_unmention_optimization_enabled: true,
		responsive_web_edit_tweet_api_enabled: true,
		graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
		view_counts_everywhere_api_enabled: true,
		longform_notetweets_consumption_enabled: true,
		responsive_web_twitter_article_tweet_consumption_enabled: true,
		tweet_awards_web_tipping_enabled: false,
		creator_subscriptions_quote_tweet_preview_enabled: false,
		freedom_of_speech_not_reach_fetch_enabled: true,
		standardized_nudges_misinfo: true,
		tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
		rweb_video_timestamps_enabled: true,
		longform_notetweets_rich_text_read_enabled: true,
		longform_notetweets_inline_media_enabled: true,
		responsive_web_enhance_cards_enabled: false,
	});

	const gqlUrl = `https://x.com/i/api/graphql/2ICDjqPd81tulZcYrtpTuQ/TweetResultByRestId?variables=${encodeURIComponent(variables)}&features=${encodeURIComponent(features)}`;

	const tweetDataRes = await axios.get(gqlUrl, {
		headers: {
			authorization: "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA",
			"x-guest-token": guestToken,
			"user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
		},
		timeout: 15000,
		signal,
	}).catch((err) => {
		throw new CobaltDownloadError("twitter_api_error", `Twitter API request failed: ${err.message}`);
	});

	let result = tweetDataRes.data?.data?.tweetResult?.result;
	if (!result || Object.keys(result).length === 0) {
		throw new CobaltDownloadError("twitter_post_deleted", "This post was deleted by the author or does not exist on Twitter/X.");
	}

	if (result.__typename === "TweetUnavailable" || result.__typename === "TweetTombstone") {
		const reason = result.tombstone?.text?.text || result.reason || "Post unavailable";
		throw new CobaltDownloadError("twitter_post_unavailable", `Twitter post unavailable: ${reason}`);
	}

	if (result.__typename === "TweetWithVisibilityResults") {
		result = result.tweet || result;
	}

	const legacy = result.legacy || {};
	const mediaItems = legacy.extended_entities?.media || legacy.entities?.media || [];

	if (!mediaItems || mediaItems.length === 0) {
		throw new CobaltDownloadError("twitter_no_media", "This post does not contain any video or downloadable media.");
	}

	const downloadedFiles = [];

	for (let i = 0; i < mediaItems.length; i++) {
		if (signal?.aborted) break;
		const item = mediaItems[i];
		const isVideo = item.type === "video" || item.type === "animated_gif";

		if (isVideo && item.video_info?.variants) {
			const mp4Variants = item.video_info.variants.filter((v) => v.content_type === "video/mp4" && v.url);
			if (mp4Variants.length === 0) continue;
			// Sort by bitrate descending
			const bestVariant = mp4Variants.reduce((prev, curr) => (Number(curr.bitrate || 0) > Number(prev.bitrate || 0) ? curr : prev));
			const ext = audioOnly ? ".mp3" : ".mp4";
			const tempFile = path.join(outDir, `twitter_${tweetId}_${i}${ext}`);
			memoryManager.markFileStatus(tempFile, "downloading");

			console.log(`[TwitterDL] Downloading video variant (bitrate: ${bestVariant.bitrate})...`);
			const streamRes = await fetchMediaPinned(bestVariant.url, { responseType: "stream", timeout: 60000, signal });
			const writer = fs.createWriteStream(tempFile);
			await pipeline(streamRes.data, writer);

			const validCheck = validateDownloadedFile(tempFile, "video");
			if (!validCheck.valid) {
				memoryManager.safeUnlink(tempFile);
				continue;
			}
			const fixedFile = await ensureWhatsAppCompatibleMedia(tempFile, audioOnly);
			if (fixedFile && fs.existsSync(fixedFile) && fs.statSync(fixedFile).size > 0) {
				downloadedFiles.push(fixedFile);
			}
			if (audioOnly) break;
		} else if (!isVideo && item.media_url_https && !audioOnly) {
			const photoUrl = `${item.media_url_https}?name=orig`;
			const tempFile = path.join(outDir, `twitter_${tweetId}_${i}.jpg`);
			memoryManager.markFileStatus(tempFile, "downloading");

			console.log(`[TwitterDL] Downloading photo...`);
			const streamRes = await fetchMediaPinned(photoUrl, { responseType: "stream", timeout: 30000, signal });
			const writer = fs.createWriteStream(tempFile);
			await pipeline(streamRes.data, writer);

			const validCheck = validateDownloadedFile(tempFile, "image");
			if (!validCheck.valid) {
				memoryManager.safeUnlink(tempFile);
				continue;
			}
			memoryManager.markFileStatus(tempFile, "ready");
			downloadedFiles.push(tempFile);
		}
	}

	if (downloadedFiles.length === 0) {
		throw new CobaltDownloadError("twitter_download_failed", "Could not download media from Twitter/X post.");
	}

	const finalFiles = [];
	for (const f of downloadedFiles) {
		try {
			const comp = await ensureWhatsAppCompatibleMedia(f, audioOnly);
			if (comp && fs.existsSync(comp) && fs.statSync(comp).size > 0) {
				finalFiles.push(comp);
			}
		} catch (compErr) {
			// One item's compatibility pass failing must not sink the rest (finding #8).
			console.warn(`[TwitterDL] Skipping ${f}: ${compErr.code || ""} ${compErr.message}`);
			if (fs.existsSync(f)) memoryManager.safeUnlink(f);
		}
	}

	return finalFiles;
};

/**
 * Download media via Cobalt Engine.
 *
 * Priority order:
 *   1. YouTube → yt-dlp FIRST (client rotation + cookies), because Cobalt
 *      aggressively blocks YouTube with bot_check even with cookies.
 *   2. Twitter/X → dedicated GraphQL downloader.
 *   3. Local Cobalt engine, COBALT_API_URL, public fallback.
 *   4. Instagram → dedicated downloader.
 *   5. Everything else → yt-dlp binary as last resort.
 */
export const downloadViaCobalt = async (url, outputDir = null, audioOnly = false, signal = null, onProgress = null) => {
	if (!validateUrl(url) || !isValidHttpUrl(url)) {
		throw new CobaltDownloadError("invalid_url", "Please provide a valid HTTP/HTTPS URL.");
	}

	let lastError = null;
	const ytBin = ytDlpPath || findBinary("yt-dlp");
	let ytDlpAlreadyTried = false;

	// ── 0. YouTube → yt-dlp FIRST ──────────────────────────────────────────────
	// Cobalt aggressively returns bot_check for YouTube even with cookies.
	// yt-dlp has client rotation (mweb/android/tv/ios) + cookie isolation +
	// PO-token support, so it succeeds where Cobalt fails.
	const isYouTube = /(?:youtube\.com|youtu\.be)/i.test(url);
	if (isYouTube && ytBin) {
		ytDlpAlreadyTried = true;
		try {
			console.log(`[MediaDL] YouTube detected → trying yt-dlp first (bypasses Cobalt bot_check)...`);
			return await downloadWithYtDlp(url, outputDir, audioOnly, signal);
		} catch (ytErr) {
			console.warn(`[MediaDL] yt-dlp YouTube attempt failed (${ytErr.message}); falling back to Cobalt...`);
			lastError = ytErr;
		}
	}

	// ── 1. Twitter / X dedicated downloader ────────────────────────────────────
	const isTwitter = /(?:twitter|x)\.com/i.test(url);
	if (isTwitter) {
		try {
			console.log(`[MediaDL] Platform match: running dedicated Twitter/X extractor...`);
			const twFiles = await downloadTwitterMedia(url, outputDir, audioOnly, signal);
			if (twFiles && twFiles.length > 0) return twFiles;
		} catch (twErr) {
			console.warn(`[MediaDL] Dedicated Twitter/X extractor failed: ${twErr.message}`);
			if (twErr.code === "twitter_post_deleted" || twErr.code === "twitter_no_media" || twErr.code === "twitter_post_unavailable") {
				throw twErr;
			}
			lastError = twErr;
		}
	}

	// 2. Build prioritized list of Cobalt endpoints:
	// - Local Cobalt engine (docker or node on port 9000) — always first
	// - Public fallback (last resort, no cookies available there)
	const localUrl = `http://127.0.0.1:${process.env.LOCAL_COBALT_PORT || "9000"}/`;
	const extraUrls = [];

	try {
		const mgrUrl = await cobaltEngineManager.ensureEngineRunning();
		if (mgrUrl) extraUrls.push(mgrUrl);
	} catch (e) {
		console.warn("[MediaDL] Local Cobalt manager check:", e.message);
	}

	// COBALT_API_URL (if set) — only if it differs from the local engine
	const envApiUrl = (process.env.COBALT_API_URL || "").trim();
	if (envApiUrl) extraUrls.push(envApiUrl);

	// Public Cobalt has no YouTube cookie, so it only repeats the bot-check.
	const endpoints = cobaltEndpointsForUrl({
		isYouTube,
		localUrl,
		extraUrls,
		publicFallbacks: ["https://cobaltapi.cjs.nz/"],
	});

	const apiKey = process.env.COBALT_API_KEY;

	for (const endpoint of endpoints) {
		if (signal?.aborted) break;
		try {
			console.log(`[MediaDL] Requesting media from Cobalt endpoint (${endpoint}): ${url}`);
			const headers = { Accept: "application/json", "Content-Type": "application/json" };
			if (apiKey && !endpoint.includes("127.0.0.1")) {
				headers["Authorization"] = `Api-Key ${apiKey}`;
			}

			const payload = {
				url,
				downloadMode: audioOnly ? "audio" : "auto",
				videoQuality: "720",
				filenameStyle: "basic",
				audioFormat: audioOnly ? "mp3" : undefined,
			};

			const res = await axios.post(endpoint, payload, {
				headers,
				timeout: endpoint.includes("127.0.0.1") ? 45000 : 25000,
				signal,
			});

			if (res.data && res.data.status !== "error") {
				const files = await downloadFromCobaltData(res.data, url, outputDir, audioOnly, signal, onProgress);
				if (files && files.length > 0) {
					console.log(`[MediaDL] Cobalt endpoint (${endpoint}) succeeded: ${files.length} file(s)`);
					return files;
				}
			} else if (res.data?.status === "error") {
				const errCode = res.data.error?.code || "unknown_error";
				console.warn(`[MediaDL] Cobalt endpoint (${endpoint}) returned error: ${errCode}`, JSON.stringify(res.data).slice(0, 500));
				lastError = new CobaltDownloadError(errCode, `Cobalt error: ${errCode}`);
			}
		} catch (endpointErr) {
			console.warn(`[MediaDL] Cobalt endpoint (${endpoint}) failed: ${endpointErr.response?.data?.error?.code || endpointErr.message}`, endpointErr.response?.data ? JSON.stringify(endpointErr.response.data).slice(0, 500) : "");
			lastError = endpointErr;
		}
	}

	// 3. Fallback: Instagram dedicated downloader
	const isInstagram = url.includes("instagram.com");
	if (isInstagram) {
		try {
			console.log(`[MediaDL] Fallback: trying Instagram dedicated downloader...`);
			const igFiles = await downloadInstagramMedia(url, outputDir, audioOnly, signal);
			if (igFiles && igFiles.length > 0) return igFiles;
		} catch (igErr) {
			console.warn(`[MediaDL] Instagram dedicated downloader failed: ${igErr.message}`);
			if (igErr instanceof CobaltDownloadError && igErr.code === "no_audio_stream") {
				throw igErr;
			}
		}
	}

	// 4. Fallback: yt-dlp binary (dynamic check)
	if (ytBin && !ytDlpAlreadyTried) {
		try {
			console.log(`[MediaDL] Fallback: trying yt-dlp binary (${ytBin})...`);
			return await downloadWithYtDlp(url, outputDir, audioOnly, signal);
		} catch (ytdlpErr) {
			console.error(`[MediaDL] yt-dlp fallback failed: ${ytdlpErr.message}`);
			lastError = ytdlpErr;
		}
	}

	// If there is an actionable specific error, surface it directly
	if (lastError instanceof CobaltDownloadError && lastError.message) {
		throw lastError;
	}

	const errorCode = lastError?.code || "download_failed";
	const defaultMessage = "Unable to download this media. Please check the link and try again.";
	throw new CobaltDownloadError(
		errorCode,
		lastError?.message || defaultMessage
	);
};

// Pure user-facing error-message sanitizer lives in ./errorSanitizer.js
// (zero-import module, independently unit-testable). Re-exported here so
// existing consumers importing from cobaltHelper keep working unchanged.
import { sanitizeYtDlpError } from "./errorSanitizer.js";
export { sanitizeYtDlpError };

export { isSafeUrl };
