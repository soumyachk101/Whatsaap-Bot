// Pure plan for YouTube downloads. No network, no yt-dlp.

// tv and mweb get the cookie first. Those clients still answer on a
// datacenter IP when the cookie is valid. ios is the third try, not the first.
export function youtubeClientLadder(hasCookies) {
	if (hasCookies) {
		return [
			{ client: "tv", cookies: true },
			{ client: "mweb", cookies: true },
			{ client: "ios", cookies: true },
			{ client: "tv", cookies: false },
			{ client: "mweb", cookies: false },
		];
	}
	return [
		{ client: "tv", cookies: false },
		{ client: "mweb", cookies: false },
		{ client: "ios", cookies: false },
		{ client: "android", cookies: false },
	];
}

export function youtubeClientConfigs(cookiePath) {
	return youtubeClientLadder(Boolean(cookiePath)).map((step) => ({
		client: step.client,
		cookies: step.cookies ? cookiePath : null,
	}));
}

// The public Cobalt instance has no YouTube cookie and repeats the bot-check.
// Other sites can still use it.
export function cobaltEndpointsForUrl({ isYouTube, localUrl, extraUrls = [], publicFallbacks = [] }) {
	const endpoints = [];
	const add = (url) => {
		if (!url || typeof url !== "string") return;
		const formatted = url.endsWith("/") ? url : `${url}/`;
		const key = formatted.replace(/\/+$/, "");
		if (!endpoints.some((existing) => existing.replace(/\/+$/, "") === key)) {
			endpoints.push(formatted);
		}
	};
	add(localUrl);
	for (const url of extraUrls) add(url);
	if (!isYouTube) {
		for (const url of publicFallbacks) add(url);
	}
	return endpoints;
}
