# PO-Token Provider plugin (bgutil-compatible PTP)

This directory ships a **Python PTP** (PO Token Provider) that yt-dlp discovers
via `--plugin-dirs`. It is what makes the "cookie-independent" path work on
flagged/datacenter IPs: instead of baking a static token (which expires and
leaks onto argv/logs), yt-dlp fetches **live GVS tokens** from a running
provider at extraction time.

> **Default: OFF.** The bot only adds `--plugin-dirs` when ALL of these hold:
> `PO_TOKEN_PROVIDER_ENABLED=true` AND `PO_TOKEN_PROVIDER_URL` is set AND the
> provider passes a health probe AND `PO_TOKEN_PLUGIN_DIR` is set. If any are
> missing, yt-dlp runs its normal cookie/client ladder — nothing changes.

## Layout (verified against yt-dlp 2026.10.26)

```
po-token-plugin/
└── bgutil-pot-tpg/                 ← wrapper folder (the "--plugin-dirs child")
    └── yt_dlp_plugins/             ← the namespace yt-dlp imports
        ├── __init__.py
        └── extractor/
            ├── __init__.py
            └── bgutil_pot.py       ← calls register_provider() at import time
```

The **`--plugin-dirs` argument is `po-token-plugin/` itself** (its parent-of-
`yt_dlp_plugins` one level up). yt-dlp scans the immediate children of that
directory for a `yt_dlp_plugins` namespace. A plain `X/yt_dlp_plugins/`
layout only works via `PYTHONPATH`, NOT via `--plugin-dirs` — that is the
gotcha that a wrapper folder fixes.

**Important:** in this yt-dlp version, PTPs are registered by a module
*import side effect* (`register_provider(...)` at top level), not by
suffix-scanning the namespace. Only `IE` and `PP` use suffix discovery.

## Running the provider service

The PTP talks to a bgutil-compatible provider. Run one, for example:

```bash
# Docker (bgutil):
docker run -d -p 4416:4416 \
  ghcr.io/brainicism/bgutil-ytdlp-pot-provider:latest

# or the official PTP image / any bgutil-compatible HTTP provider on localhost
```

If the provider only runs on the bot host, `127.0.0.1:4416` is enough.
(We do NOT proxy-rotate or account-rotate; the provider is a documented,
legitimate token source. Keep it local or behind auth.)

## Enable it in the bot's .env

```
PO_TOKEN_PROVIDER_ENABLED=true
PO_TOKEN_PROVIDER_URL=http://127.0.0.1:4416/
PO_TOKEN_PLUGIN_DIR=/app/po-token-plugin
# optional: PO_TOKEN_HEALTH_TIMEOUT_MS=3000
```

## Verify discovery (do this after any change)

```bash
yt-dlp -v --plugin-dirs ./po-token-plugin --simulate \
  "https://www.youtube.com/watch?v=BaW_jenozKQ" 2>&1 | grep "PO Token Providers:"
```

- ✅ **Working:** `PO Token Providers: BgUtil-1.0.0 (external)`
- ❌ **Broken:** `PO Token Providers: none` → the PTP is not being loaded;
  fall back to the cookie ladder. Never assume it works just because the file
  exists — confirm this line after every update.

## Behavior guarantees

- No token is ever placed on the yt-dlp command line (argv / `ps` / logs are
  clean). Tokens flow inside the provider service only.
- If the provider is unreachable, yt-dlp simply uses no PTP (or its built-in
  providers) — extraction proceeds, it does not hard-fail.
- `is_available()` is a no-network check; the real fetch is lazy per-request.
