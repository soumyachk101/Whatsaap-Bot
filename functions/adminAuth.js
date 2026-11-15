// functions/adminAuth.js
// Pure admin-auth helpers: no static default password, timing-safe compare.
//
// - `adminPasswordConfigured()` → is a real admin password present?
// - `isAdminPassword(password, configured)` → timing-safe compare, returns
//   false when the bot has no configured password (fail-closed: no static
//   fallback like the old "admin123").
import { timingSafeEqual, randomBytes } from "node:crypto";

/**
 * True when the operator actually set a non-empty admin password.
 * @param {string} configured
 */
export const adminPasswordConfigured = (configured) =>
	typeof configured === "string" && configured.trim().length >= 4;

/**
 * Constant-time string compare for the admin password.
 *
 * @param {string} supplied - what the login attempt sent
 * @param {string} configured - ADMIN_PASSWORD from env
 * @returns {boolean} true only when a configured password exists AND matches
 */
export const isAdminPassword = (supplied, configured) => {
	if (!adminPasswordConfigured(configured)) return false; // fail-closed
	if (typeof supplied !== "string") return false;
	const a = Buffer.from(supplied);
	const b = Buffer.from(configured);
	if (a.length !== b.length) {
		// Length is observable, not secret — but burn ~equal work anyway.
		timingSafeEqual(randomBytes(a.length || 1), randomBytes(a.length || 1));
		return false;
	}
	return timingSafeEqual(a, b);
};
