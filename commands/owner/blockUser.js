import dotenv from "dotenv";
dotenv.config();
const myNumbers = process.env.MY_NUMBER ? process.env.MY_NUMBER.split(",").map(n => n.trim()).filter(Boolean) : [];
const myNumber = [
	...myNumbers.map(n => n + "@s.whatsapp.net"),
	...myNumbers.map(n => n + "@lid"),
];
import { member, clearMemberCache } from "../../sqlite-DB/membersDataDb.js";
import { extractPhoneNumber, resolveMemberIdentity } from "../../functions/lidUtils.js";
import { blockTargetIds } from "../../functions/blockTargets.js";
import { isBotGroupAdmin } from "../../functions/botAdmin.js";

const handler = async (sock, msg, from, args, msgInfoObj) => {
	const { command, botNumber, sendMessageWTyping } = msgInfoObj;

	if (!msg.message.extendedTextMessage)
		return sendMessageWTyping(from, { text: "❌ Tag / mentioned!" }, { quoted: msg });

	let taggedJid = msg.message.extendedTextMessage.contextInfo.participant
		|| msg.message.extendedTextMessage.contextInfo.mentionedJid?.[0];

	if (!taggedJid)
		return sendMessageWTyping(from, { text: "❌ Could not identify the user." }, { quoted: msg });

	const targetNumber = extractPhoneNumber(taggedJid);

	if (
		isBotGroupAdmin([taggedJid], botNumber) ||
		(targetNumber && (
			targetNumber == extractPhoneNumber(botNumber[0]) ||
			targetNumber == extractPhoneNumber(botNumber[1]) ||
			myNumber.map((m) => extractPhoneNumber(m)).includes(targetNumber)
		))
	)
		return sendMessageWTyping(from, { text: `_Command Can't be used on Bot / Mod / Owner_.💀` }, { quoted: msg });

	const identity = resolveMemberIdentity(taggedJid, msgInfoObj.groupMetadata, sock);
	const ids = blockTargetIds(identity, taggedJid);
	if (ids.length === 0) {
		return sendMessageWTyping(from, { text: "❌ Could not identify the user." }, { quoted: msg });
	}
	const blocked = command == "block";

	try {
		await Promise.all(ids.map(async (id) => {
			await member.updateOne({ _id: id }, { $set: { isBlock: blocked } }, { upsert: true });
			clearMemberCache(id);
		}));
		sendMessageWTyping(from, { text: blocked ? `❌ Blocked` : `✅ *Unblocked*` }, { quoted: msg });
	} catch (err) {
		sendMessageWTyping(from, { text: `❌ Error: ${err.message}` }, { quoted: msg });
	}
};

export default () => ({
	cmd: ["block", "unblock"],
	desc: "Block / Unblock a user",
	usage: "block | unblock | tag / mention the user | reply to a message to block / unblock",
	handler,
});
