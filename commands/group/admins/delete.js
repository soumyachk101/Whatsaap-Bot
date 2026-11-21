import { isBotGroupAdmin } from "../../../functions/botAdmin.js";

const handler = async (sock, msg, from, args, msgInfoObj) => {
	let { botNumber, sendMessageWTyping, groupAdmins } = msgInfoObj;

	try {
		if (!msg.message.extendedTextMessage) {
			return sendMessageWTyping(from, { text: `❌ Reply on a message to delete.` }, { quoted: msg });
		}

		const participant = msg.message.extendedTextMessage.contextInfo.participant;
		const isBotMessage = isBotGroupAdmin([participant], botNumber);
		if (!isBotMessage) {
			if (!isBotGroupAdmin(groupAdmins, botNumber))
				return sendMessageWTyping(
					from,
					{ text: `❌ Bot need to be admin in order to delete messages.` },
					{ quoted: msg }
				);
		}

		let options = {
			remoteJid: from,
			fromMe: false,
			id: msg.message.extendedTextMessage.contextInfo.stanzaId,
			participant: msg.message.extendedTextMessage.contextInfo.participant,
		};

		if (isBotMessage) {
			options.remoteJid = botNumber.find((id) => String(id).endsWith("@s.whatsapp.net")) || botNumber[0];
			options.fromMe = true;
		}

		sock.sendMessage(from, { delete: options });
	} catch (err) {
		console.log(err);
		sendMessageWTyping(from, { text: err.toString() }, { quoted: msg });
	}
};

export default () => ({
	cmd: ["delmsg"],
	desc: "Delete a message (admin)",
	usage: "delmsg | reply to message to delete",
	handler,
});
