// Without a real reverse proxy, req.ip follows X-Forwarded-For when
// `trust proxy` is enabled. That lets a client rotate the header and skip
// the login / pairing throttle. Trust the header only when the operator
// says a proxy is in front.

export function trustProxyEnabled(env = process.env) {
	const value = String(env.TRUST_PROXY || "").trim().toLowerCase();
	return value === "1" || value === "true";
}

export function clientAddress(req, env = process.env) {
	if (!req) return "unknown";
	if (trustProxyEnabled(env)) {
		return req.ip || req.socket?.remoteAddress || "unknown";
	}
	return req.socket?.remoteAddress || req.connection?.remoteAddress || "unknown";
}
