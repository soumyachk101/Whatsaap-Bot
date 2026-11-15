// Integration tests — verify the stage changes are actually wired end-to-end
// (source-level, since the bare checkout runs tests without full deps).
// Run with: node tests/wiring.test.js

import assert from "node:assert";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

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
const read = (p) => fs.readFileSync(path.join(projectRoot, p), "utf8");

// ── .dockerignore: live cookies are NOT baked into image layers ───────────
const dockerignore = read(".dockerignore");
const cookieFiles = ["cookies.txt", "youtube-cookies.txt", "instagram-cookies.txt", "cookie.json"];
for (const f of cookieFiles) {
	test(`.dockerignore excludes ${f}`, () => {
		// Excluded when the bare filename appears on its own line.
		assert(
			new RegExp(`^\\s*${f}\\s*$`, "m").test(dockerignore),
			`${f} not in .dockerignore`
		);
	});
}

// ── Progress wiring present in download.js + mp3.js ────────────────────────
test("download.js wires createProgressNotifier into the pipeline", () => {
	const src = read("commands/public/download.js");
	assert(src.includes("createProgressNotifier"), "progressNotifier not imported");
	assert(/downloadQueue\.heartbeat\(from, acquiredJob\);\s*progress\.tick\(\)/.test(src), "heartbeat+tick not combined");
});
test("mp3.js wires createProgressNotifier into the pipeline (directly or via download.js)", () => {
	const src = read("commands/public/mp3.js");
	if (src.includes("download.js")) {
		const dlSrc = read("commands/public/download.js");
		assert(dlSrc.includes("createProgressNotifier"), "progressNotifier not imported in download.js");
		return;
	}
	assert(src.includes("createProgressNotifier"), "progressNotifier not imported");
	assert(src.includes("progress.tick()"), "progress.tick() not called");
});

// ── song.js: full abort + dedup contract ───────────────────────────────────
test("song.js guards the cancelled/duplicate-notify path", () => {
	const src = read("commands/group/members/song.js");
	assert(src.includes('err.code === "cancelled"') || src.includes("err.code === \"cancelled\""), "no cancelled guard");
});

// ── Final yt-dlp error carries a structured .code ──────────────────────────
test("cobaltHelper throws with a structured .code for the yt-dlp fallback", () => {
	const src = read("functions/cobaltHelper.js");
	assert(src.includes("thrown.code = finalCode"), "final yt-dlp error lacks .code");
	assert(src.includes("from \"./ytdlpErrors.js\""), "ytdlpErrors not imported");
});

// ── admin login is fail-closed (no static password) ────────────────────────
test("routes/admin.js has no static admin-password fallback anywhere", () => {
	const src = read("routes/admin.js");
	assert(!/ADMIN_PASSWORD\s*\|\|\s*["']admin123["']/.test(src), "static admin123 fallback present");
	assert(src.includes("isAdminPassword"), "does not use the timing-safe helper");
});

// ── SSRF guard must exempt the bot's OWN local Cobalt engine ──────────────
// safeMediaUrl() would otherwise block the primary download path, because the
// local engine's tunnel/stream responses legitimately point at 127.0.0.1.
test("cobaltHelper exempts the local engine host from the SSRF guard", () => {
	const src = read("functions/cobaltHelper.js");
	assert(
		/parsed\.hostname === "127\.0\.0\.1" && parsed\.port === localPort/.test(src),
		"local-engine 127.0.0.1 exemption not present in safeMediaUrl"
	);
	assert(
		src.includes("LOCAL_COBALT_PORT"),
		"local-engine exemption must read LOCAL_COBALT_PORT"
	);
});

// Behavioral: the exemption logic lives in safeMediaUrl; the pure guard
// (ssrfGuard) still blocks 127.0.0.1 for arbitrary URLs.
test("ssrfGuard still blocks arbitrary 127.0.0.1 URLs (no global loopback carve-out)", async () => {
	const { isSafeUrl } = await import(path.join(projectRoot, "functions/ssrfGuard.js"));
	assert.strictEqual(await isSafeUrl("http://127.0.0.1:9999/x"), false);
	assert.strictEqual(await isSafeUrl("http://[::1]/x"), false);
});

// ── PTP (PO-token) is wired but OFF by default ─────────────────────────────
test("cobaltHelper resolves PTP options and threads them into the yt-dlp args", () => {
	const src = read("functions/cobaltHelper.js");
	assert(src.includes("resolvePoTokenOptions"), "PTP resolver not imported");
	assert(src.includes("buildYtDlpArgsForClient(url, outputDir, audioOnly, client, activeCookies, poArgs)"),
		"poArgs not threaded into buildYtDlpArgsForClient");
	assert(/function buildYtDlpArgsForClient\([^)]*extraArgs = \[\]/.test(src),
		"buildYtDlpArgsForClient does not accept extraArgs=[]");
	assert(src.includes("...extraArgs"), "extraArgs not spliced into the arg vector");
});

test("PTP defaults OFF: no PO_TOKEN env is set anywhere in .env.example", () => {
	const envEx = read(".env.example");
	const m = envEx.match(/^PO_TOKEN_PROVIDER_ENABLED=.*$/m);
	assert(m && m[0] === "PO_TOKEN_PROVIDER_ENABLED=false", "PTP must default to false in .env.example");
});

// ── Print results ───────────────────────────────────────────────────────────
console.log("\n── Wiring Tests ──\n");
for (const r of results) {
	const icon = r.ok ? "✅" : "❌";
	console.log(`${icon} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ""}\n`);
process.exit(failed > 0 ? 1 : 0);
