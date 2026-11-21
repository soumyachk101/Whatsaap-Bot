import db from "../sqlite.js";

const group = db.db().collection("Groups");

// Fast In-Memory Cache for Group Data (5 min TTL)
const groupCache = new Map();
const CACHE_TTL = 300_000;

const defaultGroupDoc = (groupJid, groupMetadata = {}) => ({
	_id: groupJid,
	isBotOn: true,
	isImgOn: false,
	isChatBotOn: false,
	is91Only: false,
	antilink: false,
	nsfw: false,
	adminOnly: false,
	grpName: groupMetadata?.subject || "Group",
	desc: groupMetadata?.desc ? groupMetadata.desc.toString() : "",
	cmdBlocked: [],
	welcome: "",
	goodbye: "",
	totalMsgCount: 0,
	memberWarnCount: [],
	members: [],
	chatHistory: [],
	dailyStats: [],
});

const statsDay = (date = new Date()) => {
	const timeZone = process.env.STATS_TIMEZONE || "Asia/Kolkata";
	const parts = new Intl.DateTimeFormat("en", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(date);
	const value = (type) => parts.find((part) => part.type === type)?.value;
	return `${value("year")}-${value("month")}-${value("day")}`;
};

const emptyDailyStats = (date) => ({
	date,
	totalMsgCount: 0,
	texttotal: 0,
	imagetotal: 0,
	videototal: 0,
	stickertotal: 0,
	pdftotal: 0,
});

const applyDailyIncrement = (data, mediaTypeField, date = new Date()) => {
	const day = statsDay(date);
	if (!Array.isArray(data.dailyStats)) data.dailyStats = [];
	let daily = data.dailyStats.find((entry) => entry && entry.date === day);
	if (!daily) {
		daily = emptyDailyStats(day);
		data.dailyStats.push(daily);
	}
	daily.totalMsgCount = (Number(daily.totalMsgCount) || 0) + 1;
	if (mediaTypeField) daily[mediaTypeField] = (Number(daily[mediaTypeField]) || 0) + 1;
	data.dailyStats = data.dailyStats
		.filter((entry) => entry && entry.date)
		.sort((a, b) => a.date.localeCompare(b.date))
		.slice(-180);
};

const ensureGroupDefaults = (data, groupJid) => {
	const fresh = defaultGroupDoc(groupJid);
	for (const [key, value] of Object.entries(fresh)) {
		if (data[key] === undefined) data[key] = value;
	}
};

const recordIncomingGroupMessage = async (groupJid, memberId, name, mediaTypeField) => {
	if (!groupJid || !memberId || !mediaTypeField) return;
	await group.mutateJson(groupJid, (data) => {
		ensureGroupDefaults(data, groupJid);
		if (!Array.isArray(data.members)) data.members = [];
		let row = data.members.find((member) => member && member.id === memberId);
		if (!row) {
			row = {
				id: memberId,
				name: name || "",
				count: 0,
				texttotal: 0,
				imagetotal: 0,
				videototal: 0,
				stickertotal: 0,
				pdftotal: 0,
			};
			data.members.push(row);
		}
		row.count = (Number(row.count) || 0) + 1;
		row[mediaTypeField] = (Number(row[mediaTypeField]) || 0) + 1;
		if (name) row.name = name;
		data.totalMsgCount = (Number(data.totalMsgCount) || 0) + 1;
		applyDailyIncrement(data, mediaTypeField);
	});
	groupCache.delete(groupJid);
};

const recordGroupDailyStats = async (groupJid, mediaTypeField, date = new Date()) => {
	if (!groupJid || !mediaTypeField) return;
	try {
		await group.mutateJson(groupJid, (data) => {
			ensureGroupDefaults(data, groupJid);
			applyDailyIncrement(data, mediaTypeField, date);
		});
		groupCache.delete(groupJid);
	} catch (err) {
		console.error("[daily group stats error]", err.message);
	}
};

const getGroupData = async (groupJid) => {
	if (!groupJid) return null;
	const cached = groupCache.get(groupJid);
	if (cached && (Date.now() - cached.timestamp < CACHE_TTL)) {
		return cached.data;
	}
	try {
		let res = await group.findOne({ _id: groupJid });
		if (!res) {
			const newDoc = defaultGroupDoc(groupJid);
			try {
				await group.insertOne(newDoc);
				res = newDoc;
			} catch (insertErr) {
				res = await group.findOne({ _id: groupJid }) || newDoc;
			}
		}
		if (res) {
			groupCache.set(groupJid, { data: res, timestamp: Date.now() });
		}
		return res;
	} catch (err) {
		console.error("[groupDataDb error]", err.message);
		return cached && cached.data && typeof cached.data === "object" ? cached.data : null;
	}
};

const createGroupData = async (groupJid, groupMetadata = {}) => {
	if (!groupJid) return;
	try {
		const res = await group.findOne({ _id: groupJid });
		if (res == null) {
			const newDoc = defaultGroupDoc(groupJid, groupMetadata);
			try {
				await group.insertOne(newDoc);
			} catch (insertErr) {
				// Concurrent insert occurred
			}
			groupCache.set(groupJid, { data: newDoc, timestamp: Date.now() });
			return newDoc;
		} else {
			const updateFields = {};
			if (groupMetadata?.subject) updateFields.grpName = groupMetadata.subject;
			if (groupMetadata?.desc) updateFields.desc = groupMetadata.desc.toString();
			if (Object.keys(updateFields).length > 0) {
				await group.updateOne({ _id: groupJid }, { $set: updateFields });
			}
			groupCache.delete(groupJid);
			return await getGroupData(groupJid);
		}
	} catch (err) {
		console.error("[groupDataDb error]", err.message);
	}
};

const setGroupWelcome = async (groupJid, welcomeText) => {
	if (!groupJid) return;
	try {
		await getGroupData(groupJid);
		await group.updateOne(
			{ _id: groupJid },
			{ $set: { welcome: welcomeText } },
			{ upsert: true }
		);
		const cached = groupCache.get(groupJid);
		if (cached?.data) {
			cached.data.welcome = welcomeText;
			cached.timestamp = Date.now();
		} else {
			groupCache.delete(groupJid);
		}
	} catch (err) {
		console.error("[setGroupWelcome error]", err.message);
		groupCache.delete(groupJid);
		throw err;
	}
};

const setGroupGoodbye = async (groupJid, goodbyeText) => {
	if (!groupJid) return;
	try {
		await getGroupData(groupJid);
		await group.updateOne(
			{ _id: groupJid },
			{ $set: { goodbye: goodbyeText } },
			{ upsert: true }
		);
		const cached = groupCache.get(groupJid);
		if (cached?.data) {
			cached.data.goodbye = goodbyeText;
			cached.timestamp = Date.now();
		} else {
			groupCache.delete(groupJid);
		}
	} catch (err) {
		console.error("[setGroupGoodbye error]", err.message);
		groupCache.delete(groupJid);
		throw err;
	}
};

const updateGroupData = async (groupJid, update, options = {}) => {
	if (!groupJid) return;
	try {
		await getGroupData(groupJid);
		const res = await group.updateOne({ _id: groupJid }, update, { upsert: true, ...options });
		groupCache.delete(groupJid);
		return res;
	} catch (err) {
		console.error("[updateGroupData error]", err.message);
		groupCache.delete(groupJid);
		throw err;
	}
};

const clearGroupCache = (groupJid) => {
	if (groupJid) groupCache.delete(groupJid);
	else groupCache.clear();
};

export {
	getGroupData,
	createGroupData,
	setGroupWelcome,
	setGroupGoodbye,
	updateGroupData,
	recordGroupDailyStats,
	recordIncomingGroupMessage,
	statsDay,
	group,
	clearGroupCache,
};
