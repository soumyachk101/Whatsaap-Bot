const handler = async (sock, msg, from, args, msgInfoObj) => {
	const codeReceived = args.join(" ");
	const { sendMessageWTyping, isOwner } = msgInfoObj;

	if (!isOwner) {
		return sendMessageWTyping(from, { text: "❌ *This command is restricted to the bot owner only.*" }, { quoted: msg });
	}

	if (!codeReceived.trim()) {
		return sendMessageWTyping(from, { text: "❌ *Provide code to execute.*" }, { quoted: msg });
	}

	try {
		const { runOwnerCode } = await import("../../../functions/ownerSandbox.js");
		const result = await runOwnerCode(codeReceived);
		const resultText = result === undefined
			? "undefined"
			: (typeof result === "string" ? result : JSON.stringify(result));
		sendMessageWTyping(from, { text: `Result: ${resultText}` }, { quoted: msg });
	} catch (err) {
		console.log(err);
		sendMessageWTyping(from, { text: `❌ Error: ${err.toString()}` }, { quoted: msg });
	}
};

export default () => ({
	cmd: ["exec", "execute"],
	desc: "Execute code",
	usage: "exec <code>",
	handler,
});
