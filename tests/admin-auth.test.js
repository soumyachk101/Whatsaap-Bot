// Unit tests — adminAuth (fail-closed password check, no static fallback)
// Run with: node tests/admin-auth.test.js

import assert from "node:assert";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

const { adminPasswordConfigured, isAdminPassword } = await import(
	path.join(projectRoot, "functions/adminAuth.js")
);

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

// ── configured() ────────────────────────────────────────────────────────────
test("adminPasswordConfigured: real password is configured", () => {
	assert.strictEqual(adminPasswordConfigured("soumya-secret"), true);
});

test("adminPasswordConfigured: empty/short/whitespace are NOT configured", () => {
	assert.strictEqual(adminPasswordConfigured(""), false);
	// The legacy static "admin123" is ≥4 chars, so it counts as configured;
	// the point of the fix is that the CODE no longer supplies it by default.
	assert.strictEqual(adminPasswordConfigured("   "), false);
	assert.strictEqual(adminPasswordConfigured("abc"), false);
	assert.strictEqual(adminPasswordConfigured(undefined), false);
	assert.strictEqual(adminPasswordConfigured(null), false);
});

// ── isAdminPassword() ───────────────────────────────────────────────────────
test("correct password matches", () => {
	assert.strictEqual(isAdminPassword("correct-horse", "correct-horse"), true);
});

test("wrong password does not match", () => {
	assert.strictEqual(isAdminPassword("wrong", "correct-horse"), false);
});

test("NO configured password → always false (fail-closed, no admin123)", () => {
	// The old code: `process.env.ADMIN_PASSWORD || "admin123"` — anyone could
	// log in with admin123 when the env var was missing.
	assert.strictEqual(isAdminPassword("admin123", ""), false);
	assert.strictEqual(isAdminPassword("admin123", undefined), false);
	assert.strictEqual(isAdminPassword("anything", null), false);
});

test("non-string supplied input is rejected", () => {
	assert.strictEqual(isAdminPassword(undefined, "configured-pw"), false);
	assert.strictEqual(isAdminPassword(null, "configured-pw"), false);
	assert.strictEqual(isAdminPassword(12345, "configured-pw"), false);
});

// ── Wiring: routes/admin.js must use the helper and have no static fallback ─
import fs from "node:fs";
const adminRouterSrc = fs.readFileSync(path.join(projectRoot, "routes/admin.js"), "utf8");

test("routes/admin.js imports adminAuth helpers", () => {
	assert(adminRouterSrc.includes('from "../functions/adminAuth.js"') || adminRouterSrc.includes('from "./adminAuth.js"'), "adminAuth not imported");
	assert(adminRouterSrc.includes("isAdminPassword"), "isAdminPassword not used");
});

test("routes/admin.js has no static 'admin123' fallback", () => {
	assert(!/ADMIN_PASSWORD\s*\|\|\s*["']admin123["']/.test(adminRouterSrc), "static admin123 fallback still present");
});

// ── index.js: session secret must not be a hardcoded static default ───────
const indexSrc = fs.readFileSync(path.join(projectRoot, "index.js"), "utf8");
test("index.js has no hardcoded static session secret fallback", () => {
	assert(
		!indexSrc.includes("downloadbuddy-fallback-fixed-secret-key"),
		"static session secret still present"
	);
});

// ── CORS: origin must be restricted, not wide-open `origin: true` ────────
// Strip comment lines so we only inspect real code, not docstrings.
const indexCode = indexSrc
	.split("\n")
	.filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*"))
	.join("\n");
test("index.js no longer uses wide-open CORS (origin: true)", () => {
	assert(!/origin:\s*true/.test(indexCode), "CORS origin:true still present in code");
});

// ── Print results ───────────────────────────────────────────────────────────
console.log("\n── Admin Auth Tests ──\n");
for (const r of results) {
	const icon = r.ok ? "✅" : "❌";
	console.log(`${icon} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ""}\n`);
process.exit(failed > 0 ? 1 : 0);
