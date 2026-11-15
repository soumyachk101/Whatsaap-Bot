// Unit tests — poTokenProvider (env-gated PO-token wiring, default OFF)
// Run with: node tests/po-token.test.js
//
// The PO-token provider is a Python PTP package yt-dlp discovers via
// --plugin-dirs. The JS side only adds the args when (a) explicitly enabled
// AND (b) the provider passed a health probe. Default must be OFF so it can
// never break the working cookie/client-ladder path.

import assert from "node:assert";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

const { poTokenArgs, poTokenEnabled, poTokenPluginDirs } = await import(
	path.join(projectRoot, "functions/poTokenProvider.js")
);

let passed = 0;
let failed = 0;
const results = [];
const runners = [];
function test(name, fn) {
	runners.push({ name, fn });
}

// ── default OFF ─────────────────────────────────────────────────────────────
test("no env → disabled (empty args, no provider hook)", () => {
	const r = poTokenArgs({});
	assert.strictEqual(r.enabled, false);
	assert.deepStrictEqual(r.args, [], "must add no yt-dlp args when off");
});

test("PO_TOKEN_PROVIDER_URL set but no explicit enable → still off (fail-safe)", () => {
	// Providing a URL alone must NOT activate the PTP — opt-in is explicit.
	const r = poTokenArgs({ url: "http://127.0.0.1:4416/", enabled: undefined });
	assert.strictEqual(r.enabled, false);
});

// ── enabled + healthy provider → PTP plugin-dir args, no static token leak ─
test("enabled + healthy provider → --plugin-dirs, never a raw token on argv", () => {
	const r = poTokenArgs({
		url: "http://127.0.0.1:4416/",
		enabled: true,
		healthy: true,
		pluginDir: "/opt/po-token-plugin",
	});
	assert.strictEqual(r.enabled, true);
	// The PTP is discovered via --plugin-dirs (dynamic fetch at extract time),
	// NOT via a static po_token extractor-arg (which would bake a token into
	// the command line / logs).
	assert(r.args.includes("--plugin-dirs"), "expected --plugin-dirs");
	assert(r.args.includes("/opt/po-token-plugin"), "expected the plugin dir");
	assert(!r.args.some((a) => /po_token=/.test(a)), "must not put a token on argv");
});

// ── enabled but provider UNhealthy → degrade to off (no partial wiring) ───
test("enabled but provider unhealthy → off (graceful degradation)", () => {
	const r = poTokenArgs({
		url: "http://127.0.0.1:4416/",
		enabled: true,
		healthy: false,
		pluginDir: "/opt/po-token-plugin",
	});
	assert.strictEqual(r.enabled, false);
	assert.deepStrictEqual(r.args, []);
});

// ── non-YouTube URLs never get PTP args (PO tokens are YouTube-only) ──────
test("non-YouTube URL → no args even when enabled", () => {
	const r = poTokenArgs({
		url: "https://www.instagram.com/p/xyz",
		enabled: true,
		healthy: true,
		pluginDir: "/opt/po-token-plugin",
		isYouTube: false,
	});
	assert.strictEqual(r.enabled, false);
	assert.deepStrictEqual(r.args, []);
});

// ── helpers ────────────────────────────────────────────────────────────────
test("poTokenEnabled() reads the explicit gate", () => {
	assert.strictEqual(poTokenEnabled({ enabled: "true", url: "http://x" }), true);
	assert.strictEqual(poTokenEnabled({ enabled: "false", url: "http://x" }), false);
	assert.strictEqual(poTokenEnabled({ enabled: undefined, url: "http://x" }), false);
});

test("poTokenPluginDirs() returns the configured dir only when present", () => {
	assert.deepStrictEqual(poTokenPluginDirs({ pluginDir: "/opt/p" }), ["/opt/p"]);
	assert.deepStrictEqual(poTokenPluginDirs({}), []);
});

// ── async resolver (env + health probe) ─────────────────────────────────────
const { resolvePoTokenOptions, clearPoTokenHealthCache } = await import(
	path.join(projectRoot, "functions/poTokenProvider.js")
);

test("resolver: off when the gate is not enabled", async () => {
	clearPoTokenHealthCache();
	const r = await resolvePoTokenOptions({
		env: { PO_TOKEN_PROVIDER_URL: "http://x/" }, // no ENABLED flag
		probe: async () => true,
	});
	assert.strictEqual(r.enabled, false);
	assert.deepStrictEqual(r.args, []);
});

test("resolver: on when enabled + healthy + plugin dir present", async () => {
	clearPoTokenHealthCache();
	const r = await resolvePoTokenOptions({
		env: {
			PO_TOKEN_PROVIDER_ENABLED: "true",
			PO_TOKEN_PROVIDER_URL: "http://127.0.0.1:4416/",
			PO_TOKEN_PLUGIN_DIR: "/opt/po-plugin",
		},
		probe: async () => true, // provider healthy
		pluginDirValid: async () => true, // valid wrapper-dir layout
	});
	assert.strictEqual(r.enabled, true);
	assert.deepStrictEqual(r.args, ["--plugin-dirs", "/opt/po-plugin"]);
});

test("resolver: healthy probe fails → off (no partial wiring)", async () => {
	clearPoTokenHealthCache();
	const r = await resolvePoTokenOptions({
		env: {
			PO_TOKEN_PROVIDER_ENABLED: "true",
			PO_TOKEN_PROVIDER_URL: "http://127.0.0.1:4416/",
			PO_TOKEN_PLUGIN_DIR: "/opt/po-plugin",
		},
		probe: async () => false, // provider down
	});
	assert.strictEqual(r.enabled, false);
	assert.deepStrictEqual(r.args, []);
});

test("resolver: probe throwing is treated as unhealthy (safe)", async () => {
	clearPoTokenHealthCache();
	const r = await resolvePoTokenOptions({
		env: {
			PO_TOKEN_PROVIDER_ENABLED: "true",
			PO_TOKEN_PROVIDER_URL: "http://127.0.0.1:4416/",
			PO_TOKEN_PLUGIN_DIR: "/opt/po-plugin",
		},
		probe: async () => {
			throw new Error("boom");
		},
	});
	assert.strictEqual(r.enabled, false);
});

// ── plugin-dir validation (finding #5): a missing / wrongly-laid-out plugin
// dir must NOT be passed to yt-dlp, or `--plugin-dirs <bad>` makes every
// extraction throw ValueError. The resolver only wires the arg when the dir
// exists AND contains a `yt_dlp_plugins` namespace child (directly or one
// wrapper level down, per the verified layout). ────────────────────────────
test("resolver: enabled + healthy but plugin dir missing → off (no crash wiring)", async () => {
	clearPoTokenHealthCache();
	const r = await resolvePoTokenOptions({
		env: {
			PO_TOKEN_PROVIDER_ENABLED: "true",
			PO_TOKEN_PROVIDER_URL: "http://127.0.0.1:4416/",
			PO_TOKEN_PLUGIN_DIR: "/definitely/not/a/real/dir",
		},
		probe: async () => true,
		// Injected fs check: directory does not exist / wrong layout.
		pluginDirValid: async () => false,
	});
	assert.strictEqual(r.enabled, false);
	assert.deepStrictEqual(r.args, [], "must not pass a broken dir to yt-dlp");
	assert.strictEqual(r.reason, "plugin_dir_invalid");
});

test("resolver: enabled + healthy + valid plugin dir → on", async () => {
	clearPoTokenHealthCache();
	const r = await resolvePoTokenOptions({
		env: {
			PO_TOKEN_PROVIDER_ENABLED: "true",
			PO_TOKEN_PROVIDER_URL: "http://127.0.0.1:4416/",
			PO_TOKEN_PLUGIN_DIR: "/ok/po-token-plugin",
		},
		probe: async () => true,
		pluginDirValid: async () => true,
	});
	assert.strictEqual(r.enabled, true);
	assert.deepStrictEqual(r.args, ["--plugin-dirs", "/ok/po-token-plugin"]);
});

// ── Run all queued tests (sync + async) sequentially, then print ───────────
for (const { name, fn } of runners) {
	try {
		await fn();
		passed++;
		results.push({ name, ok: true });
	} catch (err) {
		failed++;
		results.push({ name, ok: false, error: err.message });
	}
}

// ── Print results ───────────────────────────────────────────────────────────
console.log("\n── PO Token Provider Tests ──\n");
for (const r of results) {
	const icon = r.ok ? "✅" : "❌";
	console.log(`${icon} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ""}\n`);
process.exit(failed > 0 ? 1 : 0);
