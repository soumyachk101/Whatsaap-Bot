# bgutil-compatible PO-token provider PTP for yt-dlp.
#
# LOAD MECHANISM (verified against the installed yt-dlp, 2026.10.26):
#   In this yt-dlp version PTPs are NOT discovered by suffix-scanning the
#   plugin-dirs namespace (only `IE` extractors and `PP` postprocessors are).
#   A PTP registers by IMPORTING a module that calls `register_provider()` at
#   module load time — the same pattern as the built-in `deno` JCP.
#
#   So: this file lives under `yt_dlp_plugins/extractor/`. When yt-dlp is run
#   with `--plugin-dirs <the dir containing this yt_dlp_plugins tree>`, it
#   imports this module (as part of the `yt_dlp_plugins.extractor` namespace),
#   and the top-level `register_provider(...)` below runs and registers the
#   PTP into yt-dlp's PO-token registry.
#
#   Verify discovery (must show the provider NAME, not "none"):
#     yt-dlp -v --plugin-dirs <dir> --simulate <any youtube url> 2>&1 \
#       | grep "PO Token Providers:"
#
#   This module DEGRADES SAFELY: if the installed yt-dlp lacks the PTP API
#   (older/newer release with a different base), the registration is skipped
#   and yt-dlp falls back to its built-in providers — a broken PTP must never
#   crash extraction.

from __future__ import annotations

import json
import os
import urllib.request
import urllib.error

# ── Pull the PTP API from whatever yt-dlp build is present ─────────────────
try:
	from yt_dlp.extractor.youtube.pot.provider import (
		PoTokenContext,
		PoTokenProvider,
		PoTokenProviderError,
		PoTokenResponse,
		ExternalRequestFeature,
		register_provider,
		register_preference,
	)

	_PTP_AVAILABLE = True
except Exception:
	_PTP_AVAILABLE = False

# Provider endpoint, e.g. "http://127.0.0.1:4416/" (bgutil-compatible PTP API).
_PROVIDER_URL = os.environ.get("PO_TOKEN_PROVIDER_URL", "").rstrip("/")


def _token_from_payload(data):
	if isinstance(data, str):
		return data or None
	if isinstance(data, dict):
		return data.get("poToken") or data.get("po_token") or data.get("token") or None
	if isinstance(data, list):
		for item in data:
			found = _token_from_payload(item)
			if found:
				return found
	return None


def _fetch_po_token(provider_url: str, client_name, content_binding, timeout_ms: int):
	"""Query a bgutil provider. The official route is POST /get_pot.

	The body uses content_binding, which is what that server requires.
	Older paths (/token, /api/token) stay as fallbacks. Failures return None.
	"""
	if not provider_url:
		return None

	binding = content_binding or client_name or "youtube"
	payload = json.dumps({
		"content_binding": binding,
		"client": client_name or "WEB",
	}).encode()
	candidates = [
		f"{provider_url}/get_pot",
		f"{provider_url}/token",
		f"{provider_url}/api/token",
	]

	for url in candidates:
		try:
			req = urllib.request.Request(
				url,
				data=payload,
				headers={"Content-Type": "application/json", "User-Agent": "yt-dlp-tpg/1.0"},
				method="POST",
			)
			with urllib.request.urlopen(req, timeout=max(1, timeout_ms // 1000)) as res:
				body = res.read().decode(errors="replace").strip()
				if not body:
					continue
				try:
					data = json.loads(body)
				except Exception:
					return body or None
				token = _token_from_payload(data)
				if token:
					return token
		except Exception:
			continue
	return None


if _PTP_AVAILABLE:

	class BgUtilPTP(PoTokenProvider):
		# PROVIDER_NAME is derived (class name minus the "PTP" suffix) → "BgUtil".
		PROVIDER_VERSION = "1.0.0"
		BUG_REPORT_LOCATION = "(bot PTP plugin)"

		# Which PO-token contexts we can satisfy.
		_SUPPORTED_CONTEXTS = (PoTokenContext.GVS,)
		# Don't restrict to specific innerube clients.
		_SUPPORTED_CLIENTS = None
		# We make external HTTP requests with urllib; be permissive here.
		_SUPPORTED_EXTERNAL_REQUEST_FEATURES = (
			ExternalRequestFeature.PROXY_SCHEME_HTTP,
			ExternalRequestFeature.PROXY_SCHEME_HTTPS,
			ExternalRequestFeature.SOURCE_ADDRESS,
			ExternalRequestFeature.DISABLE_TLS_VERIFICATION,
		)

		def is_available(self) -> bool:
			# Available only when a provider endpoint is configured. This is a
			# cheap check (no network) as required by the PTP contract.
			return bool(_PROVIDER_URL)

		def _real_request_pot(self, request) -> PoTokenResponse:
			client_name = None
			innertube_ctx = getattr(request, "innertube_context", None)
			if innertube_ctx is not None:
				# innertube_context is a dict with ('client','clientName').
				try:
					from yt_dlp.utils import traverse_obj

					client_name = traverse_obj(innertube_ctx, ("client", "clientName"))
				except Exception:
					client_name = None

			timeout_ms = 8000
			try:
				_timeout_attr = getattr(request, "request_timeout", None)
				if _timeout_attr:
					timeout_ms = int(float(_timeout_attr) * 1000)
			except Exception:
				pass

			binding = (
				getattr(request, "visitor_data", None)
				or getattr(request, "data_sync_id", None)
				or getattr(request, "video_id", None)
			)
			token = _fetch_po_token(_PROVIDER_URL, client_name, binding, timeout_ms)
			if not token:
				raise PoTokenProviderError(
					f"BgUtil PTP: no token returned by provider at {_PROVIDER_URL or '(unset)'}"
				)
			return PoTokenResponse(po_token=token)


	# Register at import time — this is what makes yt-dlp see the provider.
	register_provider(BgUtilPTP)

	# Give the PTP top preference when it's available, so it's tried first.
	@register_preference(BgUtilPTP)
	def _bgutil_preference(provider, requests):  # pragma: no cover - simple
		return 5000
