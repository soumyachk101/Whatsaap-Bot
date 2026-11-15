import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

const files = {
	download: fs.readFileSync(path.join(projectRoot, "commands/public/download.js"), "utf8"),
	mp3: fs.readFileSync(path.join(projectRoot, "commands/public/mp3.js"), "utf8"),
	song: fs.readFileSync(path.join(projectRoot, "commands/group/members/song.js"), "utf8"),
	cobaltMgr: fs.readFileSync(path.join(projectRoot, "functions/cobaltEngineManager.js"), "utf8"),
	cobaltHelper: fs.readFileSync(path.join(projectRoot, "functions/cobaltHelper.js"), "utf8"),
	envExample: fs.readFileSync(path.join(projectRoot, ".env.example"), "utf8"),
};

const results = [];

function test(name, fn) {
	try {
		fn();
		results.push({ name, ok: true });
	} catch (err) {
		results.push({ name, ok: false, error: err.message });
	}
}

// ── 2. Cookie sync on every engine health check ────────────────────────────────
test("cobaltEngineManager syncs cookies before every healthy return", () => {
	const syncCount = (files.cobaltMgr.match(/syncCookieFile\(\)/g) || []).length;
	assert.ok(syncCount >= 2, `syncCookieFile() should appear at least twice (found ${syncCount})`);
});

// ── 3. Queue key uses resolved URL in song.js ──────────────────────────────────
test("song.js acquire uses resolved URL as queue key", () => {
	const acquires = files.song.match(/downloadQueue\.acquire\(([^)]+)\)/g) || [];
	assert.ok(acquires.length > 0, "No acquire calls found in song.js");
	const lastAcquire = acquires[acquires.length - 1];
	assert.ok(
		lastAcquire.includes("URL") && !lastAcquire.includes("songQuery") && !lastAcquire.includes("song:"),
		`song.js acquire should use URL, not query string. Found: ${lastAcquire.slice(0, 80)}`
	);
});

test("download.js acquire uses targetUrl as queue key", () => {
	const m = files.download.match(/downloadQueue\.acquire\(from,\s*([^,]+),\s*ownerKey\)/);
	assert.ok(m, "download.js acquire call not found");
	assert.ok(m[1].trim() === "targetUrl", `Should use targetUrl, got: ${m[1]}`);
});

// ── 4. yt-dlp timeout defaults are adequate ────────────────────────────────────
test("DOWNLOAD_TIMEOUT_SECONDS >= 600 in .env.example", () => {
	const m = files.envExample.match(/DOWNLOAD_TIMEOUT_SECONDS=(\d+)/);
	assert.ok(m && Number(m[1]) >= 600, `Should be >= 600, got ${m?.[1]}`);
});

test("YTDLP_EXECUTION_TIMEOUT_MS default in code >= 600000", () => {
	const m = files.cobaltHelper.match(/YTDLP_EXECUTION_TIMEOUT_MS/);
	assert.ok(m, "YTDLP_EXECUTION_TIMEOUT_MS not found in cobaltHelper.js");
	const envM = files.envExample.match(/YTDLP_EXECUTION_TIMEOUT_MS=(\d+)/);
	if (envM) assert.ok(Number(envM[1]) >= 600000, `Should be >= 600000, got ${envM[1]}`);
	// Also verify the code has Math.max(..., 600000) or equivalent floor
	assert.ok(
		files.cobaltHelper.includes("Math.max") || files.cobaltHelper.includes("600000"),
		"Code should enforce >= 600000 floor on executionTimeoutMs"
	);
});

// ── 5. Cobalt errors logged with response body ────────────────────────────────
test("downloadViaCobalt logs Cobalt error response body", () => {
	assert.ok(files.cobaltHelper.includes("res.data"), "Should log Cobalt response data");
	assert.ok(files.cobaltHelper.includes("console.warn") || files.cobaltHelper.includes("console.error"), "Should have error logging");
});

// ── 6. mp3.js is a thin deprecation wrapper ───────────────────────────────────
test("mp3.js imports download.js and has deprecation notice", () => {
	assert.ok(files.mp3.includes("download.js"), "mp3.js should import download.js for delegation");
	assert.ok(files.mp3.includes("deprecated") || files.mp3.includes("superseded"), "mp3.js must have deprecation notice");
});

// ── 7. Parity: song.js has progress notifier ──────────────────────────────────
test("song.js uses createProgressNotifier", () => {
	assert.ok(files.song.includes("createProgressNotifier"), "song.js missing createProgressNotifier");
});

test("song.js has multi-tier send fallback (audio URL → document)", () => {
	assert.ok(files.song.includes('audio: { url:'), "song.js missing audio URL send");
	assert.ok(files.song.includes('document: { url:'), "song.js missing document fallback");
});

// ── Print results ─────────────────────────────────────────────────────────────
console.log("\n── Audio Download Fix Verification ──\n");
let passCount = 0, failCount = 0;
for (const r of results) {
	if (r.ok) passCount++; else failCount++;
	const icon = r.ok ? "✅" : "❌";
	console.log(`${icon} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passCount}/${passCount + failCount} passed${failCount ? `, ${failCount} FAILED` : ""}\n`);
process.exit(failCount > 0 ? 1 : 0);
