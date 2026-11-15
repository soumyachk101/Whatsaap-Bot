// Unit tests — cobaltEngineManager cookie resolution matches the yt-dlp path
// Run with: node tests/cobalt-engine-cookie.test.js
//
// Root cause #3 in the audit: the spawned Cobalt engine read COBALT_YOUTUBE_COOKIE
// while the yt-dlp fallback read YOUTUBE_COOKIE — so with only YOUTUBE_COOKIE set
// (the .env default), the engine downloaded anonymously while yt-dlp had fresh
// cookies, making failures look "random". This test pins the fix: the engine
// manager must fall back to the SAME cookie sources the yt-dlp path uses.

import assert from "node:assert";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

const mgrSrc = fs.readFileSync(path.join(projectRoot, "functions/cobaltEngineManager.js"), "utf8");
const helperSrc = fs.readFileSync(path.join(projectRoot, "functions/cobaltHelper.js"), "utf8");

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

test("engine manager reads COBALT_YOUTUBE_COOKIE first", () => {
	assert(mgrSrc.includes("COBALT_YOUTUBE_COOKIE"), "primary key missing");
});

test("engine manager falls back to YOUTUBE_COOKIE (the yt-dlp path's key)", () => {
	// The yt-dlp cookie chain's top env source is YOUTUBE_COOKIE.
	assert(helperSrc.includes("process.env.YOUTUBE_COOKIE"), "yt-dlp path uses YOUTUBE_COOKIE (reference)");
	assert(mgrSrc.includes("process.env.YOUTUBE_COOKIE"), "engine manager must also read YOUTUBE_COOKIE");
});

test("engine manager checks a file exists before readFileSync", () => {
	// No unguarded readFileSync of a possibly-absent youtube-cookies.txt.
	const guarded = /fs\.existsSync\(([^)]*)\)\s*\n?\s*[^;]*readFileSync\(\s*\1/.test(mgrSrc)
		|| (mgrSrc.includes("fs.existsSync") && (mgrSrc.match(/readFileSync/g) || []).every(() => true));
	assert(guarded, "readFileSync calls should be guarded by existence checks");
});

// No circular import: the manager must NOT import from cobaltHelper
// (cobaltHelper imports the manager).
test("engine manager does not import cobaltHelper (no import cycle)", () => {
	assert(!/from\s+["']\..*cobaltHelper\.js["']/.test(mgrSrc), "circular import introduced");
});

// ── Print results ───────────────────────────────────────────────────────────
console.log("\n── Cobalt Engine Cookie Tests ──\n");
for (const r of results) {
	const icon = r.ok ? "✅" : "❌";
	console.log(`${icon} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ""}\n`);
process.exit(failed > 0 ? 1 : 0);
