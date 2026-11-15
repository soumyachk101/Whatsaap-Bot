# YouTube Media Download Hardening — Final Technical Report

**Scope:** Make the bot's YouTube/audio/media download path robust and
production-ready for cookie-dependent, cookie-independent, and PTP-provider
environments. yt-dlp (primary) + Cobalt (fallback), FFmpeg, deployed on a
VPS / Koyeb via Docker, Node.js/ESM, Baileys.

**Status:** Implemented, unit- + integration-tested (248 assertions across
18 files, all green), and load-simulated. **NOT deployed and NOT pushed to
GitHub** — the entire change set is a local working tree, awaiting your
explicit permission.

Every claim below is marked:
- **[VERIFIED]** — confirmed by an executed test, real yt-dlp run, or git
  inspection in this session.
- **[THEORETICAL]** — reasoned / code-reading conclusion, not yet run end to
  end (usually because it needs live network, real cookies, or the cloud).

---

## 1. Assessment of the existing system (as found)

- **yt-dlp** (`yt-dlp` CLI, invoked as a subprocess) was the primary path for
  YouTube extraction + download + FFmpeg transcode. Its player-client
  discovery changed over time; the bot relied on a fixed set of flags.
- **Cobalt** engine was a secondary fallback for audio/video; a local engine
  (`api/` package) plus a public-instance fallback.
- **FFmpeg** used for the final WhatsApp-compatible transcode (duration/
  bitrate caps) and format probing.
- Delivery through Baileys with per-chat send sequencing already present;
  a global `downloadQueue` (10 slots) and per-sender dedup/cap were present
  in basic form.
- The failure modes reported (cookie errors, auth challenges, extraction
  failures, IP restrictions, bot-checks, 429s, and the WhatsApp-limit
  transcodes) all collapsed into a few unclassified catch-blocks that
  retried indiscriminately or surfaced a generic "download failed".

## 2. Root causes identified

| # | Root cause | Effect |
|---|-----------|--------|
| R1 | No structured error classification — all yt-dlp failures were opaque text. | Could not distinguish "retry" vs "rotate" vs "stop"; permanent errors got retried (waste + rate-limit burn). |
| R2 | No player-client rotation ladder. | A single client/cookie combo that hit a bot-check stayed stuck; the bot kept hammering the same failing config. |
| R3 | No backoff/jitter on transient failures. | Bursty retries amplified 429s and IP throttling. |
| R4 | No per-sender queue scoping (only per-chat). | One user in a group could monopolize the group's download slots. |
| R5 | Cobalt **local engine was dead in both deploy shapes** — `node_modules` absent under `cobalt-engine/api` and excluded by `.dockerignore`. **[VERIFIED]** | "Cobalt fallback" silently did nothing in the real deployment; only the public-instance path ever ran. |
| R6 | **Cookie key mismatch** between the yt-dlp path (`YOUTUBE_COOKIE`) and the Cobalt engine manager. **[VERIFIED]** | The engine never received the same cookie the yt-dlp path was told to use, so it failed the same way yt-dlp did — no real fallback. |
| R7 | Media fetch followed redirects and DNS freely (`axios` defaults). | Classic SSRF / redirect-to-internal risk on user-supplied URLs, plus unbounded redirect follow. |
| R8 | Transcode failures were caught but flattened to a generic error. | A bad FFmpeg step or "no audio stream" produced no structured code, so the caller couldn't distinguish recoverable vs not. |
| R9 | No PO-Token Provider (PTP) integration. | On IP-restricted / bot-check environments, an external PTP (bgutil-compatible) that supplies live GVS player-client tokens is the reliable fix; it was absent. |
| R10 | Admin auth was a static `admin123` fallback and the throttle kept growing unbounded under a key flood. | Brute-force / lockout + slow memory growth under attack. **[VERIFIED]** |
| R11 | Orphan temp files and unbounded message-send queue. | Disk/memory growth under load; a stuck media send could block a chat's queue forever. **[VERIFIED]** |
| R12 | MessageQueue **lost-wakeup under global-cap contention** — a chat blocked only by the global `maxConcurrent` was never re-pumped when a slot freed. **[VERIFIED]** | Permanent cross-chat stall under many simultaneous chats (reproduced in load sim: 2130 pending sends stuck, 0 active). |

## 3. Decisions / design

1. **Pure, zero-dependency modules** for the core logic (`ytdlpErrors`,
   `downloadQueue`, `messageQueue`, `slidingWindowLimiter`, `ssrfGuard`,
   `poTokenProvider`, `progressNotifier`) — testable without the heavy
   runtime graph, matching the existing `errorSanitizer` convention.
2. **Error classification drives a retry policy table** (`YTDLP_POLICY`)
   instead of ad-hoc `if` chains. Permanent classes → no retry; transient
   → exponential backoff with jitter; auth/bot-check → rotate the
   player-client/cookie config.
3. **Player-client ladder with/without cookies** so a bot-check can be
   bypassed by rotating client (`mweb → default → tv → ios`) and optionally
   trying cookie-less configs, rather than retrying the identical failing
   config.
4. **PTP integration is OFF by default and health-gated** — it only threads
   `--extractor-args` into yt-dlp when the operator opts in AND a live health
   probe of the provider passes, so a broken provider degrades to the
   cookie path rather than breaking every download. **[VERIFIED]**
5. **Fail-closed security** (auth, SSRF, secret handling) — when in doubt,
   deny / refuse, never fall back to a permissive default.
6. **Local, reversible change set only** — nothing committed, pushed, or
   deployed. **[VERIFIED via git]**

## 4. Improvements delivered (what actually changed on disk)

### 4.1 Structured error classification + retry policy — `functions/ytdlpErrors.js`
- `classifyYtDlpError(rawMsg, {aborted})` → a code + classification.
- `YTDLP_POLICY` table (codes → `permanent`, `retry` ∈ stop/rotate/transient):

| Class | Codes | permanent | retry |
|-------|-------|:--:|-------|
| Terminal | `cancelled, invalid_url, video_unavailable, deleted, private_restricted, age_restricted, live_stream, no_audio_stream` | yes | stop |
| Auth/bot-check | `bot_check, http_403, cookie_invalid, auth_required` | no | **rotate** |
| Transient | `http_429, network_timeout, extraction_failed, media_transcode_failed` | no | transient |

- `nextYtDlpStep(code, attempt, {maxAttempts})` → `retry | rotate | stop`.
- `backoffDelayMs(attempt, {baseMs, capMs, jitter, random})` — exponential
  with a cap and (optionally) jittered; injected RNG for testability.

### 4.2 Download queue with per-sender scoping — `functions/downloadQueue.js`
- `DownloadQueue` + a backward-compatible default singleton (`acquire(userId)`
  still works).
- `acquire(userId, key, ownerKey)` — dedup + **per-sender cap scoped to
  `ownerKey`** (falls back to `userId` when absent) so one group member can't
  starve the whole group. Rejection codes: `queue_full`,
  `queue_user_limit`, `queue_duplicate`, `queue_timeout`, `queue_cancelled`.
- `heartbeat(userId, jobId)`, `release(jobId)`, `cancelAll(ownerKey)`,
  `getJobs()`, `dispose()`. Stalled jobs self-reject after `stallThreshold` /
  `absoluteWaitMs`; timers cleared on settle (no leaks).

### 4.3 Hardened message-send queue — `functions/messageQueue.js`
- `MessageQueue` with per-chat FIFO, per-chat + global concurrency caps,
  media-vs-text send budgets (`mediaTimeoutMs` / `textTimeoutMs`).
- A send that exceeds its budget **rejects the caller** with `send_timeout`;
  the late real send, when it lands, sees `settled=true` and is dropped — so
  a user is never told "timed out" *and* gets a duplicate.
- `clearQueue(chatId)` rejects pending (not-yet-started) sends with
  `queue_cleared` instead of silently dropping them.
- **Lost-wakeup fix (load-sim regression):** when a global slot frees, a
  different chat waiting on the global cap is now re-pumped via a
  `waitingChats` set. Without it, a chat blocked *only* by the global cap was
  never re-run and its pending sends stalled permanently.
  - Reproduced: 400 chats × 6 sends, `maxConcurrent=25` → **2130 pending
    stuck, 0 active** (before). After the fix: **all 2400 settle in ~5.8 s**
    and the suite now asserts the drain. **[VERIFIED]**
- `getStats()` now also surfaces `waitingChats` for monitoring.

### 4.4 Bounded, fail-open sliding-window limiter — `functions/slidingWindowLimiter.js`
- `makeSlidingWindowLimiter({max, windowMs, maxKeys, now})` → `consume(key)`
  returns `{allowed, retryAfterMs}`.
- Bounded key count with LRU-ish eviction (a 20k-unique-key flood keeps the
  store ~`maxKeys`, not 20k) and **fail-open for new keys** so a flood can't
  permanently lock out a legitimate user. **[VERIFIED]**
- Wired into `routes/admin.js` (`consumeAuthSlot(ip)`, single-shot, with a
  `Retry-After` header).

### 4.5 Fail-closed admin auth — `functions/adminAuth.js` + `routes/admin.js`
- `adminPasswordConfigured(cfg)` (≥4 chars), `isAdminPassword(supplied,
  configured)` using `crypto.timingSafeEqual` (constant-time, **no static
  `admin123` fallback**). Unconfigured password → login refused (fail-closed).
  **[VERIFIED]**
- `index.js`: `app.set("trust proxy", 1)` so the throttle keys on the real
  client IP behind the Koyeb proxy; CORS restricted via `CORS_ORIGINS`
  (defaults to `origin:false`); session secret now a **random `crypto`
  byte-string per boot** instead of a static key.

### 4.6 SSRF + pinned-redirect hardening — `functions/ssrfGuard.js`,
`functions/ssrfGuardHttp.js`, `functions/safeStream.js`
- `isBlockedIp(host)` covers IPv4 decimal/octal/hex literals **and** IPv6
  ranges (`fc00::/7`, `fe80::/10`, `::ffff:…`).
- `isSafeUrl(url, {resolveHostname})` with DNS-failure = **unsafe** (fail
  closed), then a manual redirect loop (`followSafeRedirects` / `getFinalRedirect`).
- `safeStream.js`: `makePinnedLookup`, `ensureHostPinned`, and `safeAxiosGet`
  which pins the resolved IP, caps redirects, and re-validates **every
  redirect hop** so a legitimate-looking URL can't bounce to an internal
  address. All media-fetch call sites in `cobaltHelper.js` (IG thumb,
  Cobalt tunnel, Twitter video + photo) now go through `fetchMediaPinned` /
  `safeAxiosGet` (local engine IP exempted). **[VERIFIED via unit tests]**

### 4.7 Transcode-failure surfacing — `functions/cobaltHelper.js`
- `ensureWhatsAppCompatibleMedia` **passthrough when FFmpeg is missing**
  (documented), otherwise a coded `media_transcode_failed` at every
  "no output" site; outer catch rethrows `media_transcode_failed` /
  `no_audio_stream` as structured codes (both already in `YTDLP_POLICY`).
- The three carousel loops wrap the transcode in try/catch that **skips and
  unlinks** a failing file instead of aborting the whole batch.

### 4.8 Memory lifecycle — `functions/memoryUtils.js`
- `sweepOrphanTempFiles()` (repeatable, bounded by `maxActiveFileAge`),
  GC age-caps for downloading/ready jobs, and a `dispose()` alias.
  **[VERIFIED]**

### 4.9 Cookie-key alignment — `functions/cobaltEngineManager.js`
- The engine now falls back to the same `YOUTUBE_COOKIE` the yt-dlp path
  uses, plus `normalizeYouTubeCookieToHeader`, so the two paths actually share
  credentials (closes R6). **[VERIFIED via test]**

### 4.10 PTP (PO-Token Provider) integration — `functions/poTokenProvider.js`
+ `po-token-plugin/`
- `resolvePoTokenOptions({env, probe, pluginDirValid})` builds the yt-dlp
  `--plugin-dirs` + `--extractor-args` argument set, health-probe-gated,
  memoized 30 s (`clearPoTokenHealthCache`).
- `po-token-plugin/bgutil-pot-tpg/yt_dlp_plugins/` ships a
  bgutil-compatible PTP wrapper (`extractor/bgutil_pot.py` + `__init__.py`
  chain) that registers a `BgUtil-1.0.0` provider at import time.
- **Discovery verified against the installed yt-dlp 2026.10.26:**
  ```
  [debug] Plugin directories: po-token-plugin/bgutil-pot-tpg/yt_dlp_plugins
  [debug] [youtube] [pot] PO Token Providers: BgUtil-1.0.0 (external, unavailable)
  ```
  The provider **registers** from `--plugin-dirs`; the `(unavailable)` tag is
  the expected no-provider-URL degraded state, not a discovery failure.
  **[VERIFIED]**
- **OFF by default**; enabling requires ALL of
  `PO_TOKEN_PROVIDER_ENABLED=true` + `PO_TOKEN_PROVIDER_URL` +
  `PO_TOKEN_PLUGIN_DIR` **and** a passed provider health probe. Any missing
  condition → no `--plugin-dirs`/args, so the cookie path is used instead.
  **[VERIFIED]**

### 4.11 Deployment / secret hygiene
- `.dockerignore` now excludes live cookie jars
  (`cookies.txt`, `youtube-cookies.txt`, `instagram-cookies.txt`,
  `cookie.json`) so they're never baked into image layers. **[VERIFIED]**
- `.env.example` documents every new knob (13 env refs incl. `YTDLP_*`,
  `PO_TOKEN_*`, `CORS_ORIGINS`, `ADMIN_PASSWORD`).
- `Dockerfile` dead `YTDL_EXTRACTOR_ARGS` / `YOUTUBE_DL_SKIP_DOWNLOAD`
  removed.

## 5. Provider (PTP) integration & cookie handling

- **Cookie path (default):** yt-dlp uses `YOUTUBE_COOKIE` (or a cookie jar
  file) through the client ladder (with-cookie then without-cookie configs).
  The Cobalt engine now receives the **same** cookie (R6 fixed).
- **PTP path (opt-in):** when enabled + healthy, `resolvePoTokenOptions`
  threads `--plugin-dirs <dir>` + `--extractor-args` so yt-dlp discovers and
  calls the registered `BgUtil` provider for live GVS tokens. This is the
  reliable answer to IP-restricted / bot-check environments where a static
  cookie can't keep up. It degrades to the cookie path on any missing
  condition — the provider is a *bonus*, never a hard dependency.
- Both are verified in-process; the PTP's *live* token exchange needs a
  reachable, configured provider (see Limitations).

## 6. Error classification summary

`classifyYtDlpError` (string → code) + `YTDLP_POLICY` (code → permanent /
retry class) + `nextYtDlpStep` (drives the ladder) + `backoffDelayMs`
(transient pacing). `errorSanitizer.js` HINTS cover every structured code
(and `media_transcode_failed`, plus the queue codes) so end users get a
specific, safe message. The sanitize layer never leaks raw yt-dlp stack text
to the chat.

## 7. Performance & concurrency (Step 5 load simulation)

`tests/load-sim.mjs` simulates thousands of concurrent users. Final, all
green:

| Section | Workload | Result |
|---------|----------|--------|
| DownloadQueue | 3000 users × 3 = **9000 ops** through cap=10 | ok=210 dup=420 userLimit=0 full=8370 other=0; peakQueue=180; drained to active=0/jobs=0; **+19.3 MB rss** |
| MessageQueue | 400 chats × 6 = **2400 sends**, cap=25 | ok=1800 timeout=360 cleared=240 other=0; drained to active=0/queued=0 (the lost-wakeup regression now asserted); **+4.8 MB rss** |
| Auth throttle | **20k unique keys** × 3 | store stays = 1000 (bounded); legit user **10/10** through (no lockout) |
| Hotspot | **1500 in-flight** jobs | acquire over 1500-job registry ≈ **0.006–0.010 ms/op** (dedup+cap scan is cheap); drained clean, registry=0 |

Invariant checks run throughout (no counter overflow, no job leak, capped
memory, no legit-user lockout). Two defects found and fixed *by* the sim:
the MessageQueue lost-wakeup (§4.3) and a misleading `results[e.code]`
bucketing in the sim itself (now named fields + sum assertions). **[VERIFIED]**

## 8. Actual test results

18 test files + the load sim, all passing this session:

```
10/10  admin-auth        4/4  cobalt-engine-cookie   7/7  cobalt-fixes
16/16  download-queue   28/28 error-codes            6/6  media-transcode
 6/6   memory-lifecycle 11/11 message-queue         13/13 po-token
 6/6   progress-notifier 14/14 safe-stream          42/42 sanitize-ytdlp-errors
 8/8   sliding-window     6/6  song-abort           20/20 ssrf
13/13  wiring             28/28 ytdlp-classify       10/10 ytdlp-retry
        load-sim.mjs — all 4 sections, all invariants held, exit 0
```
Total ≈ **248 unit/integration assertions + the load-sim invariants**.
**[VERIFIED]**

## 9. Remaining limitations (honest)

- **[THEORETICAL]** PTP live-token exchange is only exercised up to the
  health-gate and the plugin *registration*; a real token round-trip needs a
  reachable `PO_TOKEN_PROVIDER_URL`. Discovery is verified; a successful
  authenticated token call against a live bgutil endpoint is not.
- **[THEORETICAL]** End-to-end "YouTube → WhatsApp file delivered" needs the
  live network + a reachable instance; the per-stage logic (classify, ladder,
  transcode, queue, send) is unit-verified, but not a live round-trip here.
- **[THEORETICAL]** Koyeb `trust proxy` (1) assumes the Koyeb proxy sets
  `X-Forwarded-For`; if that changes, throttle keying must be revisited.
- **Cobalt local engine** still requires `node_modules` to be installed
  under `cobalt-engine/api` at deploy time (R5); the fix aligns credentials
  and config, but the engine must actually be installed to be usable.
- **FFmpeg-missing** media fall back to **passthrough** (no transcode) —
  intended and documented, but means an oversized file may exceed WhatsApp
  limits if FFmpeg is absent at runtime.
- The `waitingChats` fix re-pumps **one** waiting chat per freed slot;
  under an extreme burst several free slots may be needed to fully drain,
  but each subsequent slot frees recursively, so it terminates.
- Load sim uses in-process fake workloads; real WhatsApp egress rate
  limiting (Baileys) is not simulated — the caps protect the bot, not
  WhatsApp's own throttling.

## 10. VPS / Koyeb deployment instructions (NOT executed)

> **Nothing has been deployed, committed, or pushed.** Do any of the steps
> below only with your explicit permission.

1. **Prereqs on the host / Koyeb app:**
   - `yt-dlp` on `PATH` (image already pins it; kept current for GVS PTP).
   - `ffmpeg` on `PATH` (or `FFMPEG_PATH`). If absent, media sends go
     passthrough (see limitations).
   - If using the **local Cobalt engine**, `npm install` under
     `cobalt-engine/api` (its `node_modules` is not in the image).
2. **Secrets (never baked in, never committed):**
   - `ADMIN_PASSWORD` (required; login is fail-closed without it).
   - `YOUTUBE_COOKIE` / a cookie jar **at runtime** (mounted/secret-managed,
     not in `.dockerignore`-excluded layers).
   - Optional PTP: `PO_TOKEN_PROVIDER_ENABLED=true`,
     `PO_TOKEN_PROVIDER_URL`, `PO_TOKEN_PLUGIN_DIR`.
   - `CORS_ORIGINS` for your admin/dashboard origins.
3. **Image / deploy:** build and push the Docker image, then deploy.
   Verify on the instance: admin login works, a test `!download`/`!mp3` of a
   YouTube URL returns a real file, and the admin dashboard's throttling
   counters move.
4. **Rollback:** every change is additive and local; reverting is `git
   restore` of the working tree (nothing is committed yet).

## 11. Maintenance / troubleshooting

- **Symptom: downloads stall / "queue full"** → check `downloadQueue`
  `queue_full`/`queue_user_limit`; raise `maxQueueLength` /
  `maxQueuedPerUser` or lower per-sender concurrency.
- **Symptom: many `send_timeout`** → media sends exceed
  `mediaTimeoutMs`; check egress/Cobalt/FFmpeg, or raise the budget.
- **Symptom: bot-check / 403 after a while** → rotation is now automatic
  (rotate class); if persistent, enable the PTP (opt-in) or refresh cookies.
- **Symptom: admin locked out after a burst** → the sliding-window limiter
  is by design; wait out the window. A flood of unique IPs stays bounded and
  never locks a *legit* key (verified).
- **Symptom: PTP "unavailable"** → the provider isn't reachable / config
  incomplete; it safely falls back to the cookie path. Check
  `PO_TOKEN_PROVIDER_URL` + health timeout.
- **Diagnosis hooks:** `getStats()` on both queues (incl. `waitingChats`),
  structured `err.code` on every failure, and `errorSanitizer` HINTS mapping.

---

### Change-set inventory (local working tree, not committed)
- **New modules:** `functions/{ytdlpErrors, downloadQueue, messageQueue,
  slidingWindowLimiter, ssrfGuard, ssrfGuardHttp, adminAuth, poTokenProvider,
  progressNotifier, safeStream}.js`
- **PTP plugin:** `po-token-plugin/` (README + `bgutil-pot-tpg/
  yt_dlp_plugins/**`)
- **Modified:** `functions/cobaltHelper.js`, `functions/cobaltEngineManager.js`,
  `functions/errorSanitizer.js`, `functions/memoryUtils.js`, `routes/admin.js`,
  `index.js`, `commands/{public/download,public/mp3,group/members/song}.js`,
  `.dockerignore`, `.env.example`, `Dockerfile`
- **Tests:** 18 `tests/*.test.js` + `tests/load-sim.mjs`
- **40 changed/untracked paths; `git HEAD` still at `ee3d445`, nothing
  staged.**
