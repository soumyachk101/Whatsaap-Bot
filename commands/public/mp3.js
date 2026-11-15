// ── DEPRECATED ────────────────────────────────────────────────────────────────
// This file is superseded by commands/public/download.js, which now owns
// the "mp3" and "audio" aliases plus multi-platform support (YouTube, Instagram,
// Twitter/X, TikTok, Facebook, Pinterest).
//
// The command loader will still import this file, but because the aliases
// "mp3" and "audio" are registered by download.js at the same scope (public),
// they will be resolved there. This file exists only so that any external
// references to it do not break — remove it once you are confident nothing
// else imports it directly.
// ─────────────────────────────────────────────────────────────────────────────

import downloadHandler from "./download.js";

const handler = async (sock, msg, from, args, msgInfoObj) => {
	// Delegate entirely to the unified download handler with isAudioOnly=true.
	const newInfo = { ...msgInfoObj, command: msgInfoObj.command || "mp3" };
	return downloadHandler().handler(sock, msg, from, args, newInfo);
};

export default () => ({
	cmd: ["mp3", "audio"],
	desc: "Download high quality audio via link or search (delegated to download.js)",
	usage: "mp3 <link or search>",
	handler,
});
