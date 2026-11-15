// functions/poTokenProvider.js
// Env-gated PO-token (PTP) wiring for yt-dlp. Pure, no I/O → unit-testable.
//
// Background (verified against yt-dlp 2026.10.26): PTPs register by a module
// IMPORT side-effect (top-level `register_provider()`), NOT by suffix-scanning
// the plugin namespace. They are discovered when the `yt_dlp_plugins`
// namespace is importable — via `--plugin-dirs <dir>` where <dir> is the
// parent of a *wrapper* folder that contains `yt_dlp_plugins/` (see
// po-token-plugin/README.md for the exact verified layout). We add
// `--plugin-dirs <PO_TOKEN_PLUGIN_DIR>` so yt-dlp loads the PTP at extract
// time and fetches live GVS tokens from the configured provider URL.
//
// `--extractor-args youtube:po_token=<token>` (a STATIC token baked onto the
// command line / logs) is deliberately NOT used — tokens stay inside the
// provider service only.
//
// SAFETY: this is OFF by default. Enabling requires ALL of:
//   - PO_TOKEN_PROVIDER_ENABLED=true
//   - PO_TOKEN_PROVIDER_URL=<provider>
//   - PO_TOKEN_PLUGIN_DIR=<verified plugin dir>
// and a passed provider health probe. A broken / down provider degrades to
// "no PTP" in yt-dlp, so we only wire the args when we have confirmed the
// provider is live — never half-configure it.

const truthy = (v) => v === true || v === "true" || v === "1" || v === "yes" || v === "on";

/**
 * Is the PTP explicitly enabled AND pointed at a provider URL?
 * @param {{enabled?: *, url?: string}} o
 */
export const poTokenEnabled = (o = {}) =>
	truthy(o.enabled) && typeof o.url === "string" && o.url.trim().length > 0;

/**
 * The --plugin-dirs value(s) to pass, or [] when none is configured.
 * @param {{pluginDir?: string}} o
 */
export const poTokenPluginDirs = (o = {}) =>
	typeof o.pluginDir === "string" && o.pluginDir.trim() ? [o.pluginDir.trim()] : [];

/**
 * Build the yt-dlp args for the PTP, or [] when it must stay off.
 *
 * @param {object} o
 * @param {*} o.enabled          — PO_TOKEN_PROVIDER_ENABLED
 * @param {string} o.url         — PO_TOKEN_PROVIDER_URL
 * @param {boolean} o.healthy    — result of the provider health probe
 * @param {string} o.pluginDir   — PO_TOKEN_PLUGIN_DIR
 * @param {string} [o.urlToFetch] the URL being extracted
 * @param {boolean} [o.isYouTube] whether this URL is YouTube (PTP is YT-only)
 * @returns {{ enabled: boolean, args: string[] }}
 */
export const poTokenArgs = (o = {}) => {
	const isYouTube = o.isYouTube !== false; // assume YouTube unless told otherwise
	if (!isYouTube) return { enabled: false, args: [] };
	if (!poTokenEnabled(o)) return { enabled: false, args: [] };
	if (!o.healthy) return { enabled: false, args: [] }; // provider down → degrade

	const dirs = poTokenPluginDirs(o);
	if (dirs.length === 0) return { enabled: false, args: [] }; // no dir → can't load the PTP

	return {
		enabled: true,
		args: ["--plugin-dirs", ...dirs],
	};
};

/**
 * Validate that a PTP plugin dir is actually usable by `--plugin-dirs`.
 *
 * Verified layout (see po-token-plugin/README.md): `--plugin-dirs <dir>` scans
 * the immediate CHILDREN of <dir> for a `yt_dlp_plugins` namespace folder.
 * So <dir> is valid when either:
 *   - <dir>/yt_dlp_plugins exists (direct), OR
 *   - <dir>/<wrapper>/yt_dlp_plugins exists (one wrapper level, the shipped
 *     `po-token-plugin/bgutil-pot-tpg/yt_dlp_plugins` shape).
 *
 * Passing a dir that doesn't match makes `--plugin-dirs` a no-op at best and a
 * crash at worst — so we only wire the arg when this check passes.
 *
 * @param {string} dir
 * @returns {Promise<boolean>}
 */
export const pluginDirLayoutOk = async (dir) => {
	if (typeof dir !== "string" || !dir.trim()) return false;
	const fsMod = (await import("node:fs")).default;
	const { default: path } = await import("node:path");
	const hasNs = (p) => {
		try {
			return fsMod.statSync(p).isDirectory();
		} catch {
			return false;
		}
	};
	// Direct: <dir>/yt_dlp_plugins
	if (hasNs(path.join(dir, "yt_dlp_plugins"))) return true;
	// One wrapper level: <dir>/*/yt_dlp_plugins
	try {
		const children = fsMod.readdirSync(dir, { withFileTypes: true });
		return children.some((c) => c.isDirectory() && hasNs(path.join(dir, c.name, "yt_dlp_plugins")));
	} catch {
		return false;
	}
};

/**
 * Resolve the PTP wiring from the process env, probing provider health AND
 * validating the plugin dir layout. Memoised per-process so the health ping
 * and layout check happen once, not per download.
 *
 * Reads:
 *   PO_TOKEN_PROVIDER_ENABLED  (gate; must be truthy)
 *   PO_TOKEN_PROVIDER_URL     (provider base URL, e.g. http://127.0.0.1:4416/)
 *   PO_TOKEN_PLUGIN_DIR       (installed PTP package dir; --plugin-dirs target)
 *   PO_TOKEN_HEALTH_TIMEOUT_MS (optional; default 3000)
 *
 * @param {object} [overrides] - inject env / probe / pluginDirValid for tests.
 * @returns {Promise<{ enabled:boolean, args:string[], healthy:boolean, reason?:string }>}
 */
let healthCache = null; // { at, ok } — process-wide
const HEALTH_TTL_MS = 30_000; // re-probe at most every 30s

export const resolvePoTokenOptions = async (overrides = {}) => {
	const env = overrides.env || process.env;
	const probe = overrides.probe || defaultProbe;
	const dirValid = overrides.pluginDirValid || pluginDirLayoutOk;

	const enabled = poTokenEnabled({ enabled: env.PO_TOKEN_PROVIDER_ENABLED, url: env.PO_TOKEN_PROVIDER_URL });
	const pluginDir = env.PO_TOKEN_PLUGIN_DIR;

	if (!enabled) {
		return { enabled: false, args: [], healthy: false, reason: "not_enabled" };
	}

	// Reuse a recent health result to avoid a ping on every download.
	let healthy;
	const now = Date.now();
	if (healthCache && now - healthCache.at < HEALTH_TTL_MS) {
		healthy = healthCache.ok;
	} else {
		const timeoutMs = Number(env.PO_TOKEN_HEALTH_TIMEOUT_MS) || 3000;
		try {
			healthy = await probe(env.PO_TOKEN_PROVIDER_URL, timeoutMs);
		} catch {
			healthy = false;
		}
		healthCache = { at: now, ok: healthy };
	}

	// The plugin dir must exist with the correct namespace layout, else a
	// broken `--plugin-dirs` would crash every YouTube extraction.
	let dirOk = false;
	try {
		dirOk = (await dirValid(pluginDir)) === true;
	} catch {
		dirOk = false;
	}
	if (!dirOk) {
		return { enabled: false, args: [], healthy, reason: "plugin_dir_invalid", pluginDir };
	}

	const out = poTokenArgs({ enabled: true, url: env.PO_TOKEN_PROVIDER_URL, healthy, pluginDir });
	return { ...out, healthy, reason: out.enabled ? undefined : "provider_unhealthy" };
};

// Default health probe: a HEAD/GET that succeeds on any sub-500 status.
// (A 401/403 still means the provider process is up and answering.)
const defaultProbe = (baseUrl, timeoutMs) =>
	new Promise((resolve) => {
		let settled = false;
		const done = (v) => {
			if (!settled) {
				settled = true;
				resolve(v);
			}
		};
		const timer = setTimeout(() => done(false), timeoutMs);
		// Use global fetch (Node 18+); fall back to false on any error.
		fetch(baseUrl, { method: "HEAD", signal: AbortSignal.timeout(timeoutMs) })
			.then((res) => {
				clearTimeout(timer);
				done(res.status < 500);
			})
			.catch(() => {
				clearTimeout(timer);
				done(false);
			});
	});

// Test hook: clear the memoised health so a provider recovery is picked up.
export const clearPoTokenHealthCache = () => {
	healthCache = null;
};
