// functions/ssrfGuard.js
// Pure SSRF guard for the media-download pipeline.
//
// Closes the gaps flagged in the audit:
//  - IPv6 loopback (fc00::/7, fe80::/10) and IPv4-mapped IPv6 were unchecked.
//  - Decimal/octal/hex IP-literal hostnames ("2130706433" = 127.0.0.1) were not
//    normalised, so `isSafeUrl` let them through.
//  - A DNS lookup FAILURE was treated as "safe" — now it is treated as UNSAFE
//    (we cannot prove the target is public).
//  - Second-order SSRF: a public host 302-redirecting to 127.0.0.1 /
//    169.254.169.125 bypassed the first-order check. followSafeRedirects()
//    re-validates every hop before the downloader connects to it.
//
// Zero imports at module top (http/https/dns are loaded lazily so the module is
// importable in tests without a running network or node_modules).

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

// Convert an IPv4 dotted-quad string to a 32-bit integer (or null if not IPv4).
function ip4ToInt(s) {
	const m = s.match(IPV4_RE);
	if (!m) return null;
	const parts = m.slice(1, 5).map(Number);
	if (parts.some((p) => p > 255)) return null;
	return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

// Parse a dotted-quad in any numeric encoding Node/URLs accept (decimal,
// octal via leading-0, hex via 0x) into a canonical "a.b.c.d" string, or null.
function parseDottedQuad(h) {
	const parts = h.split(".");
	if (parts.length !== 4) return null;
	const octets = [];
	for (const raw of parts) {
		if (raw === "") return null;
		let base = 10;
		let v = raw;
		if (/^0x/i.test(raw)) {
			base = 16;
			v = raw.slice(2);
		} else if (/^0\d/.test(raw)) {
			base = 8; // leading zero → octal
			v = raw.slice(1);
		}
		const n = parseInt(v, base);
		if (Number.isNaN(n) || n < 0 || n > 255) return null;
		octets.push(n);
	}
	return octets.join(".");
}

// Normalise a hostname that is actually an IP literal in any representation.
// Returns { kind: 'v4'|'v6'|'non-ip', value } where value is a canonical form.
function parseIpLiteral(host) {
	if (!host) return { kind: "non-ip" };
	let h = String(host).trim().toLowerCase();

	// Bracketed IPv6: [2001:db8::1]
	if (h.startsWith("[") && h.endsWith("]")) {
		h = h.slice(1, -1);
		return { kind: "v6", value: h };
	}
	// IPv6 (contains ":" )
	if (h.includes(":")) return { kind: "v6", value: h };

	// Decimal IPv4 literal: 2130706433
	if (/^\d+$/.test(h)) {
		const n = parseInt(h, 10);
		if (n <= 0xffffffff) return { kind: "v4", value: [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join(".") };
	}
	// Hex IPv4 literal: 0x7f000001
	if (/^0x[0-9a-f]{1,8}$/.test(h)) {
		const n = parseInt(h, 16) >>> 0;
		return { kind: "v4", value: [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join(".") };
	}
	// Dotted-quad in decimal / octal / hex: 127.0.0.1, 0177.0.0.1, 0x7f.0.0.1
	const dotted = parseDottedQuad(h);
	if (dotted) return { kind: "v4", value: dotted };
	return { kind: "non-ip", value: h };
}

// Is an IPv4 (canonical dotted-quad or 32-bit) blocked?
function isBlockedV4(dotted) {
	const n = ip4ToInt(dotted);
	if (n === null) return false;
	const first = n >>> 24;
	const second = (n >>> 16) & 0xff;
	// 0.0.0.0/8, 10/8, 127/8, 169.254/16, 172.16/12, 192.168/16, 100.64/10 (CGNAT)
	if (first === 0) return true;
	if (first === 10) return true;
	if (first === 127) return true;
	if (first === 169 && second === 254) return true;
	if (first === 172 && second >= 16 && second <= 31) return true;
	if (first === 192 && second === 168) return true;
	if (first === 100 && second >= 64 && second <= 127) return true;
	return false;
}

// Is an IPv6 (canonical) blocked?
function isBlockedV6(v6) {
	if (v6 === "::" || v6 === "::1") return true; // unspecified / loopback
	// fc00::/7 (unique-local) and fe80::/10 (link-local)
	if (/^f[cd][0-9a-f]{2}:/.test(v6)) return true;
	if (/^fe[89ab][0-9a-f]/.test(v6)) return true;
	// IPv4-mapped / compatible: ::ffff:127.0.0.1
	const mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
	if (mapped) return isBlockedV4(mapped[1]);
	return false;
}

/**
 * Does this IP string (any literal form) point at a blocked internal target?
 * @param {string} host
 * @returns {boolean}
 */
export function isBlockedIp(host) {
	const parsed = parseIpLiteral(host);
	if (parsed.kind === "v4") return isBlockedV4(parsed.value);
	if (parsed.kind === "v6") return isBlockedV6(parsed.value);
	return false;
}

/**
 * Is this URL safe to fetch (public, non-SSRF)?
 *
 * @param {string} url
 * @param {object} [opts]
 * @param {(hostname:string)=>Promise<string[]|{address:string}[]>} [opts.resolveHostname]
 *   injectable resolver; default lazily loads node:dns.
 * @returns {Promise<boolean>}
 */
export async function isSafeUrl(url, opts = {}) {
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (!["http:", "https:"].includes(parsed.protocol)) return false;

	const host = parsed.hostname;
	// IP literal → classify directly.
	const parsedIp = parseIpLiteral(host);
	if (parsedIp.kind === "v4" || parsedIp.kind === "v6") {
		return !isBlockedIp(host);
	}
	if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;

	// Hostname → resolve. DNS failure = UNSAFE.
	let resolve = opts.resolveHostname;
	if (!resolve) {
		const { lookup } = await import("node:dns");
		resolve = (name) =>
			new Promise((res) =>
				lookup(name, { all: true }, (err, addresses) =>
					err ? res([]) : res((addresses || []).map((a) => a.address))
				)
			);
	}
	let addrs;
	try {
		addrs = (await resolve(host)) || [];
	} catch {
		return false; // unresolvable → cannot prove public → block
	}
	if (!Array.isArray(addrs) || addrs.length === 0) return false; // no result → block
	return !addrs.some((a) => isBlockedIp(String(a)));
}

/**
 * Follow redirects from `url`, validating every hop is safe BEFORE connecting.
 * Prevents second-order SSRF (public → 127.0.0.1 / 169.254.169.125).
 *
 * @returns {Promise<{ url: string, hops: number }>} the safe final URL.
 * @throws {Error} with `code: "ssrf_blocked"` if any hop is unsafe.
 */
export async function followSafeRedirects(startUrl, opts = {}) {
	const maxRedirects = Number.isFinite(opts.maxRedirects) ? opts.maxRedirects : 5;
	let resolve = opts.resolveHostname;
	if (!resolve) {
		const { lookup } = await import("node:dns");
		resolve = (name) =>
			new Promise((res) =>
				lookup(name, { all: true }, (err, addresses) =>
					err ? res([]) : res((addresses || []).map((a) => a.address))
				)
			);
	}
	let current = startUrl;
	for (let hop = 0; ; hop++) {
		if (!(await isSafeUrl(current, { resolveHostname: resolve }))) {
			const e = new Error("Redirect target is not safe (SSRF blocked)");
			e.code = "ssrf_blocked";
			e.blockedUrl = current;
			throw e;
		}
		const { getNextRedirect } = await import("./ssrfGuardHttp.js");
		const next = await getNextRedirect(current);
		if (!next) return { url: current, hops: hop };
		if (hop >= maxRedirects) {
			const e = new Error("Redirect limit exceeded (SSRF blocked)");
			e.code = "ssrf_blocked";
			e.blockedUrl = next;
			throw e;
		}
		current = next;
	}
}
