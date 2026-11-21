import db from "../sqlite.js";

const member = db.db().collection("Members");

const createMembersData = async (jid, name) => {
	if (!jid) return;
	try {
		await member.updateOne(
			{ _id: jid },
			{
				$set: { username: name },
				$setOnInsert: {
					isBlock: false,
					totalmsg: 0,
					texttotal: 0,
					imagetotal: 0,
					videototal: 0,
					stickertotal: 0,
					pdftotal: 0,
					dmLimit: 99999,
					warning: [],
					xp: 0,
				},
			},
			{ upsert: true }
		);
	} catch (err) {
		console.error("[membersDataDb error]", err.message);
	}
};

// Fast In-Memory Cache for Member Data (5 min TTL)
const memberCache = new Map();
const CACHE_TTL = 300_000;

const getMemberData = async (jid) => {
	const cached = memberCache.get(jid);
	if (cached && (Date.now() - cached.timestamp < CACHE_TTL)) {
		return cached.data;
	}
	try {
		let res = await member.findOne({ _id: jid });
		if (res) {
			memberCache.set(jid, { data: res, timestamp: Date.now() });
			return res;
		}
		return -1;
	} catch (err) {
		console.error("[membersDataDb error]", err.message);
		return cached ? cached.data : -1;
	}
};

const clearMemberCache = (jid) => {
	if (jid) memberCache.delete(jid);
	else memberCache.clear();
};

const MEMBER_XP = {
	texttotal: 5,
	imagetotal: 8,
	videototal: 10,
	stickertotal: 3,
	pdftotal: 5,
};

const recordIncomingMemberMessage = async (memberId, name, mediaTypeField) => {
	if (!memberId || !mediaTypeField) return;
	const xpGain = MEMBER_XP[mediaTypeField] ?? 3;
	await member.mutateJson(memberId, (data) => {
		if (data.isBlock === undefined) data.isBlock = false;
		if (data.totalmsg === undefined) data.totalmsg = 0;
		if (data.xp === undefined) data.xp = 0;
		for (const field of Object.keys(MEMBER_XP)) {
			if (data[field] === undefined) data[field] = 0;
		}
		data.username = name || data.username || "";
		data.totalmsg = (Number(data.totalmsg) || 0) + 1;
		data[mediaTypeField] = (Number(data[mediaTypeField]) || 0) + 1;
		data.xp = (Number(data.xp) || 0) + xpGain;
		data.lastXPGain = Date.now();
	});
	clearMemberCache(memberId);
};

export { createMembersData, getMemberData, member, clearMemberCache, recordIncomingMemberMessage };

