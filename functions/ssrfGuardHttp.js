// functions/ssrfGuardHttp.js
// Redirect follower used by ssrfGuard.followSafeRedirects().
// Kept in its own module so ssrfGuard.js stays importable without a network
// (tests stub this file's export or inject a resolver).

/**
 * Issue one HEAD request and return its immediate redirect target, WITHOUT
 * following it. The caller validates each target before requesting it.
 *
 * @param {string} startUrl
 * @param {object} [opts]
 * @returns {Promise<string|null>} next URL, or null when no redirect occurred
 */
export async function getNextRedirect(startUrl) {
	let res;
	try {
		res = await fetch(startUrl, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(5000) });
	} catch {
		return null; // cannot follow (non-redirect / error) — caller proceeds to download
	}
	const status = res.status;
	const location = res.headers.get("location");
	// Drain before reusing the socket.
	try {
		if (res.body) await res.body.cancel();
	} catch {}
	if (status < 300 || status >= 400 || !location) return null;
	try {
		return new URL(location, startUrl).toString();
	} catch {
		return null;
	}
}
