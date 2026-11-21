// functions/safeStream.js
// Pinned-DNS, redirect-validated media fetch for the download pipeline.
//
// Closes the residual SSRF gaps the audit flagged:
//   #1 second-order SSRF — a public host 302-ing to 127.0.0.1 / 169.254.x:
//      redirects are NOT auto-followed by the transport; every hop is
//      validated (public IP set) and pinned BEFORE the next request, and an
//      unvalidated hop fails closed (ssrf_blocked) — never silently followed.
//   #2 DNS rebinding / TOCTOU — each host is resolved once, and the actual
//      connect is pinned to that validated IP set via a `lookup` override on
//      a dedicated agent. If the record later flips to a private IP, the
//      connect refuses (no validated address) instead of dialling it.
//   #4 silent-skip — validation errors throw a coded error; callers surface
//      it rather than proceeding.
//
// Design notes:
//   - `maxRedirects: 0` makes axios use the native transport (no built-in
//     redirect following in this build), so OUR loop owns every hop.
//   - The pinned `lookup` is applied through per-request agents
//     (`httpAgent`/`httpsAgent`), which this axios build honors on the
//     native-transport branch.
//   - All I/O is injectable (axios instance, DNS resolver) → unit-testable
//     without a live network.

import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import { isBlockedIp } from "./ssrfGuard.js";

const ssrfError = (msg, url) => {
	const e = new Error(`ssrf: ${msg}`);
	e.code = "ssrf_blocked";
	if (url) e.blockedUrl = url;
	return e;
};

/**
 * Build a pinned-DNS `lookup` function for a Node http/https Agent.
 *
 * @param {Map<string, Set<string>>} allow - host(lowercased) → validated IPs
 * @param {object} [opts]
 * @param {(host:string, options:object, cb:Function)=>void} [opts.dnsLookup]
 *   injectable resolver; defaults to node:dns.lookup
 * @returns {(host, options, cb) => void} an agent-compatible `lookup`
 */
export function makePinnedLookup(allow, opts = {}) {
	const resolver = opts.dnsLookup || ((host, o, cb) => dns.lookup(host, o, cb));
	return function pinnedLookup(host, options, cb) {
		if (typeof options === "function") {
			cb = options;
			options = {};
		}
		const allowed = allow.get(String(host).toLowerCase());
		const blocked = (msg) => {
			const e = ssrfError(msg, host);
			cb(e);
		};
		if (!allowed) return blocked(`connect to unvalidated host "${host}"`);
		resolver(host, { all: true }, (err, addrs) => {
			if (err) return cb(err);
			const safe = (addrs || []).filter((a) => allowed.has(a.address));
			if (safe.length === 0) {
				return blocked(`DNS rebinding blocked for "${host}" (no validated address)`);
			}
			if (options && options.all) return cb(null, safe);
			const pick = safe[0];
			cb(null, pick.address, pick.family === 6 ? 6 : 4);
		});
	};
}

/**
 * Ensure `host` is in the pinned allow-map, validating it first.
 *
 *  - IP literal: must be public (or explicitly `trusted`). Pinned to itself.
 *  - hostname: resolved once; must return ≥1 address and none may be blocked.
 *    The validated set is pinned.
 *
 * Fail-closed: any problem throws a coded `ssrf_blocked` error.
 *
 * @param {Map<string, Set<string>>} allow (mutated)
 * @param {string} host
 * @param {object} [opts]
 * @param {string[]} [opts.trusted] - hosts pinned WITHOUT the public check
 *   (the bot's own local engine: 127.0.0.1)
 * @param {Function} [opts.dnsLookup] - injectable resolver
 * @returns {Promise<true>}
 */
export async function ensureHostPinned(allow, host, opts = {}) {
	const trusted = opts.trusted || [];
	const key = String(host).toLowerCase().replace(/^\[|\]$/g, "");
	// "host" trusts every port. "host:port" trusts that port only, so a
	// loopback engine on 9000 does not make 127.0.0.1:22 reachable.
	const port = opts.port ? String(opts.port) : "";
	const trustedHit = trusted.some((entry) => {
		const t = String(entry).toLowerCase();
		if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(t)) {
			return port !== "" && t === `${key}:${port}`;
		}
		return t === key;
	});

	if (allow.has(key)) {
		const pinned = allow.get(key);
		const pinnedBlocked = pinned && [...pinned].some((ip) => isBlockedIp(ip));
		if (!pinnedBlocked || trustedHit) return true;
		throw ssrfError(`blocked IP literal ${key}${port ? `:${port}` : ""}`);
	}

	// IP literal
	const isIpLiteral = key.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(key);
	if (isIpLiteral) {
		if (trustedHit) {
			allow.set(key, new Set([key]));
			return true;
		}
		if (isBlockedIp(key)) throw ssrfError(`blocked IP literal ${key}`);
		allow.set(key, new Set([key]));
		return true;
	}

	// Trusted hostnames skip the public check (still pinned to their names).
	if (trustedHit) {
		allow.set(key, new Set([key]));
		return true;
	}

	const resolver = opts.dnsLookup || ((name, cb) =>
		new Promise((res) =>
			dns.lookup(name, { all: true }, (err, addrs) =>
				err ? res([]) : res((addrs || []).map((a) => a.address))
			)
		).then((a) => cb(null, a), (e) => cb(e))
	);
	let raw;
	try {
		raw = (await new Promise((resolve) =>
			resolver(key, (err, list) => resolve(err ? [] : list))
		)) || [];
	} catch {
		raw = [];
	}
	// Normalise: accept either bare strings or node:dns {address} objects.
	const addrs = (Array.isArray(raw) ? raw : [raw])
		.map((a) => (typeof a === "string" ? a : a?.address))
		.filter(Boolean)
		.map(String);
	if (addrs.length === 0) {
		throw ssrfError(`host "${host}" did not resolve to any address`, host);
	}
	if (addrs.some((a) => isBlockedIp(a))) {
		throw ssrfError(`host "${host}" resolved to a blocked address`, host);
	}
	allow.set(key, new Set(addrs));
	return true;
}

/**
 * GET with pinned DNS + validated redirects (manual hop loop).
 *
 * @param {string} url - starting URL (public, or a trusted first-party host)
 * @param {object} [cfg] - axios request config (responseType, signal, headers…)
 * @param {object} [opts]
 * @param {object} [opts.ax] - axios instance (injected for tests); else the
 *   project's axios is loaded lazily.
 * @param {string[]} [opts.trusted] - first-party hosts pinned without the
 *   public check (e.g. `["127.0.0.1"]` for the local Cobalt engine).
 * @param {number} [opts.maxRedirects=5] - hop cap
 * @param {Map<string, Set<string>>} [opts.allow] - prebuilt pinned map
 * @param {Function} [opts.dnsLookup] - injectable resolver
 * @returns {Promise<import("axios").AxiosResponse>} the terminal response
 *   (a stream when `responseType: "stream"`).
 */
export async function safeAxiosGet(url, cfg = {}, opts = {}) {
	const ax = opts.ax || (await import("axios")).default;
	const trusted = opts.trusted || [];
	const maxRedirects = Number.isFinite(opts.maxRedirects) ? opts.maxRedirects : 5;

	// Start with any caller-provided pinned map; validate the start host.
	const allow = opts.allow ? new Map(opts.allow) : new Map();
	const start = new URL(url);
	await ensureHostPinned(allow, start.hostname, {
		trusted,
		port: start.port,
		dnsLookup: opts.dnsLookup,
	});

	const lookup = makePinnedLookup(allow, opts);
	let current = url;

	for (let hop = 0; ; hop++) {
		const parsed = new URL(current);
		// Never connect to a protocol we don't drive agents for.
		if (!["http:", "https:"].includes(parsed.protocol)) {
			throw ssrfError(`redirect to non-http(s) protocol at "${current}"`, current);
		}
		// Validate + pin THIS hop before connecting (fail-closed).
		await ensureHostPinned(allow, parsed.hostname, {
			trusted,
			port: parsed.port,
			dnsLookup: opts.dnsLookup,
		});

		const isHttps = parsed.protocol === "https:";
		const AgentClass = isHttps ? https.Agent : http.Agent;
		const agent = new AgentClass({ lookup, keepAlive: false });

		const res = await ax.get(current, {
			...cfg,
			// Native transport: no built-in redirect following — this loop owns
			// every hop, so no hop can slip past validation.
			maxRedirects: 0,
			[isHttps ? "httpsAgent" : "httpAgent"]: agent,
		});

		const location = res.headers?.location;
		if (res.status >= 300 && res.status < 400 && location) {
			if (hop >= maxRedirects) {
				// Abort the stream (if any) before failing.
				try { res.data?.destroy?.(); } catch {}
				throw ssrfError(`more than ${maxRedirects} redirects`);
			}
			current = new URL(location, current).toString();
			continue; // next hop validates itself
		}
		return res;
	}
}
