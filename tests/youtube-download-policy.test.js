// YouTube download plan: client order, Cobalt endpoints, audio codec, session.
// Run with: node tests/youtube-download-policy.test.js

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

const { youtubeClientConfigs, cobaltEndpointsForUrl } = await import(
	path.join(projectRoot, "functions/youtubeDownloadPlan.js")
);
const { shouldUseYouTubeSession, innertubeClientLadder, pickAudioCodec } = await import(
	path.join(projectRoot, "cobalt-engine/api/src/processing/services/youtube-policy.js")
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

test("cookies go to tv and mweb before ios", () => {
	const ladder = youtubeClientConfigs("/tmp/youtube-cookies.txt");
	assert.deepStrictEqual(
		ladder.map((step) => `${step.client}:${step.cookies ? "cookie" : "none"}`),
		["tv:cookie", "mweb:cookie", "ios:cookie", "tv:none", "mweb:none"]
	);
});

test("without cookies, tv and mweb still lead", () => {
	const ladder = youtubeClientConfigs(null);
	assert.deepStrictEqual(
		ladder.map((step) => step.client),
		["tv", "mweb", "ios", "android"]
	);
	assert.ok(ladder.every((step) => step.cookies === null));
});

test("YouTube does not call the public Cobalt fallback", () => {
	const endpoints = cobaltEndpointsForUrl({
		isYouTube: true,
		localUrl: "http://127.0.0.1:9000/",
		extraUrls: ["http://127.0.0.1:9000"],
		publicFallbacks: ["https://cobaltapi.cjs.nz/"],
	});
	assert.deepStrictEqual(endpoints, ["http://127.0.0.1:9000/"]);
});

test("other sites still get the public Cobalt fallback", () => {
	const endpoints = cobaltEndpointsForUrl({
		isYouTube: false,
		localUrl: "http://127.0.0.1:9000/",
		extraUrls: [],
		publicFallbacks: ["https://cobaltapi.cjs.nz/"],
	});
	assert.deepStrictEqual(endpoints, ["http://127.0.0.1:9000/", "https://cobaltapi.cjs.nz/"]);
});

test("a session server is used for 720p and audio, not only above 1080p", () => {
	assert.strictEqual(
		shouldUseYouTubeSession({ ytSessionServer: "http://127.0.0.1:4416", useHLS: false, subtitleLang: "" }),
		true
	);
	assert.strictEqual(
		shouldUseYouTubeSession({ ytSessionServer: "", useHLS: false, subtitleLang: "" }),
		false
	);
	assert.strictEqual(
		shouldUseYouTubeSession({ ytSessionServer: "http://127.0.0.1:4416", useHLS: true, subtitleLang: "" }),
		false
	);
});

test("innertube ladder tries TV and MWEB before IOS", () => {
	assert.deepStrictEqual(innertubeClientLadder("TV"), ["TV", "MWEB", "IOS", "WEB_EMBEDDED"]);
	assert.deepStrictEqual(innertubeClientLadder("WEB_EMBEDDED"), ["WEB_EMBEDDED", "TV", "MWEB", "IOS"]);
});

test("audio falls through to vp9 or av1 when h264 has no audio", () => {
	const formats = {
		h264: { bestAudio: undefined },
		vp9: { bestAudio: { itag: 251 } },
		av1: { bestAudio: undefined },
	};
	assert.strictEqual(pickAudioCodec(formats, "h264"), "vp9");
	assert.strictEqual(pickAudioCodec({ h264: {}, vp9: {}, av1: {} }, "h264"), null);
});

test("yt-dlp plugin asks the provider at /get_pot", () => {
	const src = fs.readFileSync(
		path.join(projectRoot, "po-token-plugin/bgutil-pot-tpg/yt_dlp_plugins/extractor/bgutil_pot.py"),
		"utf8"
	);
	assert.match(src, /\/get_pot/);
	assert.match(src, /poToken/);
});

for (const r of results) {
	console.log(`${r.ok ? "✅" : "❌"} ${r.name}${r.error ? `\n   ↳ ${r.error}` : ""}`);
}
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ""}\n`);
process.exit(failed > 0 ? 1 : 0);
