// Regression tests for the bot bug review (cobalt-engine excluded).
// Run with: node tests/bugfix-regressions.test.js

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

let passed = 0;
let failed = 0;
const results = [];
const runners = [];
function test(name, fn) {
	runners.push({ name, fn });
}

const { rememberOutgoingText, rememberSentMessage, wasOutgoingText, wasSentByBot, resetOwnMessageGuard } =
	await import(path.join(projectRoot, "functions/ownMessageGuard.js"));
const { runOwnerCode } = await import(path.join(projectRoot, "functions/ownerSandbox.js"));
const { isBotGroupAdmin } = await import(path.join(projectRoot, "functions/botAdmin.js"));
const { blockTargetIds } = await import(path.join(projectRoot, "functions/blockTargets.js"));
const { clientAddress, trustProxyEnabled } = await import(path.join(projectRoot, "functions/requestIp.js"));
const { shouldLetSupervisorRestart } = await import(path.join(projectRoot, "functions/processRestart.js"));
const { nonIndianJoiners, asGroupDocument } = await import(path.join(projectRoot, "functions/groupGuards.js"));

test("bot-sent text is recognized before the echo comes back", () => {
	resetOwnMessageGuard();
	rememberOutgoingText("123@g.us", "  #removebot\n");
	assert.strictEqual(wasOutgoingText("123@g.us", "#removebot"), true);
	assert.strictEqual(wasOutgoingText("123@g.us", "#bot on"), false);
	assert.strictEqual(wasOutgoingText("999@g.us", "#removebot"), false);
});

test("bot-sent message ids are recognized", () => {
	resetOwnMessageGuard();
	rememberSentMessage({ remoteJid: "123@g.us", id: "ABC" });
	assert.strictEqual(wasSentByBot({ remoteJid: "123@g.us", id: "ABC" }), true);
	assert.strictEqual(wasSentByBot({ remoteJid: "123@g.us", id: "OTHER" }), false);
	assert.strictEqual(wasSentByBot(null), false);
});

test("owner sandbox returns a value and does not expose the host process", () => {
	const child = spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
			import { runOwnerCode } from ${JSON.stringify(path.join(projectRoot, "functions/ownerSandbox.js"))};
			const attacks = [
				'console.log.constructor("return process")().pid',
				'this.constructor.constructor("return process")().pid',
			];
			for (const code of attacks) {
				try {
					const out = await runOwnerCode(code);
					console.log("ESCAPED", out);
					process.exit(2);
				} catch {}
			}
			const sum = await runOwnerCode("1+2");
			if (sum !== 3) process.exit(3);
			try {
				await runOwnerCode("while (true) {}");
				process.exit(4);
			} catch {}
			process.exit(0);
			`,
		],
		{ cwd: projectRoot, encoding: "utf8", timeout: 8000 }
	);
	assert.strictEqual(
		child.status,
		0,
		`sandbox child failed status=${child.status} signal=${child.signal}\n${child.stdout}\n${child.stderr}`
	);
});

test("bot admin check includes the LID, not only the first two ids", () => {
	const identities = ["911234567890@s.whatsapp.net", "911234567890@s.whatsapp.net", "555@lid"];
	assert.strictEqual(isBotGroupAdmin(["555@lid"], identities), true);
	assert.strictEqual(isBotGroupAdmin(["911234567890"], identities), true);
	assert.strictEqual(isBotGroupAdmin(["999@lid"], identities), false);
	assert.strictEqual(isBotGroupAdmin([], identities), false);
});

test("block targets use real JIDs and never a fake phone@lid", () => {
	const ids = blockTargetIds(
		{
			phoneNumber: "14155552671",
			pnJid: "14155552671@s.whatsapp.net",
			lidJid: "999@lid",
			allJids: ["14155552671@s.whatsapp.net", "999@lid"],
		},
		"999@lid"
	);
	assert.ok(ids.includes("999@lid"));
	assert.ok(ids.includes("14155552671@s.whatsapp.net"));
	assert.ok(!ids.some((id) => id === "14155552671@lid"));
});

test("client address ignores X-Forwarded-For unless TRUST_PROXY is on", () => {
	const req = { ip: "1.2.3.4", socket: { remoteAddress: "9.9.9.9" } };
	assert.strictEqual(trustProxyEnabled({}), false);
	assert.strictEqual(trustProxyEnabled({ TRUST_PROXY: "1" }), true);
	assert.strictEqual(trustProxyEnabled({ TRUST_PROXY: "true" }), true);
	assert.strictEqual(clientAddress(req, {}), "9.9.9.9");
	assert.strictEqual(clientAddress(req, { TRUST_PROXY: "1" }), "1.2.3.4");
});

test("PM2-managed restart must not spawn a second process", () => {
	assert.strictEqual(shouldLetSupervisorRestart({ pm_id: "0" }), true);
	assert.strictEqual(shouldLetSupervisorRestart({}), false);
	assert.strictEqual(shouldLetSupervisorRestart({ PM2_HOME: "/tmp/pm2" }), false);
});

test("is91Only removes a resolved non-Indian LID and keeps an Indian one", () => {
	const us = nonIndianJoiners(
		["111@lid"],
		{ participants: [{ id: "111@lid", pn: "14155552671@s.whatsapp.net" }] },
		null
	);
	assert.deepStrictEqual(us, ["111@lid"]);

	const india = nonIndianJoiners(
		["222@lid"],
		{ participants: [{ id: "222@lid", pn: "919876543210@s.whatsapp.net" }] },
		null
	);
	assert.deepStrictEqual(india, []);

	const unknown = nonIndianJoiners(["333@lid"], { participants: [] }, null);
	assert.deepStrictEqual(unknown, []);
});

test("a failed group lookup is not treated as a document", () => {
	assert.strictEqual(asGroupDocument(-1), null);
	assert.strictEqual(asGroupDocument(null), null);
	assert.strictEqual(asGroupDocument(undefined), null);
	assert.deepStrictEqual(asGroupDocument({ isBotOn: false }), { isBotOn: false });
});

test("source: own events are not emitted and shutdown closes the listening server", () => {
	const socketSrc = fs.readFileSync(path.join(projectRoot, "functions/getSocket.js"), "utf8");
	const indexSrc = fs.readFileSync(path.join(projectRoot, "index.js"), "utf8");
	const eventsSrc = fs.readFileSync(path.join(projectRoot, "functions/getMessagesEvent.js"), "utf8");
	assert.match(socketSrc, /emitOwnEvents:\s*false/);
	assert.match(socketSrc, /rememberOutgoingText|rememberSentMessage/);
	assert.match(indexSrc, /let httpServer/);
	assert.match(indexSrc, /httpServer\.close/);
	assert.match(eventsSrc, /wasSentByBot|wasOutgoingText/);
	assert.match(eventsSrc, /asGroupDocument/);
	assert.match(eventsSrc, /recordIncomingGroupMessage/);
	assert.doesNotMatch(indexSrc, /app\.set\(\s*"trust proxy"\s*,\s*1\s*\)/);
	const blockSrc = fs.readFileSync(path.join(projectRoot, "commands/owner/blockUser.js"), "utf8");
	assert.match(blockSrc, /blockTargetIds/);
	assert.match(blockSrc, /clearMemberCache/);
});

test("source: database bot command no longer collides with #bot on/off", () => {
	const src = fs.readFileSync(path.join(projectRoot, "commands/owner/dbControl.js"), "utf8");
	assert.match(src, /cmd:\s*\["group",\s*"member",\s*"botdb"\]/);
	assert.doesNotMatch(src, /case "bot":/);
});

test("source: #bot on/off clears the group cache", () => {
	const src = fs.readFileSync(path.join(projectRoot, "commands/group/admins/botControl.js"), "utf8");
	assert.match(src, /updateGroupData/);
	assert.doesNotMatch(src, /group\.updateOne/);
});

test("source: admin restart under PM2 exits instead of spawning", () => {
	const src = fs.readFileSync(path.join(projectRoot, "routes/admin.js"), "utf8");
	assert.match(src, /shouldLetSupervisorRestart/);
});

test("source: yt-dlp validates redirects and loopback trust is port-specific", () => {
	const src = fs.readFileSync(path.join(projectRoot, "functions/cobaltHelper.js"), "utf8");
	assert.match(src, /followSafeRedirects\(url\)/);
	assert.match(src, /127\.0\.0\.1:\$\{localPort\}/);
	assert.doesNotMatch(src, /trusted:\s*\[\s*"127\.0\.0\.1"\s*\]/);
});

// ── SQLite concurrency + corrupt group row (isolated database) ─────────────
delete process.env.MONGO_URI;
const tmpDb = path.join(os.tmpdir(), `wa-bot-bugfix-${process.pid}.db`);
for (const suffix of ["", "-shm", "-wal"]) {
	try { fs.unlinkSync(tmpDb + suffix); } catch {}
}
process.env.DATABASE_PATH = tmpDb;

test("parallel group updates keep every increment and a single member row", async () => {
	const { recordIncomingGroupMessage, getGroupData, clearGroupCache } = await import(
		path.join(projectRoot, "sqlite-DB/groupDataDb.js")
	);
	const jid = "conc@g.us";
	const memberId = "14155552671@s.whatsapp.net";
	await Promise.all(
		Array.from({ length: 40 }, () => recordIncomingGroupMessage(jid, memberId, "Ada", "texttotal"))
	);
	clearGroupCache(jid);
	const doc = await getGroupData(jid);
	assert.ok(doc && typeof doc === "object");
	assert.strictEqual(doc.totalMsgCount, 40);
	assert.strictEqual(doc.members.length, 1);
	assert.strictEqual(doc.members[0].count, 40);
	assert.strictEqual(doc.members[0].texttotal, 40);
	const today = doc.dailyStats[doc.dailyStats.length - 1];
	assert.strictEqual(today.totalMsgCount, 40);
	assert.strictEqual(today.texttotal, 40);
});

test("a counter replace does not drop a field update on the same group", async () => {
	const dbMod = await import(path.join(projectRoot, "sqlite.js"));
	const { recordIncomingGroupMessage, getGroupData, clearGroupCache } = await import(
		path.join(projectRoot, "sqlite-DB/groupDataDb.js")
	);
	const col = dbMod.default.db().collection("Groups");
	const id = "mix@g.us";
	await col.updateOne({ _id: id }, { $set: { isBotOn: true, totalMsgCount: 0 } }, { upsert: true });
	await Promise.all([
		recordIncomingGroupMessage(id, "14155552671@s.whatsapp.net", "Ada", "texttotal"),
		col.updateOne({ _id: id }, { $set: { isBotOn: false } }),
	]);
	clearGroupCache(id);
	const doc = await getGroupData(id);
	assert.strictEqual(doc.isBotOn, false);
	assert.strictEqual(doc.members.length, 1);
	assert.ok(doc.totalMsgCount >= 1);
});

test("parallel $inc does not drop updates", async () => {
	const dbMod = await import(path.join(projectRoot, "sqlite.js"));
	const col = dbMod.default.db().collection("Groups");
	const id = "inc@g.us";
	await col.updateOne({ _id: id }, { $set: { totalMsgCount: 0 } }, { upsert: true });
	await Promise.all(
		Array.from({ length: 30 }, () => col.updateOne({ _id: id }, { $inc: { totalMsgCount: 1 } }))
	);
	const row = await col.findOne({ _id: id });
	assert.strictEqual(row.totalMsgCount, 30);
});

test("corrupt group JSON becomes null, not -1", async () => {
	const { getGroupData } = await import(path.join(projectRoot, "sqlite-DB/groupDataDb.js"));
	const { default: Database } = await import("better-sqlite3");
	const raw = new Database(tmpDb);
	raw.prepare("INSERT OR REPLACE INTO Groups (id, data) VALUES (?, ?)").run("bad-json", "{");
	raw.close();
	const value = await getGroupData("bad-json");
	assert.strictEqual(value, null);
});

test("updateGroupData is visible on the next read", async () => {
	const { getGroupData, updateGroupData, clearGroupCache } = await import(
		path.join(projectRoot, "sqlite-DB/groupDataDb.js")
	);
	const jid = "toggle@g.us";
	await getGroupData(jid);
	await updateGroupData(jid, { $set: { isBotOn: false } });
	clearGroupCache(jid);
	const doc = await getGroupData(jid);
	assert.strictEqual(doc.isBotOn, false);
});

for (const { name, fn } of runners) {
	try {
		await fn();
		passed++;
		results.push({ name, ok: true });
	} catch (err) {
		failed++;
		results.push({ name, ok: false, error: err?.message || String(err) });
	}
}

try { fs.unlinkSync(tmpDb); } catch {}
try { fs.unlinkSync(tmpDb + "-shm"); } catch {}
try { fs.unlinkSync(tmpDb + "-wal"); } catch {}

console.log("\n── Bugfix regression tests ──\n");
for (const r of results) {
	const icon = r.ok ? "✅" : "❌";
	console.log(`${icon} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ""}\n`);
process.exit(failed > 0 ? 1 : 0);
