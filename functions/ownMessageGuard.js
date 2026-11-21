// Remembers messages this process just sent so their echoes are not
// treated as a person typing. Phone-typed messages from the linked account
// are not recorded here and still go through the normal handler.

const sentIds = new Map();
const outgoingText = new Map();
const TTL_MS = 20_000;
const MAX_ENTRIES = 4000;

const prune = (map) => {
	if (map.size <= MAX_ENTRIES) return;
	const cutoff = Date.now() - TTL_MS;
	for (const [key, expires] of map) {
		if (expires < cutoff) map.delete(key);
		if (map.size <= MAX_ENTRIES * 0.8) break;
	}
};

const live = (map, key) => {
	const expires = map.get(key);
	if (!expires) return false;
	if (Date.now() > expires) {
		map.delete(key);
		return false;
	}
	return true;
};

export function rememberSentMessage(key) {
	if (!key?.id) return;
	const id = `${key.remoteJid || ""}:${key.id}`;
	sentIds.set(id, Date.now() + TTL_MS);
	prune(sentIds);
}

export function wasSentByBot(key) {
	if (!key?.id) return false;
	return live(sentIds, `${key.remoteJid || ""}:${key.id}`);
}

export function rememberOutgoingText(jid, text) {
	const body = String(text || "").trim();
	if (!jid || !body) return;
	outgoingText.set(`${jid}\0${body}`, Date.now() + TTL_MS);
	prune(outgoingText);
}

export function wasOutgoingText(jid, text) {
	const body = String(text || "").trim();
	if (!jid || !body) return false;
	return live(outgoingText, `${jid}\0${body}`);
}

export function resetOwnMessageGuard() {
	sentIds.clear();
	outgoingText.clear();
}
