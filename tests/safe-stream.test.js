// Unit tests — safeStream (pinned-DNS lookup + redirect-validated fetch).
// All network is injected; no live DNS/HTTP in these tests.
// Run with: node tests/safe-stream.test.js

import assert from "node:assert";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

const { makePinnedLookup, ensureHostPinned, safeAxiosGet } = await import(
	path.join(projectRoot, "functions/safeStream.js")
);

let passed = 0;
let failed = 0;
const results = [];
const runners = [];
function test(name, fn) {
	runners.push({ name, fn });
}

const toMap = (mapObj) => new Map(Object.entries(mapObj).map(([k, v]) => [k.toLowerCase(), new Set(v)]));
const fakeDns = (hostMap) => (host, cb) => {
	const addrs = hostMap[host] || [];
	cb(null, addrs.map((address) => ({ address, family: 4 })));
};

// ── makePinnedLookup ─────────────────────────────────────────────────────────
test("pinned lookup: unknown host is rejected (fail closed)", () => {
	const lookup = makePinnedLookup(toMap({ "cdn.example": ["93.184.215.14"] }), {
		dnsLookup: (h, o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]),
	});
	lookup("1.2.3.4", {}, (err) => {
		assert(err, "must error");
		assert.strictEqual(err.code, "ssrf_blocked");
	});
});

test("pinned lookup: validated host resolves only to its validated IP", () => {
	const lookup = makePinnedLookup(toMap({ "cdn.example": ["93.184.215.14"] }), {
		dnsLookup: (h, o, cb) =>
			cb(null, [
				{ address: "93.184.215.14", family: 4 },
				{ address: "127.0.0.1", family: 4 }, // rebind attempt
			]),
	});
	lookup("cdn.example", {}, (err, address) => {
		assert(!err, `should not error: ${err?.message}`);
		assert.strictEqual(address, "93.184.215.14");
	});
});

test("pinned lookup: rebinding to ONLY private IPs is blocked", () => {
	const lookup = makePinnedLookup(toMap({ "evil.example": ["93.184.215.14"] }), {
		dnsLookup: (h, o, cb) => cb(null, [{ address: "10.0.0.5", family: 4 }]),
	});
	lookup("evil.example", {}, (err) => {
		assert(err, "must error");
		assert.strictEqual(err.code, "ssrf_blocked");
	});
});

test("pinned lookup: all=true returns the validated-safe subset", () => {
	const lookup = makePinnedLookup(toMap({ "cdn.example": ["93.184.215.14", "93.184.215.15"] }), {
		dnsLookup: (h, o, cb) =>
			cb(null, [
				{ address: "93.184.215.14", family: 4 },
				{ address: "169.254.169.254", family: 4 }, // link-local, must drop
			]),
	});
	lookup("cdn.example", { all: true }, (err, addrs) => {
		assert(!err);
		assert.deepStrictEqual(addrs, [{ address: "93.184.215.14", family: 4 }]);
	});
});

// ── ensureHostPinned ─────────────────────────────────────────────────────────
test("ensureHostPinned: public hostname is pinned to its resolved IPs", async () => {
	const allow = new Map();
	await ensureHostPinned(allow, "cdn.example", { dnsLookup: fakeDns({ "cdn.example": ["93.184.215.14"] }) });
	assert.deepStrictEqual([...allow.get("cdn.example")], ["93.184.215.14"]);
});

test("ensureHostPinned: private-resolving hostname fails closed", async () => {
	const allow = new Map();
	await assert.rejects(
		() => ensureHostPinned(allow, "evil.example", { dnsLookup: fakeDns({ "evil.example": ["10.0.0.5"] }) }),
		(e) => e.code === "ssrf_blocked"
	);
});

test("ensureHostPinned: unresolvable hostname fails closed", async () => {
	const allow = new Map();
	await assert.rejects(
		() => ensureHostPinned(allow, "gone.example", { dnsLookup: fakeDns({}) }),
		(e) => e.code === "ssrf_blocked"
	);
});

test("ensureHostPinned: IP literals are rejected unless public or trusted", async () => {
	const allow = new Map();
	await assert.rejects(() => ensureHostPinned(allow, "127.0.0.1", {}), (e) => e.code === "ssrf_blocked");
	await assert.rejects(() => ensureHostPinned(allow, "169.254.169.254", {}), (e) => e.code === "ssrf_blocked");
	await ensureHostPinned(allow, "93.184.215.14", {}); // public IP → pinned
	assert(allow.has("93.184.215.14"));
	// trusted first-party host (the local Cobalt engine) is pinned without a check
	await ensureHostPinned(allow, "127.0.0.1", { trusted: ["127.0.0.1"] });
	assert(allow.has("127.0.0.1"));
});

// ── safeAxiosGet: manual redirect loop, pinned, fail-closed ─────────────────
// A fake axios that records per-hop config and can script redirect chains.
const scriptAxios = (responses, opts = {}) => {
	const calls = [];
	return {
		calls,
		get: async (url, cfg) => {
			calls.push({ url, agent: cfg.httpAgent || cfg.httpsAgent, maxRedirects: cfg.maxRedirects });
			const r = responses.shift();
			assert(r, `scripted axios: no response left for ${url}`);
			if (r.error) throw r.error;
			return { status: r.status ?? 200, headers: r.headers || {}, data: r.data ?? "ok" };
		},
	};
};

test("safeAxiosGet: pins DNS, disables transport redirects, uses a pinned agent", async () => {
	const ax = scriptAxios([{}]);
	const res = await safeAxiosGet("https://93.184.215.14/ok", {}, { ax });
	assert.strictEqual(res.data, "ok");
	assert.strictEqual(ax.calls[0].maxRedirects, 0, "transport must not auto-follow redirects");
	assert(ax.calls[0].agent, "a pinned-lookup agent must be set on the request");
});

test("safeAxiosGet: hostname pinned to public IPs, fetched, redirect chain validated", async () => {
	const ax = scriptAxios([
		{ status: 302, headers: { location: "https://final.example/b" } },
		{ status: 200, data: "landed" },
	]);
	const dns = fakeDns({ "public.example": ["93.184.215.14"], "final.example": ["93.184.215.15"] });
	const res = await safeAxiosGet("https://public.example/a", {}, { ax, dnsLookup: dns });
	assert.strictEqual(res.data, "landed");
	assert.strictEqual(ax.calls.length, 2, "one call per hop");
	assert.strictEqual(ax.calls[1].url, "https://final.example/b");
});

test("safeAxiosGet: redirect to an unvalidated/private host throws ssrf_blocked", async () => {
	const ax = scriptAxios([
		{ status: 302, headers: { location: "http://127.0.0.1:9000/x" } },
	]);
	const dns = fakeDns({ "public.example": ["93.184.215.14"] });
	await assert.rejects(
		() => safeAxiosGet("https://public.example/a", {}, { ax, dnsLookup: dns }),
		(e) => e.code === "ssrf_blocked"
	);
	// The request to the private host must never have been issued.
	assert.strictEqual(ax.calls.length, 1, "only the validated first hop may connect");
});

test("safeAxiosGet: cloud-metadata redirect target is blocked", async () => {
	const ax = scriptAxios([{ status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }]);
	const dns = fakeDns({ "public.example": ["93.184.215.14"] });
	await assert.rejects(
		() => safeAxiosGet("https://public.example/a", {}, { ax, dnsLookup: dns }),
		(e) => e.code === "ssrf_blocked"
	);
});

test("safeAxiosGet: redirect loop exceeding maxRedirects is rejected", async () => {
	const self302 = { status: 302, headers: { location: "https://public.example/again" } };
	const ax = scriptAxios(Array.from({ length: 20 }, () => ({ ...self302 })));
	const dns = fakeDns({ "public.example": ["93.184.215.14"] });
	await assert.rejects(
		() => safeAxiosGet("https://public.example/a", {}, { ax, dnsLookup: dns, maxRedirects: 3 }),
		(e) => e.code === "ssrf_blocked"
	);
});

test("ensureHostPinned: trusted host:port does not allow another loopback port", async () => {
	const allow = new Map();
	await ensureHostPinned(allow, "127.0.0.1", { port: "9000", trusted: ["127.0.0.1:9000"] });
	await assert.rejects(
		() => ensureHostPinned(allow, "127.0.0.1", { port: "22", trusted: ["127.0.0.1:9000"] }),
		(e) => e.code === "ssrf_blocked"
	);
});

test("safeAxiosGet: trusted cobalt port does not follow a redirect to another loopback port", async () => {
	const ax = scriptAxios([
		{ status: 302, headers: { location: "http://127.0.0.1:22/" } },
	]);
	await assert.rejects(
		() => safeAxiosGet("http://127.0.0.1:9000/media", {}, { ax, trusted: ["127.0.0.1:9000"] }),
		(e) => e.code === "ssrf_blocked"
	);
	assert.strictEqual(ax.calls.length, 1, "the other loopback port must not be requested");
});

test("safeAxiosGet: trusted first-party host (local engine) is allowed", async () => {
	const ax = scriptAxios([{ status: 200, data: "engine-ok" }]);
	const res = await safeAxiosGet("http://127.0.0.1:9000/media", {}, {
		ax,
		trusted: ["127.0.0.1"],
		dnsLookup: fakeDns({}),
	});
	assert.strictEqual(res.data, "engine-ok");
});

// ── Run all queued tests (sync + async) sequentially, then print ──────────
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
console.log("\n── safeStream Tests ──\n");
for (const r of results) {
	const icon = r.ok ? "✅" : "❌";
	console.log(`${icon} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ""}\n`);
process.exit(failed > 0 ? 1 : 0);
