// Every real JID a later message might arrive as. A phone number with
// "@lid" glued on is not a WhatsApp LID and is never written.

export function blockTargetIds(identity, taggedJid) {
	const ids = new Set();
	const add = (value) => {
		if (typeof value !== "string") return;
		const jid = value.trim();
		if (!jid.includes("@")) return;
		ids.add(jid);
	};
	add(taggedJid);
	if (identity) {
		add(identity.pnJid);
		add(identity.lidJid);
		for (const jid of identity.allJids || []) add(jid);
	}
	return [...ids];
}
