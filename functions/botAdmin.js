// True when the bot's known identities (PN, device JID, or LID) appear in
// the group's admin list. Digit match covers a phone stored without @domain.
// LID matching is exact so a LID's digits cannot collide with a phone number.

const digits = (value) => String(value || "").replace(/\D/g, "");

export function isBotGroupAdmin(groupAdmins, botIdentities) {
	const admins = Array.isArray(groupAdmins) ? groupAdmins.filter((v) => typeof v === "string" && v) : [];
	const ids = Array.isArray(botIdentities) ? botIdentities.filter((v) => typeof v === "string" && v) : [];
	if (admins.length === 0 || ids.length === 0) return false;
	if (ids.some((id) => admins.includes(id))) return true;

	const adminDigits = new Set(
		admins
			.filter((id) => !id.endsWith("@lid"))
			.map(digits)
			.filter((value) => value.length >= 8)
	);
	return ids.some((id) => {
		if (id.endsWith("@lid")) return false;
		const value = digits(id);
		return value.length >= 8 && adminDigits.has(value);
	});
}
