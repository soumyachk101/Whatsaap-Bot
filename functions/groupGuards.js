import { extractPhoneNumber, resolveMemberIdentity } from "./lidUtils.js";

export function asGroupDocument(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	return value;
}

const participantJid = (participant) =>
	typeof participant === "string"
		? participant
		: (participant?.id || participant?.jid || participant?.phoneNumber || "");

// Participants whose phone resolves and is outside +91. An unresolved LID
// is left alone: there is no phone to classify.
export function nonIndianJoiners(participants, groupMetadata, sock) {
	if (!Array.isArray(participants)) return [];
	const out = [];
	for (const participant of participants) {
		const jid = participantJid(participant);
		if (!jid) continue;
		const identity = resolveMemberIdentity(jid, groupMetadata, sock);
		const phone = identity.phoneNumber || extractPhoneNumber(jid, groupMetadata, sock);
		if (phone && !String(phone).startsWith("91")) out.push(jid);
	}
	return out;
}
