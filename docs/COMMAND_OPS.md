# Diamond Metrics Command — Operations Runbook

Companion to `docs/COMMAND_TDR.md` (decisions) — this file is how the
service is actually run: environments, configuration, backups and restore,
monitoring, and the known topology constraints.

---

## 1. Services

| Service | What it is | Notes |
|---|---|---|
| Web (Vercel) | React SPA, auto-deploys from `main` | No server state |
| API (Render, `srv-d98hqrq8qa3s73fhohag`) | Express + SQLite on a 1 GB persistent disk at `/var/data` | Owns the database **and** runs the media worker inline |
| Media storage | Cloudflare R2 (prod) / local disk (dev) | Selected by `DM_STORAGE` |

### Topology constraint: the dedicated media worker

`server/worker.js` exists and works, but **it cannot run as a second Render
service today**. A Render persistent disk attaches to exactly one service,
so a background worker cannot open the same SQLite file as the API.

Supported options, in order of when they apply:

1. **Now (pilot):** inline worker inside the API service — the default.
   Media jobs poll every 3 s; WAL handles the single writer comfortably at
   pilot volume.
2. **If transcoding starts starving request latency:** move the API to a
   larger Render instance first. Proxy generation is CPU-bound and bursty;
   a bigger instance is cheaper and simpler than splitting services.
3. **At real scale:** migrate to Postgres (trigger and plan in TDR §1),
   then run `node server/worker.js` as its own Render background worker
   with `DM_INLINE_WORKER=0` on the API.

Do not deploy a separate worker service against SQLite — it will read a
different disk and silently process nothing.

---

## 2. Configuration

Every variable is optional unless marked required; defaults are the dev
experience, so a bare checkout runs with no configuration at all.

### Core
| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3001` | Injected by Render |
| `DM_DB_PATH` | `server/data/diamond-metrics.db` | SQLite location (`/var/data/...` in prod) |
| `DM_ENV` | `development` / `production` from `NODE_ENV` | Labels logs, Sentry events, and backup keys |

### Media storage
| Variable | Default | Purpose |
|---|---|---|
| `DM_STORAGE` | `local` | Set to `r2` for Cloudflare R2 |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` | — | **Required when `DM_STORAGE=r2`** |
| `DM_MEDIA_DIR` | `<db dir>/media` | Local backend root |
| `DM_MEDIA_SECRET` | random per boot | Signs short-TTL playback URLs; set it in prod so links survive restarts |
| `FFMPEG_PATH`, `FFPROBE_PATH` | `/opt/homebrew/bin/*` | Set to `ffmpeg`/`ffprobe` on Render |
| `DM_INLINE_WORKER` | on | `0` disables the inline worker (only with a real dedicated worker) |
| `DM_PROXY_MAX_HEIGHT` | `1080` | Review-proxy height ceiling. Sources below it are never upscaled. |
| `DM_PROXY_MAX_FPS` | none (native) | Optional proxy frame-rate ceiling, applied by exact halving so frame mapping stays integral. Set it (e.g. `60`) if full-game encodes at native high frame rates cost more wall-clock than the precision is worth. |
| `DM_MEDIA_SCRATCH_DIR` | OS temp dir | Where a review proxy is encoded before upload. **Render caps `/tmp` at 2 GB and evicts the instance past it** (taking the API down mid-encode); a 1080p60 proxy passes 2 GB at about 55 minutes of game. Point it at a disk with room, e.g. `/var/data/scratch` on a persistent disk sized for the database plus the longest game (~4 GB for 103 minutes). Partial proxies are cleared at start. A proxy that will not fit is refused up front with the reason. |
| `DM_MEDIA_SCRATCH_LIMIT_MB` | 2048 on Render with no scratch dir set | Cap on scratch space the size check assumes (statfs cannot see Render's `/tmp` cap). |
| `DM_R2_PUT_PART_MB` | 32 | Part size for server-side uploads to R2 (proxies, backups). Files above one part go up as a multipart upload: each part is a short request inside the R2 client's `requestTimeout`, which is wall-clock per request, not idle time. |
| `DM_TRANSCODE_MEMORY_MB` | auto-detected | Transcode memory ceiling. Detected from the container limit, so upgrading the instance lifts it automatically; set only to pin or deliberately lower it. Below 2048, sources above 1080p are refused with an actionable error rather than OOM-killing the service. |

### Backups
| Variable | Default | Purpose |
|---|---|---|
| `DM_BACKUPS` | on | `0` disables the scheduler |
| `DM_BACKUP_RETENTION_DAYS` | `30` | Snapshots older than this prune — except the newest, which is never pruned |

### Rookie V1 order gating

Only the **Rookie** package is orderable. `Rookie + add-ons`, `Pro`, and
`Custom order` exist in the package registry for the roadmap but are hidden
from the New Job and Bulk forms and refused by the API with the reason
(their modules have not shipped; a custom order would activate zero
metrics). `DM_ORDERABLE_PACKAGES=rookie,pro` overrides the gate on staging.
Sharing scope offers `internal` and `customer` only — `public` returns when
the public-profile release path ships. A job can never drop to zero active
metric requirements: the last enabled one cannot be disabled.

### Operator alerts

| Variable | Purpose |
|---|---|
| `DM_ALERT_WEBHOOK_URL` | Slack or Discord incoming-webhook URL. Receives: a media job failing permanently (after 3 attempts), a backup failure, a backup that fails `integrity_check`, and an API process crash. The payload carries both `text` (Slack) and `content` (Discord). |

Without it, the same events still appear in the structured log as
`event: "ops_alert"`. The ops page shows whether alerts are connected.

### Observability
| Variable | Default | Purpose |
|---|---|---|
| `SENTRY_DSN` | — | Enables error forwarding (no SDK dependency; posts to Sentry's store endpoint) |
| `DM_RELEASE` / `RENDER_GIT_COMMIT` | `dev` | Release tag on Sentry events |
| `DM_LOG_SILENT` | — | `1` silences logs (tests) |

### Customer email
| Variable | Default | Purpose |
|---|---|---|
| `RESEND_API_KEY` | — | Activates transactional email; without it events are recorded in-app only |
| `DM_EMAIL_FROM` | — | Verified sender address |
| `DM_CONTACT_TO` | `info@diamondmetrics.ai` | Recipient of website inquiries (`POST /api/public/contact`, the marketing site's demo forms), with the visitor as Reply-To. Without email configured the route answers 503 and the site opens the visitor's email app instead |

### Customer footage intake (§3.17)
| Variable | Default | Purpose |
|---|---|---|
| `DM_INTAKE_ENABLED` | on outside production, **off in production** | `1` turns on the customer pages, self-serve sign-up and every "Submit Footage" button; `0` forces it off anywhere |
| `DM_PUBLIC_BASE_URL` | — | The site's public origin (e.g. `https://diamondmetrics.ai`), used in verification and password-reset links |
| `DM_INTAKE_RETENTION_DAYS` | 180 | Days uploaded footage is kept (30–3650); stamped on each file when it lands |
| `DM_INTAKE_TRIAGE_HOURS` | 24 | Due time for the first review of a new submission |
| `DM_RATE_LIMITS` | on | `0` disables the sign-in/sign-up/upload rate limits (tests only) |

### Tournament checkout (§3.18)
| Variable | Default | Purpose |
|---|---|---|
| `STRIPE_SECRET_KEY` | — | Server only. Its prefix decides the mode. Production: the **live** key (`sk_live_…`), which charges only the four `STRIPE_LIVE_PRICE_*` below. Locally: a test key (`sk_test_…`), which charges only `STRIPE_TEST_PRICES`. Unset: checkout refuses, the webhook changes nothing, everything else runs |
| `STRIPE_WEBHOOK_SECRET` | — | Signing secret of the endpoint that calls `/api/stripe/webhook`: the live endpoint's in production, `stripe listen`'s locally |
| `STRIPE_LIVE_PRICE_INDIVIDUAL_BASIC`, `STRIPE_LIVE_PRICE_INDIVIDUAL_PRO`, `STRIPE_LIVE_PRICE_TOURNAMENT_BASIC`, `STRIPE_LIVE_PRICE_TOURNAMENT_PRO` | — | Production only, set in Render: each package's **live-mode** Price ID (`price_…`). No Price ID lives in code, so changing one is a setting, not a deploy. A package whose setting is missing is refused. Beside a test key, any of them refuses every checkout |
| `STRIPE_TEST_PRICES` | — | Local only: `{"individual_basic":"price_…","individual_pro":"price_…","tournament_basic":"price_…","tournament_pro":"price_…"}`, test-mode Price IDs. A package missing from it is refused. Beside a live key it refuses every checkout |
| `DM_PUBLIC_BASE_URL` | — | (Also above.) Where Stripe sends the parent back. Production: `https://diamondmetrics.ai`, which gives the handoff's success and cancel addresses. Unset outside production, the parent returns to the page they started on |
| `STRIPE_CLI` | `stripe` | Local `npm run dev` only: the Stripe CLI it runs to forward test webhooks |

---

## 3. Setting up Cloudflare R2

Until this is done the API **refuses footage uploads** in production, by
design: the local fallback writes to the same 1 GB disk as the database, and
one real game file would fill it and take the public API down.

### 3.1 Create the bucket
Cloudflare dashboard → **R2** → *Create bucket* (R2 requires a payment method
on file even inside the free tier). Name it `diamond-metrics-media`.
Location: **Automatic**, or a North America hint.

Copy the **Account ID** from the R2 overview sidebar → this is `R2_ACCOUNT_ID`.

### 3.2 Create the API token
R2 → **Manage R2 API Tokens** → *Create API Token*.

- Permission: **Object Read & Write**
- Scope: **this bucket only** (not all buckets)
- TTL: no expiry, or a date you will actually remember to rotate

Cloudflare shows an **Access Key ID** and a **Secret Access Key**. The secret
is displayed **once** — paste both straight into Render (§3.5); do not put
them in a file, a ticket, or a chat message.

### 3.3 CORS — the step that silently breaks uploads

The browser uploads parts **directly to R2** with presigned PUTs, and the
client reads each part's `ETag` response header to complete the multipart
upload. Cross-origin responses hide every header unless the bucket exposes
it, so **without `ExposeHeaders: ETag` uploads appear to work and then fail
at the final assembly step** with an invalid-part error.

Bucket → **Settings** → *CORS Policy* → paste:

```json
[
  {
    "AllowedOrigins": [
      "https://diamondmetrics.ai",
      "https://www.diamondmetrics.ai",
      "http://localhost:5173"
    ],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["content-type", "content-length"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

Add any Vercel preview domain you upload from. `localhost` is only needed if
you point local dev at the real bucket.

### 3.4 Lifecycle rules (the approved retention policy)

Bucket → **Settings** → *Object lifecycle rules*:

| Prefix | Rule | Why |
|---|---|---|
| `originals/` | Transition to **Infrequent Access** after 30 days | Originals are rarely re-read after analysis |
| `originals/` | Delete after **730 days** (24 months) | Approved retention window |

Leave `proxies/`, `thumbnails/`, and `command/backups/` on standard storage —
proxies are read during every review, and backups are the recovery path.

### 3.5 Set the variables in Render

Render dashboard → the API service → **Environment**. Add all five together,
then deploy:

```
DM_STORAGE=r2
R2_ACCOUNT_ID=<account id>
R2_ACCESS_KEY_ID=<access key id>
R2_SECRET_ACCESS_KEY=<secret access key>
R2_BUCKET=diamond-metrics-media
```

Also set `DM_MEDIA_SECRET` to any long random string, so playback links keep
working across restarts.

A partial configuration will not crash the service — the API boots, logs
`storage_misconfigured`, names the missing variables on `/command/ops`, and
refuses uploads until they are set.

### 3.6 Verify before uploading anything real

`/command/ops` → Service health → **Storage round-trip → Test now** (admin).
This writes a small object, reads it back, compares it, and deletes it —
proving credentials, bucket name, and permissions in about a second instead
of discovering a problem partway through a 12 GB upload.

Then upload one short real clip end to end before trusting a full game.

### 3.7 Video processing (ffmpeg)

Render's Node runtime has no system ffmpeg, so the binaries ship as
dependencies: `@ffmpeg-installer/ffmpeg` and `@ffprobe-installer/ffprobe`.
Each publishes a per-platform binary as an optional dependency, so `npm ci`
installs the correct one for the build machine with **no download step** —
nothing extra to configure, and no build-time fetch that can fail.

Resolution order at runtime:

1. `FFMPEG_PATH` / `FFPROBE_PATH` — honoured **only** if set to an absolute
   path that exists. A bare name like `ffmpeg` is deliberately ignored so a
   stale override cannot shadow the working bundled binary.
2. The bundled package binary (this is what production uses).
3. Whatever is on `PATH`.

**Do not set `FFMPEG_PATH`/`FFPROBE_PATH` in Render.** If they are already
set there from an earlier configuration, remove them — the resolver ignores
bare names, but leaving them is confusing.

Verify on `/command/ops` → Service health → **Video processing**, which
reports the resolved binary's version, or `unavailable` with the reason.

**Equivalence check.** The bundled build is ffmpeg 4.4, older than a typical
local Homebrew install. Regenerating the frame-accuracy gate clip's proxy
with it produced output that is **bit-identical frame-for-frame** to the
proxy the original gate validated (600/600 frames matching by `framemd5`),
at the same 1280×720 / 60 fps CFR, with a worst-case timestamp deviation of
0.00002 frames from a perfect 60 fps grid. Frame math is unaffected.

**Capacity, which is the real constraint.** Proxy generation is CPU-bound and
runs inline on the API instance. On Render's starter plan (0.5 CPU) a
full-length 1080p60 game will transcode far slower than real time and will
compete with API requests. Short clips and Pro Day segments are fine; before
running full games regularly, bump the instance size — that is cheaper and
simpler than splitting services while the database is SQLite (§1).

### 3.8 Supported media policy (uploads)

Enforced client-side before a byte moves (`src/lib/mediaPolicy.js`) and
mirrored by the register endpoint — the UI names the rule it applied.

| Rule | Value |
|---|---|
| Containers | `.mp4` `.mov` `.m4v` `.mts` `.m2ts` (or any `video/*` MIME) |
| Codecs | Anything ffmpeg decodes; H.264 and HEVC are the verified set |
| Hard size cap | **128 GB** (2,621 parts of 50 MB — comfortably under R2's 10,000-part limit) |
| Advisory | Above 16 GB the UI suggests clipping before upload |
| Frame rate | Any. VFR normalizes to CFR in the proxy; sources above 60 fps halve to an exact divisor (119.88 → 59.94), so proxy frame N is source frame 2N and frame math stays integral |
| Empty/placeholder files | Rejected with an iCloud/OneDrive hint — cloud placeholders read as 0 bytes |

### 3.8a Review-proxy fidelity

Originals are never modified — the uploaded file is stored byte-for-byte and
kept for the full retention window. The **proxy** is a separate review copy,
and its settings are a direct trade between analyst accuracy and encode cost.

| | Height | Frame rate |
|---|---|---|
| Now | 1080p ceiling, never upscaled | **native** (119.88 stays 119.88) |
| Previously | 720p | halved above 60 |

Both dimensions matter for measurement:

- **Resolution** decides whether an analyst can *see* the contact frame. On a
  wide drone shot at 720p, cleat-and-base detail smears; 1080p holds it.
- **Frame rate** sets the finest distinction available. At 119.88 fps one
  frame is 8.34 ms; halved to 59.94 it is 16.68 ms. A 120 fps camera exists
  to buy that precision, and the proxy should not spend it.

`DM_PROXY_MAX_FPS` re-imposes a ceiling if a full-game encode at native rate
costs more wall-clock than the precision is worth. Halving is exact, so
proxy frame N maps to source frame 2N and the recorded `fps_used` on each
measurement stays the authoritative base either way.

**Re-encoding a feed replaces its proxy** rather than adding a second one.
Renditions already cited by a measurement are retained (that link is the
evidence trail) and selection always prefers the newest. Note that changing
a proxy's frame rate changes what a frame *number* refers to: stored
measurements keep their own `fps_used` so historical elapsed times remain
correct, but marks re-opened against a re-encoded proxy should be re-checked.

### 3.9 Upload reliability (field-failure postmortem, 2026-08-25)

Testers reported "Failed to fetch" on a 44 MB MP4 and a 0.91 GB 4K/HEVC
file while an 11.6 MB file succeeded. Server and R2 logs showed every
register/presign/abort returning 2xx — the dying request was always the
browser's PUT **directly to R2**. Packet capture showed Chrome pairs every
preflighted PUT with a raced provisional request that surfaces as
`net::ERR_ABORTED`; on some network paths the race resolves against the
real request, fetch rejects, and the old zero-retry client aborted the
whole transfer (deleting the feed row — hence "no trace in the queue").

The upload client now:
- retries each part 3× with backoff and a 10-minute stall timeout;
- never aborts on failure — the feed row and the R2 multipart session
  persist, and re-selecting the same file **resumes from the last good
  part** (the server hands back the same `uploadId` plus the parts R2
  already holds);
- reports stage-labelled errors ("Uploading part 7/19 … HTTP 403 …"),
  never a bare "Failed to fetch";
- logs `upload_started` / `upload_resumed` / `upload_completed` /
  `upload_aborted` server-side with feed id, size, and part counts.

A controlled ladder (10→100 MB, same H.264 encode) and a resolution matrix
(720p/1080p/4K at matched sizes) all pass against production; there is no
size threshold in the platform. Every successful part still shows one
paired raced-abort — that is normal Chrome behaviour, not a failure.

### 3.10 Processing safety on small instances (outage postmortem, 2026-08-25)

Processing a 0.91 GB 4K/119.88fps HEVC original OOM-killed the starter
instance twice (Render events: `oomKilled`, then a failed health check).
Cause: the worker downloaded the full original to the instance before
probing/transcoding — the page cache for a ~1 GB write counts against the
container's 512 MB memory limit.

Fixes now in place:
- **The worker streams sources from R2** (presigned GET; ffmpeg/ffprobe
  make range requests). No full-file scratch copies, at any size.
- **Proxy fps caps at 60** (exact halving above it) and transcodes with
  `-threads 2`, bounding both encode cost and API starvation.
- **Orphan recovery**: media jobs left `running` by a crashed instance are
  requeued at boot; three crashes marks the job and feed `failed` with a
  visible reason instead of looping or hanging in `processing` forever.

A full-length 1080p60 game still deserves a larger instance (§1) — the cap
bounds the damage, it does not make 0.5 CPU fast.

### 3.11 Processing liveness (stuck-in-PROCESSING postmortem, 2026-09-01)

A 17-second 720×1280/30fps H.264 phone clip (feed 22, job 5) sat in
`PROCESSING` for days. The probe finished in one second; the proxy encode
logged `proxy_encode_started` and never logged anything again. The media
job stayed `running`, so the boot-time orphan sweep (which only runs on
restart) never saw it, and `/command/ops` counted zero stuck feeds because
it only counted `failed`/`retrying`.

Cause class: **nothing on the read path had a timeout or a watchdog.**
- ffmpeg read the original through the localhost gateway with no
  `rw_timeout`; one blocked read waits forever.
- The gateway piped R2's response to ffmpeg but never destroyed the R2 body
  when ffmpeg dropped the connection (ffmpeg seeks by reconnecting). Each
  abandoned range request left a half-read body parked on a keep-alive
  socket. The SDK pool is 50 sockets; once exhausted, every new read waits
  for a socket that never frees. The process had been up since the previous
  deploy, processing 26 jobs' worth of seeks. (Most likely mechanism — the
  hang left no error to log, so it is inferred from the code path, not
  observed directly.)
- The S3 client had no connection or socket timeout.
- No liveness check existed for a `running` job on a live process.

Guarantees now in place (`server/mediaWorker.js`, `mediaGateway.js`, `storage.js`):
- **Stall watchdog.** ffmpeg runs with `-progress` on a pipe. No progress
  line for `DM_MEDIA_STALL_MS` (default 5 min) → SIGKILL, job error
  `"proxy encode stalled — no encoder progress for 300s (last output 6.4s,
  frame 192); process killed"`. Encode *speed* never trips it: a 14-hour
  full-game transcode still reports every half second.
- **I/O timeout.** `-rw_timeout` (`DM_MEDIA_IO_TIMEOUT_S`, default 30 s) on
  every ffmpeg/ffprobe input; ffprobe additionally has a 120 s hard cap.
- **Gateway teardown + first-byte timeout.** The R2 body is destroyed when
  the client closes; R2 has 30 s to start answering (`504` otherwise).
- **SDK timeouts.** `connectionTimeout` 10 s, socket-inactivity 120 s.
- **Heartbeat + sweep.** Progress lands on `cmd_media_jobs.heartbeat_at` /
  `progress_pct`; every worker tick reaps `running` jobs silent past the
  threshold, and `/command/ops` reports them as `media_queue.stalled`.
- **Three attempts, then terminal.** Stalls and crashes requeue up to
  `MAX_ATTEMPTS` (3), then the feed is `failed` with the specific reason.
- **Retry processing** (`POST /api/command/feeds/:id/retry`, button on the
  job page and the feed viewer) re-runs against the original in storage —
  a probed feed restarts at the proxy step. Works from `failed`, `retrying`,
  or a stalled `processing`. Never a re-upload, never a duplicate feed.
- **Claim tokens.** A retried job's row cannot be overwritten by the run it
  replaced.

Operator check: the job page shows the step and percentage while a feed is
processing, an amber stall notice when the encoder has gone quiet, and a
red **Failed processing — reason** line with **Retry processing** when it is
terminal. If you see `PROCESSING` with no progress text for more than the
stall threshold, the sweep is not running — check the worker log for
`media_worker_started`.

### 3.12 Corrections: one result per reading, immediate profile sync (2026-09-01)

Rule: **one raw reading or measurement has exactly one derived metric result
per metric, for life.**

- **Invalidate** (radar: mark the reading invalid/unmatched; timing: mark the
  attempt unavailable) → that result is **withdrawn** — never deleted — with
  the reason on the result's audit row and on the reading itself. The
  player's profile and every rollup/average are recomputed **immediately**
  (`published_rollups_resynced` in the job audit), not at the next release.
- **Restore** (re-confirm the same reading to the same player; re-measure)
  → the **same result row** is revived. A reading whose value was already
  published returns to `published` and reappears on the profile at once. A
  changed fact — different player, different metric, a new measured value —
  puts that same row back to `draft` for review and pulls the stale value
  from the profile until it is approved and released again. Derived 90-ft
  speed never outranks the home-to-first it is computed from. It publishes
  with it, to the profile's *90-Foot Speed* (mph; the fastest of the game
  shows). Jobs released before that key existed left their approved speeds
  unpublished. Boot reconciliation publishes those, but only where the
  home-to-first time they derive from is published
  (`published_rollups_reconciled` → `derived_published`).
- **Idempotent**: repeating the same confirmation changes nothing and audits
  nothing new. A partial unique index (`idx_cmd_results_one_live_per_evidence`)
  guards the invariant for live rows; legacy supersede chains from before
  this change are left intact and their withdrawn head is what gets revived.
- Approved-but-unreleased results never reach the profile through a resync;
  only the release moves them. Synthetic jobs never write profile rows.

The review page's **Correction history** lists withdrawn results with the
reason, who withdrew them and when; the job page's audit trail now includes
reading classifications, result withdrawals/revivals, and attempt actions.

### 3.13 Phase 1 acceptance matrix (roadmap §7)

`server/phase1Acceptance.test.js` holds one block per roadmap acceptance
test, in the roadmap's order. Status on 2026-09-08:

| # | Roadmap test | Status | Evidence |
|---|---|---|---|
| 1 | Clean Rookie | passes | 1080p60 + radar CSV → release; the 30-minute median is a pilot measurement, tracked on `/command/ops` stage timing |
| 2 | 30-fps usable | passes | timing measures at 30 fps with a precision warning; 120-fps side-angle metrics are unavailable with `insufficient_frame_rate` |
| 3 | Bad capture | passes | structured unavailable reasons, audited override; radar releases regardless |
| 4 | Pro multi-angle | passes (Phase 1 half) | per-metric eligible-feed selection; advanced *measurements* are Phase 3 |
| 5 | Radar ambiguity | passes | time/sequence match suggestions, confirm / invalidate / leave unmatched; suggestions never publish |
| 6 | Full-game correction | Phase 2 | needs scorebook events; recalculation mechanism proven for metrics (§3.12) |
| 7 | Roster complexity | passes (Phase 1 half) | courtesy runners, guest/unknown placeholders, post-game reassignment; substitutions and inherited runners are Phase 2 |
| 8 | Tournament batch | passes | bulk jobs unique per game and team; footage triage flags missing/failed media |
| 9 | Two releases | passes | metric release first; a validated GameChanger/manual record later releases box-score statistics (§3.14) |

Guest placeholders (`cmd_job_guests`) are real player rows with
`is_public = 0`; they never get a public profile. Reassigning an attempt
moves its results on the same rows (reviewed values return to draft) and
resyncs the profile immediately.

### 3.14 Game-record release (GameChanger and manual box scores)

The second release track. On the job page, **Game record sources** →
**+ Attach GameChanger export or box score**: choose the kind, pick the CSV
(or paste it), attach. The raw content is stored verbatim. **Validate**
parses the file — GameChanger's batting, pitching and fielding tables in
one export are all understood; `Totals` rows and derived columns (AVG, OBP,
ERA…) are ignored; anything else unplaced is reported — and resolves each
row to the job roster by jersey first, then exact name, then a unique last
name. Rows it cannot place are listed with a player picker or **Skip**;
**Apply and re-validate** records your decisions. A source with every row
resolved or skipped is `validated`.

Then move the record: **Game record → in progress → validated** (needs a
validated source) **→ released**. Release writes `bs_*` entries into the
same games/stat_entries the profile reads with `method = 'scorebook_derived'`
and a `game_record_source_id`, removes stale scorebook keys on a re-release,
never touches measured metrics, and emits `full_review_complete`. Until
then the customer profile shows **Box score pending full review**. Synthetic
jobs run the whole workflow and write nothing.

Compatibility: the parser was built against GameChanger's published column
labels; the first real export from a tournament is the compatibility check,
exactly as with the Pocket Radar CSV. If a column is reported as unplaced,
send the header row and it is a one-line alias addition.

### 3.15 Scorebook (Phase 2 core scorekeeping)

**Scorebook →** on the job page. Everything is derived from the event stream
(`cmd_events`), replayed on every read — there is no stored box score to get
stale. Version `CMD_SCOREBOOK_V1`.

Flow: enter **our lineup** (batting order, positions, home/away) and **their
lineup** (labels, who is pitching) → score. Pitch keys **B / C / S / F / H**
build the count; four balls or three strikes resolve the plate appearance by
themselves; **I** (in play) opens the result panel with the runner
advancements the result usually implies pre-selected — confirm or change
them. The third out opens the next half inning automatically; before the
first pitch (and after a third out with a game-over suggestion pending) the
scoreboard shows the half about to start and who leads off. Substitutions
(pinch hitter/runner, courtesy runner, defensive, pitching change, re-entry)
live on the lineup panel; the ruleset decides what is legal and flags what
is not (the scorer can still record it). A courtesy runner does not count as
entering the game; a pitching change to a player already in the lineup is a
position switch (the lineup slot is left alone), to a bench arm it takes the
outgoing pitcher's slot. Runs by inherited runners are charged to the pitcher
who put them on. **Mark final** when the game ends; the engine suggests it
from the ruleset (regulation, run rule) but never decides.

Corrections: every logged play has **Correct**, **Void** and **Dispute**.
Correct supersedes the event in place (same position in the game; children
follow; audit keeps both versions and the reason); Void supersedes with no
replacement; Dispute marks `needs_review` — the play is excluded from totals
and surfaced as a QA flag until resolved. If the game record was already
released, a correction re-releases it immediately so the profile never shows
a superseded value.

Tagging from footage: when the job has a ready feed, the review proxy plays
above the scorer (the same frame-accurate player as the running queue: ←/→
frames, J/L seconds, space to play). Every event the scorer saves — each
pitch, the play, its runner plays, substitutions, the final — is stamped with
the selected feed and the moment on it, and gets a default clip around it
(4 s before, 8 s after; `PUT /api/command/scorebook/events/:id/clip` to
adjust, audited as `clip_adjusted`). Tagged plays show as markers above the
scrubber and as ▶ timecodes in the play-by-play; clicking either seeks the
player. Corrections keep the footage link. A feed must belong to the job.

Exception controls (PRD §5.5): **Fix state** on the scoreboard edits outs,
score, bases or who is due up when the derived state is wrong — a reason is
required, the adjustment is a `state_adjustment` event applied at that point
in the game, and reviewers see it as an ℹ issue (`state_adjusted`) and in the
play-by-play. **Dispute** asks for a reason (unclear footage, scorer
judgment, possible misidentification, needs video review) before the play
goes under review. **Clip** on a tagged play sets its moment, start and end
from the player's current position.

Internal metrics on plays (PRD §5.1 "when known"): a **pitch type** carries
forward pitch to pitch until changed; a **radar reading** can be attached to
the last pitch while our pitcher is on the mound — the reading is matched to
that pitcher through the radar lifecycle (one derived result, published once,
correctable in the radar queue), and the play-by-play shows the velocity on
the pitch. With the video on, a hit or in-play out can **queue home-to-first
timing** for the batter and each SB/CS **queues steal timing** for the runner,
both as running attempts at the tagged moment on the selected feed — the
running queue measures them as usual. Only modules the order activated are
offered; opponents are labels and cannot be timed or matched.

Innings pitched are stored as **outs** (`bs_outs`, appendix rule) on the
profile and in imports — "5.2" in a GameChanger export becomes 17 outs — and
displayed in thirds again (`IP 5.2`). Season innings therefore add up
correctly (4.2 + 4.2 = 9.1, not 9.4). Older `bs_ip` rows convert once at boot
(`stat_entries_ip_to_outs`). The profile's Game Summary groups the stored
fields into batting / pitching / fielding with the appendix rates (AVG, OBP,
SLG, OPS; ERA, WHIP, K/9, BB/9; FPCT), three decimals, blank when there is
nothing to divide by.

The game itself publishes with the record: when a validated live scorebook is
among the sources and the game is final, the release writes
`cmd_game_results` (score, winner, final reason, line score, team R/H/E/LOB),
rewritten on every re-release. The player profile shows it as `W 5–3` on the
game row; the job page shows the final. Import-only records carry player
lines only, so they publish no result.

Safeguards (reviewer items, 2026-09-10):

- **Scheduled length.** Every job carries `regulation_innings` (default 7; 5, 6,
  8 or 9 when the tournament, league or event rules require it), set on the new
  job form, the bulk form, the job page or the scorebook's lineup setup, and
  audited (`regulation_changed`). The engine reports `state.regulation`
  (innings, reached, why). A **regulation** final is accepted only once the
  length is reached — the final inning complete with a leader, the home team
  ahead after the top of the final inning (no bottom needed), or a walk-off —
  and is refused before that; a tie goes to extra innings. Ending early needs an
  explicit reason (time limit, run rule, forfeit, darkness/weather, other) **and
  an audit note**; the run rule is a suggestion from the ruleset, never an
  automatic end — the analyst selects and documents it.
- **Starting pitcher.** Our lineup names a starting pitcher (a rostered
  player, guests included) or records an audited **unknown-pitcher exception**.
  Scoring may begin without one, but the scorebook shows it as incomplete
  (`pitcher_unknown`, blocking) and the record cannot validate or publish
  pitching statistics until the pitcher is set — retroactively, through a
  correction of the lineup event, so every pitch already scored re-attributes —
  or the exception is recorded (`pitcher_unknown_excepted`, a warning; no
  pitching statistics publish for us). Our substitutions must name a rostered
  player; opponents stay labels.
- **Workspace layout.** On the Score tab the footage player (compact: video,
  scrubber with markers, frame/second steps, play, jump), the scoreboard strip
  (score, inning, outs, count, bases, regulation and pitcher status) and the
  active tagging controls share one laptop viewport (1366×768 and 1440×900
  checked); the line score and non-blocking issues sit behind **Details**,
  lineups and substitutions under a collapsed section, box score and play-by-play
  behind tabs, audit history on the job page.

Rosters in the scorebook are **dated**: lineup setup lists the players whose
roster membership covers the job's game date (plus event-roster guests and
job guests). A synthetic job dated after the test roster's memberships end
therefore shows only the players still active — not a wrong team. Fix the
dates in Admin → Teams for a reusable test roster, or use **+ guest player**
in lineup setup for a one-off (a real player row, reassignable later, no
public profile). The Review & publish page's profile link reads "Synthetic
job — nothing reaches a profile" on synthetic jobs (they never write to
profiles) and "Profile private — publish it in Admin" when the player is not
public yet; the public page only exists for public players.

Two-release test configuration: every order starts with the game-record
track **pending** (Rookie included). "Mark game record as not ordered" is an
action, not a status — use it only for orders without a box score, and
"Reopen game-record track" undoes it. To test the independent release:
score → Mark final → the live source validates → Game record → in progress
→ validated → released (the box score publishes only then), while Metrics
→ released can happen earlier or later on its own track.

Publishing: the scorebook is the job's `live_internal` game-record source.
It validates once the game is final with no blocking issues, and releases
through the same **Game record → validated → released** path as an import.
Opponents are labels and never publish.

**Calculation contract** (Metric Recipe Appendix, "V1 Scorekeeping and
Derived Box-Score Rules"). Every stored field is a `bs_*` key on the
per-player tally; rates are derived and come back `null` when the denominator
is zero, never 0.

| Area | Stored (`bs_*`) | Derived |
|---|---|---|
| Batting | g, pa, ab, r, h, 1b, 2b, 3b, hr, tb, rbi, bb, ibb, k, hbp, sh, sf, roe, fc, lob, swings, whiffs | avg, obp, slg, ops, k_pct, bb_pct |
| Baserunning | sb, cs, pk (pickoff outs) | sb_pct |
| Pitching | gs, bf, pitches, strikes, balls, cstr (called strikes), swings_a, whiffs_a, ha, ra, er, bba, ibba, hbpa, kp, hra, wp, bk, ir, irs; innings as outs (`bs_ip` shown in thirds) | era, whip, k_per_9, bb_per_9, k_bb, strike_pct, whiff_pct, csw_pct |
| Fielding | po, a, e, dp (participation), pb | fpct |
| Team | line score (runs by inning), r / h / e / lob per side, result at final | — |

Pitch accounting: fouls add a strike only before two strikes; a foul bunt or
foul tip on strike three is a strikeout (`foul_bunt`, `foul_tip`); a check
swing called a strike is a swing and a miss (`check_swing_strike`); balls in
play and a hit batter change neither count. The engine rebuilds the count from
the pitches and flags `count_mismatch` when the recorded result disagrees —
it never silently fixes it. A dropped third strike is `strikeout_reached`
(K for both, batter on first).

Fielding credit is the scorer's notation — `6-3`, `8`, `6-4-3` — resolved to
whoever is playing that position: every fielder but the last gets an assist,
the last one (two on a double play) a putout, everyone on a DP shares the
participation. A strikeout is the catcher's putout. Wild pitches and balks go
to the pitcher of record, passed balls to the catcher, once per play however
many runners moved (`group` on the runner events ties them together).

Forced advances: when the batter reaches an occupied base on a walk, hit
batter or catcher's interference, the runners ahead move up by rule (a forced
run is an RBI). On any other result the runner is moved up one base with a
`base_occupied` warning so the scorer confirms or corrects.

Earned runs: a run is earned unless the runner reached or scored on a
misplay, or the scorer rules it unearned. When a misplay happened earlier in
the half and the scorer has not ruled, the run is flagged
`er_needs_judgment` and that pitcher's ER is **withheld from the live record
until ruled** (`unearned: true|false` on the run) — a value under review is
never published as a guess.

### 3.16 Phase 2 acceptance matrix

Roadmap Phase 2 gate: *ordinary game corrections are auditable; scorebook-derived
stats are clearly distinguished from measured/estimated metrics.* The
reviewer's four bullets map onto it as below. Each row names the automated
test that pins the behaviour and how to see it in Command.

| Requirement | Where it lives | Automated test | See it in Command |
|---|---|---|---|
| Full-game tagging workspace: lineups, inning/count/outs/base state, pitch and play outcomes, substitutions, runner events | `server/scorebook.js` replay; `ScorebookPage` | `scorebook.test.js` "scoring through the API", "inherited runners", "courtesy runner and re-entry"; `phase1Acceptance.test.js` §7.7b | Job → **Scorebook →**: lineups, pitch keys, result panel, runner plays, Substitution |
| Corrections are auditable | supersede in place, children re-parented, audit prev/new | `scorebook.test.js` "correction", "void"; `phase1Acceptance.test.js` §7.6 | Play by play → Correct / Void; job page Audit trail rows `corrected` / `voided` |
| Needs-review flags exclude disputed plays | `needs_review` status, `unresolved_scoring_judgment` QA flag | `scorebook.test.js` "dispute" | Play by play → Dispute (with reason) → box score drops the play; Resolve restores it |
| Engine: batting, pitching, fielding, team and game totals with rules and edge cases | appendix contract in the engine | `scorebookContract.test.js` (11 rules) | Box score tab: batting / pitching / fielding tables with rates; line score on the scoreboard |
| Count rebuilt from pitches; disagreements flagged, never fixed silently | `countAfter`, `count_mismatch` | `scorebookContract.test.js` "count mismatches are flagged" | Issues under the scoreboard |
| Earned-run judgment withheld until ruled | `er_needs_judgment`, ER held from the live record | `scorebook.test.js` "an earned run awaiting the scorer's ruling…" | ER shows `1?` until the run is ruled earned/unearned |
| Two releases: verified metrics publish before the box score; corrections reconcile | metric release vs `live_internal` game record; re-release on correction | `scorebook.test.js` "the live scorebook validates only when final…", "the game result publishes…" | Job page: Metrics → released while Game record → pending; correction after release re-releases |
| Scorebook-derived stats clearly distinguished | `method = 'scorebook_derived'` on every entry; profile game rows | `gameRecord.test.js`, `phase1Acceptance.test.js` §7.9b | Profile Game Summary vs Key Metrics; job page Game record sources |
| Link tagged events to video evidence | feed + moment + clip on every event; markers; ▶ jump; clip editor | `scorebook.test.js` "tagging: plays carry feed, moment and a default clip…" | Scorebook with a ready feed: Footage panel, play-by-play ▶ times, Clip |
| Link tagged events to internal metrics | radar reading on a pitch → matched to the pitcher; timing attempts from plays | `scorebook.test.js` "internal metrics on plays…" | Pitch type / reading selects; "queue home-to-first timing"; SB → steal timing; running queue |
| Derived state can be corrected with a reason | `state_adjustment` event, `state_adjusted` info issue | `scorebookContract.test.js` "state adjustment…", `scorebook.test.js` "a state adjustment needs a half inning…" | Scoreboard → Fix state |
| Public-profile correction propagation (item 4) | resync clears synthetic jobs' values; boot reconciliation | `syntheticProfile.test.js`, `resultLifecycle.test.js` | Radar queue: invalidate → profile value gone at once; restore → back once |
| Innings stored as outs; season totals add correctly | `bs_outs`, catalog `display: 'innings'` | `gameRecord.test.js` parser ("4.2 innings are fourteen outs"), `aggregates.test.js` | Profile Game Summary IP column and pitching rates |
| Game result published with the record | `cmd_game_results` | `scorebook.test.js` "the game result publishes with the record…" | Profile game row `W 5–3`; job page "Final · …" |
| Regulation final only at the scheduled length; early ends documented | `regulation_innings` on the job; `state.regulation`; `final_before_regulation` / `final_reason_undocumented` | `scorebook.test.js` "regulation safeguard…" | Scoreboard "Reg 7 · reached/not reached"; Mark final form gates the reason and requires the note |
| Identified starting pitcher before the record finalizes | `pitcher_unknown` (blocking) / `pitcher_unknown_excepted`; `setStartingPitcher` | `scorebook.test.js` "pitcher safeguard…" | Lineup setup pitcher field; scoreboard "⛔ starting pitcher not identified" → Set pitcher / Record exception |
| One-viewport tagging workspace | Score tab layout; compact `FeedPlayer` | — (layout, checked in the browser at 1366×768 / 1440×900) | Score tab with a ready feed |

Run everything with `node --test server/*.test.js`. Prod verification after each deploy uses the synthetic job (badge on the job page); nothing it publishes reaches a profile.

### 3.17 Customer footage intake (TDR §8)

Customers submit footage at `/submit` (every "Submit Footage" button lands
there). Will works it at **Command → Intake**. The feature is off in
production until `DM_INTAKE_ENABLED=1`.

**Giving Will a login.** An admin opens **Command → Team**, adds Will with the
**fulfillment** role and a temporary password (Generate makes one), and hands
it over in person or by phone. On the same page, *Who owns new submissions*
→ Will. Fulfillment can read all of Command, work the intake queue and
create or link jobs; it cannot approve or release, execute deletions or
clear escalations. Deactivating a login signs it out at once. There is no
self-service password change for internal logins yet — reset it on Team.

**The queue.** Stage chips carry counts: New, Identity review, Waiting on
customer, Ready for job, In analysis, Metrics released, Box score pending,
Complete, Closed (or declined), plus **Drafts** (started, not sent). Hover a
chip for what the stage means. Row flags show as small icons (hover for the
name); a missing or revoked consent shows as a red shield:

| Flag | Meaning | Usual action |
|---|---|---|
| Email unverified | The submitter has not confirmed their email | Until Resend is live: confirm the address with them (a reply from it, or a call), then on the record's contact panel choose *Verify the email manually…*, record how you confirmed it, and **Mark email verified**. Drafts waiting on this are in the Drafts chip |
| Payment unconfirmed | No payment confirmed yet | Match the order reference (if given) to the purchase; set Payment on the record |
| Customer replied | The customer answered a request | Read the reply on the timeline |
| Overdue | Past its due time | Act or move the due time |
| Escalated | Waiting on an admin decision | Admin clears it from the banner once decided |
| Deletion requested | The customer asked for deletion | See *Deletion* below |
| Hall of Fame | A consultation request — no upload | Contact them to plan the capture, then close it |

**Identity.** Each athlete shows candidate players with confidence and the
reasons (name, short form, typo, birth/grad year, roster on the game date).
Nothing links on its own. Hover a candidate's confidence for its score and
reasons. Choose **Link** on the right player, **New private player** (a written
reason is required when any reasonable match exists), **Guest placeholder**
(unidentified or one-off players), or
**Defer** with what is needed. A parent's, guardian's or adult athlete's link
becomes "my athletes" on their account; a coach's never does — the coach gets
a link to the team instead.

**Create or link the job.** *Existing jobs for this game* lists jobs for the
same team within a day of the game date, with reasons. The opponent's job for
the same game is shown but cannot be linked. **Link** when it is the same game; otherwise
**Create a new Command job** (team, date, opponent, event, tournament game,
package — Pro and Custom default to Rookie — analyst, due date). Each
video becomes a feed on the job **without copying** and runs the normal
processing; radar CSVs and CSV scorecards go in with **Send to job**. Videos
the customer adds later (after a request) attach with **Attach to the job**.

**Talking to the customer.** The *Message* panel has two modes. *To the
customer* is customer-visible (and emailed once email is live); tick *Needs an
answer* to move the submission to Waiting on customer — the customer can then
reply and add files. *Internal note* never reaches the customer. On the
timeline an eye marks what the customer sees and a lock marks internal
events; *Customer view* filters to the customer's side. **Close** (done, duplicate) needs an
internal reason; **Decline** also needs words for the customer. Nothing is
deleted by either; **Reopen** brings it back.

**Deletion and retention** (**Command → Intake → Deletions & retention**).
Customers ask from their submission or account page; staff can open a request
from a record. The request page lists everything it touches: the account,
submissions, uploaded files, Command feeds and their proxies and thumbnails,
jobs, measured results that cite the footage, public profiles, and
exceptions to read first. An **admin** ticks the actions (delete media,
revoke consent, make profiles private, close the account) and executes; each
step's result is recorded, and a failed step leaves the request open to
retry. Published values measured from deleted footage stay (their frames and
timestamps remain the evidence) unless they are withdrawn in Command. Footage
past its deletion date (180 days by default) appears under *Past the
retention date*; nothing deletes automatically — open a request from there.
**Database backups keep personal data for their own retention (30 days)
after an account is closed**; say so if a customer asks.

**Test accounts.** Tick *Internal test account* on a record's contact panel:
its open submissions become synthetic, can never join a real job, and send
no customer notifications. Test jobs keep the Synthetic badge.

**Launch checklist (before `DM_INTAKE_ENABLED=1` in production)**

| Check | How |
|---|---|
| Final legal wording | Replace the draft terms in `server/intakeLogic.js` (`RIGHTS_POLICY`, `AUTHORITY`, `rightsTerms`) with the approved text and bump the version; set `pending_legal: false` |
| Email | `RESEND_API_KEY` + `DM_EMAIL_FROM` on a verified domain; ops → Email test send ✓; `DM_PUBLIC_BASE_URL` set |
| R2 CORS | The existing policy (§3.3) covers the site's origins; add any other origin customers upload from |
| Will's login and default owner | Command → Team |
| Turnaround wording | Sales/ops decision (doc §14); the product promises no turnaround until then |
| Smoke test | A test account submits a short clip end to end on the synthetic path; delete it with a deletion request afterwards |

### 3.18 Tournament checkout (QR "Find your player", TDR §9)

A parent at a filmed tournament scans the QR code to `/find-your-player`,
picks one of eight packages (four for one player, four that cover a team's
roster), enters their details and pays on Stripe Checkout. Stripe's signed `checkout.session.completed` webhook marks the
order paid; the success page then collects team or club, jersey and
position, and shows the parent their order number. Stripe emails the parent a
receipt for every payment. Will sees paid orders at **Command → Tournament
orders**, right after Intake, and marks each one delivered once its analysis
has gone out. The browser sends a package key only: the server picks the
Price from the eight `STRIPE_LIVE_PRICE_*` settings (live key) or
`STRIPE_TEST_PRICES` (test key), refuses a Price that would not charge the
card's amount, once, in US dollars, and nothing but Stripe's signed webhook
marks an order paid.

**Go-live order (before 2026-10-09).** Each step depends on the one before.

1. Run the handoff §7 test list in test mode on a local copy (below) and
   record the result; Will approves the checkout and success pages.
2. Confirm the production admin password is not the default published in
   the public README. The list shows parent contacts and players' details to
   anyone signed in to Command.
3. In Render, set the seven values in **Render environment** below:
   `STRIPE_SECRET_KEY` (live), the four `STRIPE_LIVE_PRICE_*`,
   `STRIPE_WEBHOOK_SECRET` (from step 4) and
   `DM_PUBLIC_BASE_URL=https://diamondmetrics.ai`. The last one also moves
   account-email links from `www.` to the bare domain, which is harmless
   while production email is off; both hosts serve the site.
4. In Stripe **live** mode, add a webhook endpoint for
   `checkout.session.completed` at
   `https://diamond-metrics-api.onrender.com/api/stripe/webhook`: the Render
   address, not the site's `/api` rewrite. Its signing secret is
   `STRIPE_WEBHOOK_SECRET`.
5. Deploy the API by hand and check `/api/health`. A POST of `{}` to
   `/api/create-checkout-session` should answer 400 "Enter the parent or
   guardian name." (the route exists; nothing is created). **Only then**
   merge the pages to `main`: Vercel publishes `main` at once, and a
   checkout button whose endpoint is missing fails for every parent.
6. Look at the API's deploy log in Render for `stripe_prices_checked` with
   `"mode":"live","packages":4`; an `error` line (`stripe_config_mismatch`,
   `stripe_price_mismatch` or `stripe_live_price_missing`) names the setting
   to fix. Then, signed in to Command as an admin, open **Operations**:
   Service health's **Tournament checkout** row must read "live key · prices
   from STRIPE_LIVE_PRICE_*" in green, and **Stripe prices → Check now** must
   show all four packages ✓ at $50.00, $75.00, $125.00 and $150.00 one-time.
   This is the only check of the $75, $125 and $150 Prices before parents
   pay, because step 7 buys the $50 package.
7. Make one live $50 purchase at `https://diamondmetrics.ai/find-your-player`
   under a guardian name that marks it as a test. It must return to
   `https://diamondmetrics.ai/find-your-player/complete?session_id=cs_live_…`
   and appear paid in Tournament orders with its details, and Stripe's
   receipt email must reach the address typed. Then refund it in Stripe; it
   stays listed as paid, because refunds show only in Stripe.

**Render environment (production): set exactly these.** Render → the
`diamond-metrics-api` service → **Environment**. render.yaml declares each
one with no value; the values go only in the dashboard.

| Setting | Value | Where it comes from |
|---|---|---|
| `STRIPE_SECRET_KEY` | the live secret key, `sk_live_…`, or a restricted `rk_live_…` allowed Checkout Sessions: Write, Prices: Read and Products: Read | Stripe, **live** mode → Developers → API keys |
| `STRIPE_LIVE_PRICE_INDIVIDUAL_BASIC` | the `price_…` ID of Individual Player Basic — Single Game, $50 one-time | Stripe, **live** mode → Product catalog → the product → its Price → copy the Price ID (`price_…`, not the product's `prod_…`) |
| `STRIPE_LIVE_PRICE_INDIVIDUAL_PRO` | the `price_…` ID of Individual Player Advanced — Single Game, $75 one-time | the same |
| `STRIPE_LIVE_PRICE_TOURNAMENT_BASIC` | the `price_…` ID of Individual Player Basic — Whole Tournament, $125 one-time | the same |
| `STRIPE_LIVE_PRICE_TOURNAMENT_PRO` | the `price_…` ID of Individual Player Advanced — Whole Tournament, $150 one-time | the same |
| `STRIPE_LIVE_PRICE_TEAM_SINGLE_BASIC` | the `price_…` ID of Team Basic — Single Game, $150 one-time | the same (Will sends the four team IDs) |
| `STRIPE_LIVE_PRICE_TEAM_SINGLE_ADVANCED` | the `price_…` ID of Team Advanced — Single Game, $300 one-time | the same |
| `STRIPE_LIVE_PRICE_TEAM_TOURNAMENT_BASIC` | the `price_…` ID of Team Basic — Whole Tournament, $450 one-time | the same |
| `STRIPE_LIVE_PRICE_TEAM_TOURNAMENT_ADVANCED` | the `price_…` ID of Team Advanced — Whole Tournament, $900 one-time | the same |
| `STRIPE_WEBHOOK_SECRET` | the live endpoint's signing secret, `whsec_…` | Stripe, **live** mode → Developers → Webhooks → the endpoint from step 4 → Signing secret |
| `DM_PUBLIC_BASE_URL` | `https://diamondmetrics.ai` | — |

`DM_ENV=production` is already set by render.yaml. Save, and let Render
redeploy the API so it reads the new values; step 6 then checks them.

- **Do not set `STRIPE_TEST_PRICES` in Render.** Beside the live key it
  refuses every checkout, and the log and Operations say so.
- **Never set a `STRIPE_LIVE_PRICE_*` on a laptop.** Local runs use a test
  key and `STRIPE_TEST_PRICES` only; beside a test key, any live Price
  setting refuses every checkout. No live key or live Price ID goes in the
  repository, a ticket or a chat.
- **Changing a Price later** (new products, new IDs) is the same: change the
  package's `STRIPE_LIVE_PRICE_*` in Render, let the API redeploy, run step
  6's check again. No code change and no merge.
- **The server never charges a Price that is not its card's amount**
  (Individual Game — Basic $50, Individual Game — Pro $75, Single Tournament
  — Basic $125, Single Tournament — Pro $150), one-time, in US dollars, nor a
  test-mode Price with the live key: that package's checkout is refused and
  the log says why. A new amount is a code change to the cards
  (src/pages/FindYourPlayerPage.jsx) and `PACKAGES`
  (server/tournamentOrderLogic.js) together.

| Before real money | Owner | Done |
|---|---|---|
| Handoff §7 test list passes in test mode (result below) | Wes | |
| Checkout and success pages approved | Will | |
| Production admin password is not the README default | Wes | |
| Checkout offers only payment methods that settle at checkout (test mode offered card, Cash App Pay, Affirm, Klarna, Amazon Pay, Link and Link's "Bank"); a delayed method would leave an order unpaid | Will | |
| The four live prices are one-time USD at $50, $75, $125 and $150 | Will | |
| The four `STRIPE_LIVE_PRICE_*` hold the live Price IDs, the deploy log shows `stripe_prices_checked` (live, 4), and Operations → Stripe prices → Check now shows all four ✓ (step 6) | Wes | |
| The four Stripe product names match the package cards ("Individual Game — Basic" and so on), in test and live: Checkout shows the product name, and test mode still says "Tournament Pro" for "Single Tournament — Pro". Stripe prices → Check now shows a name that differs in amber | Will | |
| Link's "Save my information for faster checkout" box is off in Stripe's Link settings, in test and live. Pre-ticked, it fails a parent's first Pay until they untick it or add a phone number, and the server cannot switch it off | Will | |
| Receipts: the server asks Stripe to email one for every payment (`receipt_email`), whatever the "Successful payments" setting. Check that the receipt shows Diamond Metrics' name, support email and logo (Settings → Business → Public details, and Branding → Email receipts) | Will | |
| The seven values in **Render environment** set on Render, and `STRIPE_TEST_PRICES` not set there | Wes | |
| Live endpoint registered at the Render address | Wes | |
| API deployed and `/api/health` checked before the pages reach `main` | Wes | |
| Live $50 purchase seen in Tournament orders with its details, its receipt email received, then refunded | Wes | |

**Local test mode.**

- Install the Stripe CLI: `brew install stripe/stripe-cli/stripe`.
- Export `STRIPE_SECRET_KEY` (test) and `STRIPE_TEST_PRICES`, leave
  `STRIPE_WEBHOOK_SECRET` unset, and run `npm run dev`. It runs `stripe listen`
  itself, forwards `checkout.session.completed` to the API and hands the
  CLI's signing secret to the API only (it never prints the secret). To
  forward yourself instead: `stripe listen --events checkout.session.completed
  --forward-to localhost:<api port>/api/stripe/webhook`, then set
  `STRIPE_WEBHOOK_SECRET` to the value of `stripe listen --print-secret`,
  which stays the same for a given key.
- When another process holds :3001, `npm run dev` moves the API to a free port
  and says which. If you forward webhooks yourself, pin the port with
  `DM_API_PORT` and `DM_API_PROXY`.
- With `DM_PUBLIC_BASE_URL` unset, Stripe returns the parent to the page they
  started on: `http://localhost:5173`, or a phone on
  `http://<this-mac>.local:<port>`. Stripe test mode accepts `.local`, LAN
  and localhost return addresses.
- Pay with `4242 4242 4242 4242`, any future expiry, any CVC.
- Command → Operations → **Stripe prices → Check now** (admin) checks the four
  test Prices the same way step 6 checks the live ones, and the API's log
  says `stripe_prices_checked` at boot.
- Stripe emails no receipts in test mode, even with `receipt_email` set; a
  test payment's receipt is on the payment in the dashboard (Receipt history,
  where "Send receipt" sends one by hand).
- `stripe events resend <evt_…>` redelivers an event through a running
  listener.

**Handoff §7 test list: result (2026-10-06, Stripe test mode).**

| Case | Result |
|---|---|
| Each package | Real test sessions totaled $50.00, $75.00, $125.00 and $150.00, with one line item, quantity 1, the typed email, and `client_reference_id` equal to the order id. Automated: `server/tournamentCheckoutAcceptance.test.js` |
| Canceled checkout | Stripe's "←" returned to `/find-your-player?checkout=cancelled` on the package step with every detail and the package restored. A fresh tab at that address shows the empty form without the notice. The order stays pending and unlisted |
| Successful checkout | 4242 on a 390 × 844 phone view: paid by the signed webhook (`[200]`), details saved, "Order received" and "Thank you."; the order listed with $150.00, the session and PaymentIntent ids |
| Duplicate webhook delivery | `stripe events resend` twice: `[200]` each, still one order with its first paid time and one "paid" history entry |
| Success URL without payment | An unpaid session and a made-up one both answer "We could not confirm a payment for this order…"; nothing stored, never listed |
| Forged webhook | No signature and a made-up signature: 400 both; nothing changes |
| Tampered price | `"amount":100` and another package's Price ID in the body still open a $150.00 session; an unknown package answers 400 "Choose a package." |
| Unconfigured server | No Stripe variables: the API boots, checkout answers 503 with Will's sentence and stores nothing, the webhook answers 400 |
| Logs | No name, email or phone number in the API log for a full run (ids only) |

**Working the list (Will).** Each row shows when Stripe confirmed the payment
and the order id (`TO-XXXX-XXXX`, also on the Stripe Checkout Session and
PaymentIntent as `order_id`, and the order number the parent saw on "Order
received"), the package and amount paid, the player, the identification the
parent sent (team, jersey, position, bats/throws, game, note), the guardian's
name, email and phone, the tournament, and the Stripe session and
PaymentIntent ids. **Details missing** means the parent paid but has not sent
the identification step: follow up by email or phone. The same success link
still works for them, and sending again replaces the details.

Tick **Delivered** on a row once its analysis has gone to the parent. The row
stays on the list, its reference line says when and by whom, and the count
line adds "· n delivered". **Hide delivered** leaves only the work still to
do (`/command/tournament-orders?hide=delivered` keeps it on as a bookmark); a
row ticked while it is on stays in view until the page reloads, so a slip can
be unticked. Admin and fulfillment can tick or untick; analysts and
reviewers see the mark only. Every tick and untick is a history row naming
who made it (`tournament_order_events`). Refunds and disputes are handled in
Stripe and do not change a row.

**Team orders (2026-10-22).** A team package (Team Basic or Advanced, single
game or whole tournament) names the team, not a player: the contact may be a
parent, guardian or the coach, and a player name is optional. Stripe returns
the buyer to `/find-your-player/complete?…&type=team`, which asks for the
team's **division or age group** (required), head coach, game dates or
opponents and a note; nothing about a jersey or position. In Tournament
orders the row is marked **Team** and reads **Roster match needed** until
staff **Match** it to the team's tournament entry (Command lists every team of
a tournament not archived, with its division and roster size; a team that
isn't there yet is added in the tournament's admin first). The match shows
the entry's event roster: those players get the team's included analytics,
and any of them can still buy an individual package as an upgrade. A team
order can't be marked Delivered before it's matched; **Unmatch** (only while
not delivered) takes it back. The whole-tournament team prices are the
three-game minimum with the championship included. Extra non-championship
games are billed by hand for now (a Stripe invoice to the contact), not at
checkout: a fixed Price can't know how many games a team will play.

**When something is wrong.**

| Symptom | Look for | Fix |
|---|---|---|
| Every parent sees "We could not start secure checkout" | `stripe_config_mismatch` (a live key beside `STRIPE_TEST_PRICES`, or a test key beside a `STRIPE_LIVE_PRICE_*`; also said at boot), `stripe_not_configured`, `stripe_live_price_missing` or `stripe_test_price_missing` in the log (setting named, never its value), or `tournament_checkout_failed` with Stripe's error type and code | Remove the other mode's setting, or set or correct the named one, and redeploy; an `authentication_error` is a wrong key |
| Parents choosing one package see "We could not start secure checkout" | `stripe_price_mismatch` with the package, its setting and the problem ("charges $125.00, not the card’s $150.00", "is a test-mode Price, but STRIPE_SECRET_KEY is a live key", "is archived in Stripe") | Put that package's own live Price in its `STRIPE_LIVE_PRICE_*` (a swapped or test-mode ID is the usual cause), then Operations → Stripe prices → Check now |
| Paid in Stripe, missing from Tournament orders | `stripe_webhook_rejected` (signature) or nothing at all; Stripe dashboard → Webhooks → the endpoint's deliveries | Make `STRIPE_WEBHOOK_SECRET` match the live endpoint, then resend the event from the dashboard. A redelivery never makes a second order |
| `stripe_webhook_not_paid` | A payment method that settles later | The order stays pending until delayed methods are supported (TDR §9.2); check the payment in Stripe |
| "Too many checkout attempts…" at the field | 60 checkouts per network address per 10 minutes, 10 per email per hour | Limits reset with the window (and on restart); the parent can retry |

### 3.19 Correcting tournament data (Admin → Tournaments)

Event records (the tournament, its divisions, team entries with event
rosters, games with lineups) are corrected in place on the tournament page;
shared teams and player profiles are never deleted from there. Code:
`server/tournamentAdminRoutes.js` (rules in `tournamentAdminLogic.js`).

- **Divisions are age groups; brackets are a stage on each game** (Pool Play,
  Gold, Silver, Single Bracket). An event set up with "14U Gold" and "14U
  Silver" as divisions: add **14U**, then on each of the others choose
  *Merge* → into 14U, *Mark its games* Gold or Silver. Entries keep their IDs
  and event rosters; fix any pool-play game's stage with the game's pencil.
- **Move** (⇄ on an entry) puts the same entry, roster and results in another
  division. A game follows once both its teams are there; until then it shows
  an orange warning. A team already entered in the target division is refused
  — remove one of the two entries first.
- **Details** (Edit details): name, dates, location, organizer and the public
  URL. Renaming never changes the URL; a changed URL keeps the old one working
  (it opens the new one).
- **Withdraw** keeps the entry, roster and results, marked withdrawn on the
  dashboard. **Archive** hides an entry, game or the whole event (the public
  page answers "not found") until **Restore**. **Delete** shows what it
  touches first and is refused while something depends on the record: games
  for an entry, Command jobs, player stat lines or footage submissions for a
  game or event (archive instead). A delete is undone from *Recently deleted*
  (on the tournament page; deleted tournaments on the tournament list).
- **Wins/losses typed on an entry** replace the record counted from final
  scores in the public standings; clear both to count from scores again.

### 3.20 Both teams of one game: paired jobs (Command → job → Other team's job)

A job's team decides whose players can be credited (its roster, event roster,
submission players and job guests), and each job keeps its own order, customer,
review and release. To analyze both teams of one game without setting it up
twice, give each team a job for the same date and pair them on either job page.
Code: `server/gamePairing.js`.

- **Footage:** both jobs see both jobs' feeds and finished proxies — upload and
  process the video once. The Running queue labels the other job's feeds
  "shared from job #N".
- **Scorebook:** one log, stored on the host (the job that was scored first).
  Each job sees its own team as "us"; score from either page. Each job's game
  record releases only its own players.
- **The opponent's players:** paired, their lineup and substitutions pick from
  the other job's roster (with jersey numbers). A game scored earlier with
  typed labels ("#12") shows *Link players* at the top of the scorebook: match
  each label to a player once and every play already scored is credited.
- **Timing and radar follow the player:** a timing attempt queued for the
  other team's runner lands on their job; a radar reading confirmed to their
  pitcher moves to their job (with its draft result) for review there.
- **Unpair** only before the guest releases its game record and before it
  times anything on the shared footage.

**Radar in bulk** (Radar queue): tick readings — shift-click selects a range —
or *Select* a group (readings are split where the gun paused; 1.5 min by
default, about a half inning or a pitching change), then *Assign* them to a
pitcher, *Unmatch* or mark *Invalid*. The pitcher list includes the paired
team's pitchers.

**Positions by inning** (Scorebook → Box score → positions): each player's
positions with the innings they were there for at least one plate appearance,
e.g. "SS 1–4 · 2B 5–7". Record a move without a substitute as a
*position change* substitution (slot + new position); a swap is one per player.

### 3.21 Repairing a scored game against the film (Scorebook → Score)

Every repair is audited with a reason, and the game replays from the log. At-bats
scored by the batting order (no batter named) follow the corrected order.
Code: `voidedPlays`, `restoreEvent` and `insertPlateAppearance` in
`server/scorebook.js`; the UI is in `src/pages/command/ScorebookReview.jsx`.

- **Lineups have no size limit.** Setup starts with the whole roster (and the
  other team's roster when the jobs are paired), where it used to stop at nine. × removes a
  slot and *+ slot* adds one, for both teams. *Lineups & substitutions → Edit
  lineup* fixes a lineup after play: add a missing player, reorder (↑ ↓), change
  a player or a position. A warning appears when a substitution points at a
  slot that moved.
- **Home and away the wrong way round:** **⇄** between the two scores switches
  them, from either job of a paired game. At-bats already scored stay in their
  innings and go to the other team's batters and pitcher (the page asks first);
  click it again to go back. A play given to a named player, a substitution, or
  a *Fix state* on the score, bases or batter belongs to one team, so the switch
  is refused and lists what to void first. A final game must be reopened first.
  Code: `setHomeAway` in `server/scorebook.js`.
- **Earlier innings:** the *Innings* chips (T1 B1 …) open a half's
  at-bats, each showing the outs and bases before it and the batter's slot. The
  header names who pitched the half; ⓘ shows the defense at its first at-bat.
  *Live* returns to scoring. In a final game every half opens, the last one too.
- **Wrong batter:** *Correct* → *Batter*. Pick the player who actually batted
  (this marks the at-bat as deliberately out of order), or leave *Batting order*.
  The play is kept, and the at-bats after it continue from the corrected batter.
- **Missed at-bat:** *Insert before* a play, or *+ Missed at-bat at the end of this
  half* for a past half. The batting order behind it shifts. The current half is
  scored as usual.
- **Pitcher or fielders wrong:** a substitution row's *Correct / move* changes
  who came in, or *When* it happened: the start of any half, or before a play
  in this half. *+ Defensive change* places a missed pitching change,
  defensive substitution or position change the same way. The change holds
  from that point until the next one, so pitching lines (outs, pitches, hits,
  walks, inherited runners), putouts and assists, and positions by inning all
  follow on replay. The defensive lineup never has to be set in advance.
  A pitching change scored late and also placed at the start is flagged
  (`pitching_change_no_change`) until the late one is voided. Each fielding
  position holds one player: moving someone to short takes it from whoever had
  it, who then needs their own change (the form says who). A reliever who isn't
  in the batting order is listed at P in positions by inning.
- **Deleted (voided) plays:** *Removed from this half* (on the inning view) and
  *Removed plays* (Play by play) list them with their pitch count and the
  at-bat they followed. *Restore* brings a play back with its pitches and runner
  plays, including plays voided before this release. A corrected play is
  replaced rather than voided, so it can't be restored. Correct it again instead.

### 3.22 Linking a finished job to its tournament game (Command → job → Tournament game)

A job created as a standalone game still belongs to its team, so its players'
games already count on the team's season dashboard (through dated roster
membership). The tournament views go through the tournament game instead.
The scoreboard, standings and team record come from the game's final score.
In a tournament, a player's stats count for an entry through its event roster.
So a standalone job didn't show there.

The **Tournament game** panel lists the team's tournament games on the job's
date. **Link** keeps all the work and sets the job's tournament and game. It
also stamps the player games the job published, and those count for the
team's entry whoever played, event roster or not. A paired job links with it.
If the game has no score yet, *Record this job's final* writes the released
final (home/away from the job's side) and marks the game final. A game that
already has a score keeps it. A game on another date, or one another job of
the team already has, is refused, and the panel names the nearby dates or the
job. **Unlink** makes it standalone again. A score already recorded stays; it
is the tournament's now. Code: `server/tournamentLink.js`.


### 3.23 Event registration: Pro Day sign-ups and booth check-in (Command → Events)

An event (a Pro Day, showcase or camp) gets one public page, `/events/{slug}`.
Parents register there and pay on Stripe. Staff check players in from a live
list at the booth. Code: `server/eventLogic.js` (rules), `eventStore.js`,
`eventRoutes.js`; pages `src/pages/events/`, `src/pages/command/EventsPages.jsx`
and `EventDesk.jsx`.

**Setting one up** (admin or fulfillment): Command → Events → **+ New event**
(name, day or days, price) creates a draft. Its **Setup** tab holds:
- details, location and what to bring;
- each day, with an optional player limit;
- "Either day", and the registration window;
- an optional tournament link;
- the consent statement (each registration keeps a hash of the version it
  accepted).

Statuses:
- **Draft:** only staff signed in to Command can open the page, with a
  preview banner.
- **Open:** takes registrations.
- **Closed:** the page says so; walk-ups still work at the booth.
- **Archived:** hidden.

**List publicly** puts an open event on `/events` and on its tournament's page.
Unlisted, it's reachable only by the link.

**Links and QR codes:** Setup shows the link with **Copy link** and
**Download QR** (a print-size PNG). A source tag (`?src=flyer`, `booth`) records
which code a sign-up came from; never personal data. Changing the link keeps
the old one working, so printed codes don't go stale.

**Payment:** the registration is saved first. Our server then starts a Stripe
Checkout at the event's price (no Price ID to configure), with the
registration's `ER-XXXX-XXXX` id as `client_reference_id`. Stripe gets ids and
the email for the receipt, no player name. The existing
`checkout.session.completed` webhook (§3.18) marks it paid. It accepts only a
session we started for that registration and ignores redeliveries. No new
Stripe setting is needed. A day's limit counts paid registrations (two parents
can overshoot it by one at the same moment). "Either day" stays open while any
day has room.

**Team registration:** set a **Team price** (Setup, or on **+ New event**) and
the form gets a **A player / A team** switch; `?as=team` on the link opens the
team side, for a link sent to coaches. A coach or manager gives their name,
email and phone, the team name, the number of players and the division or age
group, then pays the team price on Stripe. Stripe's line names the team, its
size and division. **Divisions** (comma-separated, e.g. `8U, 10U, 12U, 14U`)
make the division a pick list; blank lets the coach type it. The coach accepts
the **Team consent statement**, which by default says each player's parent or
guardian has agreed. A team's players count toward the day's limit, and a team
that doesn't fit the day's remaining room is refused. Every registration keeps
the price it was quoted, so a later price change never changes what a pending
one pays. Clearing the team price turns the team option off; teams already
registered stay. On the desk a team is one row marked **Team** (its size and
division, the coach as contact) with a **Teams** count, and **+ Walk-up** takes
a team too. The CSV has Type, Players and Division columns.

**The desk** (Check-in tab; booth logins at `/staff/events/{id}`):
- **The list:** refreshes every 5 seconds, with search, filters (not checked
  in, checked in, unpaid), a day filter, and counts.
- **Check in:** one tap, after payment; tap again to undo. A tap made while
  the connection is down is saved on the device and sent when it returns (the
  banner says so).
- **+ Walk-up:** the same form, then either **Pay by QR on their phone** (the
  row turns Paid by itself) or cash, Venmo, other or comped at the booth, with
  a note.
- **Unpaid rows** (a parent left checkout) get **Pay by QR** or **Paid at
  booth**. A registration whose checkout never started (Stripe down) isn't
  listed.
- **Paid twice:** a registration paid at the booth that Stripe then also
  confirms is logged `event_registration_paid_twice` and alerted. Refund one
  in Stripe.
- **Export:** **Export CSV**, and **Print roster** for a paper backup with
  tick boxes.

Any internal role can look at the desk. Acting needs admin, fulfillment or a
booth login.

**Booth logins:** Setup → Booth logins → an email. A new email gets an invite
link to set a password (a staff account, as for coaches). The login sees only
that event's check-in. Remove the access after the event.

Not built yet: emails from us (Stripe's receipt is the confirmation), refunds
(in Stripe), and creating a Pro Day job from the checked-in players.

### 3.24 Pitcher time to home and the spray chart (Rookie)

Both are in the Rookie package from 2026-10-21. A job made before
that shows **New in Rookie** under Metric requirements: **+ Pitcher Time to
Home** and **+ Spray Chart** add them to that job's order.

**Time to home** is timed in the Running queue like home-to-first. Pick *time
to home* and the pitcher, then mark **First move** (the first frame of
continuous motion toward the plate after the set) and **Catcher receives**. A
pickoff or step-off is not an attempt. 1080p at 30 fps is measurable (a
warning); 60 fps is preferred. Release publishes the game's average delivery,
which the profile's Pitching tab shows with a game log; the overall figure is
the average of the games.

**Spray chart.** With the spray chart on the order, the scorebook's result
panel shows a field for every ball in play (hit, out or error) in place of the
Direction pick. Tap where the ball landed, not where it was fielded. The chip
reads Pull, Middle or Oppo for the batter's side. **L / R** sets the side when
the roster can't (a switch hitter, or no bats on file); otherwise leave it.
The spot is optional while scoring live. Plays without one show **no spot** in
the play-by-play; **Correct** the play to place or move it, and a released
record re-publishes at once. Box score → *Our spray chart* shows the dots,
each batter's shares and how many balls in play are placed.

Release publishes, per player and game, Pull %, Middle %, Opposite Field %
and Batted Balls Charted, and the dots. The profile's spray chart (Overview
and Hitting) plots the dots for all games or one game, with a bar, the
percentage and the ball count for each zone. The field names LF / CF / RF and
PULL / MIDDLE / OPPO for the side the batter hit from (the scorebook's field
swaps them with L / R). Spray data from before landing spots shades the three
zones instead, with percentages but no counts. In a
paired game either team's order opens the field, and each job publishes its
own players. Code: `server/scorebook.js` (`sprayZone`, `battingSide`),
`server/gameRecord.js`, `src/components/FieldDiagram.jsx`.

### 3.25 The giveaway (Command → Events → Giveaway)

`/giveaway` is a direct-link entry page; `/giveaway/official-rules` holds its
rules. Entries are saved in the API's database, one per email; no Google Sheet
is involved. Code: `server/giveawayRoutes.js`, `giveawayLogic.js`,
`src/pages/GiveawayPage.jsx`, `src/pages/command/GiveawayAdminPage.jsx`.

**Command → Events → Giveaway** (admin and fulfillment):
- **Entry window:** **Opens**, **Closes** and the **Drawing date**, in Mountain
  time. They are settings, not code. The entry page's status line and button,
  the rules' "Giveaway Period" and drawing date, and the API's refusal of
  entries outside the window all read them. A blank **Opens** means open now;
  a blank **Closes** means no end.
- **Entries:** a live list (refreshes every 15 seconds) with search, the count,
  and **Export CSV** (`/api/giveaway/entries.csv`).
- **Share:** the link, **Copy link**, **Download QR** and the official rules.

The rules' other wording (eligibility tied to the Gobbler Last Chance
tournament, the prize) is in the page's code: change it there before reusing
the page for another giveaway.

An entry the API refuses is not stored anywhere, and request logs don't keep
what was typed. The page only works once the API is deployed with the route:
after a merge, deploy Render too (§1).

### 3.26 Facility workspaces (Command → Facilities, `/facility/{slug}`)

A facility workspace is a shared place for a club or facility (GMB first) to
enter its games: its people, teams, rosters, events and each game's lineups and
video. Nothing is GMB-specific; every facility gets its own address. Code:
`server/facilityLogic.js`, `facilityService.js`, `facilityRoutes.js`,
`facilityCommandRoutes.js`, `src/pages/facility/`,
`src/pages/command/FacilitiesPages.jsx`. It does not depend on
`DM_INTAKE_ENABLED`.

**Setting one up (Command → Facilities → New facility,** admin or
fulfillment): name, address (`/facility/gmb`), billing (**agreement**: games
need no payment; **per game**: games arrive marked "payment unconfirmed" for
Command to settle; the workspace has no checkout), package, contact. Then:
- **Teams & identity:** link an existing team (its active roster is copied in,
  already confirmed) or create one. Facility admins can also create their own.
- **People:** add each person's email and copy the invite link to them;
  **no email is sent**. Facility admins can add and remove people and manage
  the team list too; members can edit everything else. **New link** makes a password-reset link and signs
  them out everywhere. **Remove** ends their access at once; the games they
  entered stay, with their name on them.
- **Game email:** whoever submits a game gets its intake emails (received,
  action needed, closed) unless they unticked contact on the terms. Each
  names the game ("Home vs Away (Dec 28)") and links to it in the workspace.
- **Settings:** **Paused** leaves the workspace readable but unchangeable;
  **Archived** closes it to the facility.

**What the facility does:** add players (one at a time or by pasting a list),
create events, and start a game per matchup: details, both lineups (batting
order, bench, guests, positions, pitchers with the inning each entered; blank
means unknown), the GameChanger link as reference, video (resumable, with a
camera label) and an optional scorecard. The submitter accepts the footage
terms per game. Each game keeps the lineup it was saved with; later roster edits
never change it. Edits save as they go; two people editing one game get a
"someone else changed this" notice instead of overwriting each other.

**Teams, run by the facility (admins, and our admin/fulfillment staff in the
workspace):** on **Teams**, **New team** makes a permanent team record in the
facility's own organization and opens its roster; **Edit** changes the name and
age division; the archive icon hides a finished team from new games and events,
and **Restore** brings it back. Nothing is deleted.
- **Submitted games don't change.** At submission a game stores both teams'
  names and age divisions next to its lineup snapshot; the workspace, the
  intake record, the queue and emails read those. Drafts follow the team until
  they are sent. Attached earlier jobs keep the team name they were attached
  with. Games submitted before this shipped were filled in at the first start.
- **Archived teams** stay on the games and events that already name them, so a
  draft can still be finished and sent. Their names can be used again.
- **Whose name changes:** a team only this facility uses is renamed on its team
  record, so Command jobs and public pages show the new name too. A team that
  belongs to another organization, or that another facility also has, is renamed
  in this workspace only; Teams & identity shows "record: …" beside it.

**Parent emails and claim links.** Facility admins (and our staff) add a parent
email to each roster row, by hand or in **Paste a roster**; only they can see
the addresses, members just see that one is on file. When a game's results are
released, open **Command → the facility → Claim links**:
- **Ready** means matched to a profile, has a parent email, has released
  results, and nobody has claimed it. **Send N claim links** emails everyone
  shown (use the team filter for one team); **Send** and **Resend** do one.
  Nothing goes out on its own. The other labels say what is missing, or hover.
- A parent with several players gets one email, and can put them all on one
  login; `/me` then has a player picker. A link works for 30 days and once.
- **Check the address before sending:** whoever opens the link gets the
  profile. Changing an address, or undoing a match, kills the link already
  sent. There is no button to undo a claim by the wrong person.
- A player on several teams has one address across them. Pasting never replaces
  an address already there.
- Replies go to `DM_CONTACT_TO`. Each email names the facility as the source of
  the address, so the facility should have the parents' OK to share it, and the
  privacy policy should cover addresses that arrive this way.
- **Forgot password** on the sign-in page works for parents' logins. Coach and
  facility logins are still reset by a person (**New link**).
Code: `server/facilityClaimLinks.js`, `server/playerAccess.js` (links, logins,
resets), `src/pages/command/ClaimLinksTab.jsx`.

**What Command does:**
- Submitted games appear in the **Intake queue** with the facility's chip;
  filter by facility, then event, team and dates. **Draft** there means the
  facility is still filling the game in. The record page shows the game panel
  (event, who entered it, both lineups and pitchers) and a **Remaining → guests**
  button per side.
- Once a Command job is linked to a game, the facility can no longer edit it;
  staff still can.
- **Identity:** nothing is matched by name automatically. On **Teams &
  identity**, open a team and for each player link a suggested match, link a
  player number, or create a new private player (a reason is required when
  there are possible matches). A confirmation fills in every game and intake
  record that player is on; linking an athlete on an intake record confirms the
  roster row too. Profiles still change only through the job's normal release.
- **Events:** link a facility event to a tournament. **History:** attach older
  jobs or submissions to the facility by hand.

Other customers can't see a facility's records; a facility user who opens
another facility's address gets "This workspace isn't available".
GameChanger import, play-by-play, automatic matching, roster file import and
reminder emails are not built. The footage terms are still the draft wording
(§3.17). After a merge, deploy Render too (§1).

---

## 4. Backups and restore

**What runs:** on boot and hourly thereafter, the API checks whether a
successful snapshot exists for today (UTC). If not, it takes one with
SQLite's online backup API — safe against a live WAL database, no
downtime — and uploads it to `command/backups/<env>/dm-<ISO>Z.db` in the
media bucket. Results land in the `ops_backups` table and on
`/command/ops`.

An hourly check (rather than a 24-hour timer) means a restart or a
sleeping instance still produces the day's snapshot instead of skipping it.

**Manual snapshot:** `/command/ops` → **Back up now** (admin only), or
`POST /api/command/backups/run`.

**Restore:**

1. Stop writes — suspend the Render service (Settings → Suspend).
2. Download the snapshot from R2 (newest key under `command/backups/production/`).
3. Replace the database on the disk, removing stale WAL sidecars:
   ```bash
   mv /var/data/diamond-metrics.db /var/data/diamond-metrics.db.broken
   rm -f /var/data/diamond-metrics.db-wal /var/data/diamond-metrics.db-shm
   cp ~/Downloads/dm-2026-08-21T03-00-00Z.db /var/data/diamond-metrics.db
   ```
4. Resume the service. Boot-time migrations are additive and idempotent, so
   a snapshot from an older deploy upgrades itself on start.
5. Verify on `/command/ops`: job counts, and that media feeds still resolve
   (media lives in R2 and is unaffected by a database restore).

**Restore drill from the ops page:** `/command/ops` → Backups → **Verify
latest snapshot** (admin only, or `POST /api/command/backups/verify`). It
pulls the newest successful snapshot back from storage, opens it, runs
`PRAGMA integrity_check`, and reports row counts for players, teams, jobs,
and results. Run it once before the first real customer order and after any
storage change. A failed check pages the alert webhook.

**Verify a snapshot by hand** (same thing, locally):
```bash
sqlite3 dm-2026-08-21T03-00-00Z.db "PRAGMA integrity_check; SELECT COUNT(*) FROM cmd_jobs;"
```

**What a snapshot does not cover:** uploaded media and proxies (they live
in R2 with their own durability and the retention policy in TDR §2).

---

## 5. Monitoring

**`/command/ops`** is the operator's dashboard: pipeline timing (p50/p90 per
stage, turnaround), quality rates (radar match, unavailable, review
returns), media pipeline durations and failures, service health, and backup
status. Empty stats render as `—`, never as a zero score.

**Structured logs.** Every line is JSON: `{ts, level, event, env, ...}`.
Useful events: `http_request` (method, path, status, ms, role),
`api_started`, `media_job_failed`, `backup_complete`, `backup_failed`,
`worker_started`. On Render, filter by `event` in the log stream or point a
log drain at them without a shipper.

**Error tracking.** Set `SENTRY_DSN` and unhandled request errors,
rejections, uncaught exceptions, and media job failures forward
automatically with environment and release tags. Without a DSN nothing is
lost — errors still appear in the structured log.

**Alerts.** With `DM_ALERT_WEBHOOK_URL` set, the events that need a human
page immediately: permanent media-processing failure, backup failure, a
snapshot failing integrity, an API crash. Everything else is visible on
`/command/ops` and in the log. Sentry (`SENTRY_DSN`) remains optional and
additive.

**Customer email.** `/command/ops` → Service health → **Email test send**
(admin) sends one real message through the customer path and shows the
provider's response. Setup: create a Resend account, verify the sending
domain (`diamondmetrics.ai` DNS records Resend gives you), set
`RESEND_API_KEY` and `DM_EMAIL_FROM` (an address on that domain) in Render,
restart, then send a test to yourself. Until both variables are set, every
customer event records as `skipped` in-app and the ops page says exactly
which variable is missing. Failed sends now store the provider's error on
the notification row (`email_error`).

**What to watch during the pilot** (thresholds to revisit with real data):

| Signal | Where | Investigate when |
|---|---|---|
| Feeds needing attention | ops → Service health | Any non-zero value persists past one worker cycle |
| Media job failures | ops → Media pipeline | Any failure — retries are automatic up to 3 attempts |
| Last snapshot age | ops → Backups | Older than ~36 h |
| Radar match rate | ops → header stats | Drops below ~80 % — usually a roster or capture problem, not a parser one |
| Unavailable rate | ops → header stats | Above ~20 % — a capture-quality conversation with the customer |
| Turnaround p90 | ops → header stats | Trending toward the promised delivery window |
| Pending email | `/api/command/ops` | Non-zero with `RESEND_API_KEY` set means send failures |
| Operator alerts | ops → Service health | "not configured" before real orders — set the webhook |

---

## 6. Staging and the test path

Two layers keep testing off customer records:

1. **Synthetic jobs in production** — for workflow testing (radar queue,
   measurement, review, release, notifications). Tick **Synthetic / test
   job** when creating the job (single or bulk). It is labelled everywhere,
   customer notifications record as `suppressed_synthetic`, release runs
   end-to-end but writes nothing to games/stat_entries (no player-profile
   publication), and pipeline analytics exclude it. Existing jobs can be
   marked synthetic from the job page — and the flag is retroactive: marking
   a job synthetic removes anything it had already published (values and the
   empty game row) from the profile at once, unmarking it republishes what
   its published results say, and every API boot re-derives all jobs'
   published rollups (`published_rollups_reconciled` in the logs; per-job
   changes audited as `published_rollups_resynced`). Manually entered admin
   stats are never touched.
2. **A staging service** — for infrastructure testing (deploys, worker,
   storage, email provider, restores) where a synthetic flag is not enough.

Staging is a second Render service off the same repo with its own disk and
its own R2 prefix — it must never share the production database or bucket.
Spinning it up is a paid Render instance; the owner approves it.

1. Render → New Web Service → same repo, branch `main` (or a `staging`
   branch), start command `node server/index.js`.
2. Add a small persistent disk mounted at `/var/data`.
3. Environment: `DM_ENV=staging`, `DM_DB_PATH=/var/data/diamond-metrics.db`,
   `FFMPEG_PATH=ffmpeg`, `FFPROBE_PATH=ffprobe`, `DM_MEDIA_SECRET=<random>`,
   and either `DM_STORAGE=local` (cheapest — media on the staging disk) or
   `DM_STORAGE=r2` with a **separate staging bucket**.
4. Leave `RESEND_API_KEY` unset so staging never emails a real customer;
   notification events still record in-app and are visible on the job page.
5. Point a Vercel preview deployment at the staging API URL.

Backups default to on in staging too; set `DM_BACKUPS=0` if the noise or
storage isn't wanted. Set `DM_ORDERABLE_PACKAGES` there to preview packages
before they are orderable in production.

### Readiness checklist before the first real customer order

| Check | How | Status when written (2026-09-01) |
|---|---|---|
| Transactional email sends | ops → Email test send returns ✓ | **Not configured** — needs Resend key + verified domain |
| Operator alerts reach a human | set `DM_ALERT_WEBHOOK_URL`, force a test (retry a feed with a missing original) | **Not configured** — needs a Slack/Discord webhook |
| Backups run and restore | ops → Backups shows last snapshot < 36 h; **Verify latest snapshot** ✓ | Running nightly to R2; drill available |
| Media processing terminates | ops → Feeds needing attention = 0; §3.11 | In place |
| Test data isolated | every test job shows the Synthetic badge | In place; toggle at creation |
| Staging exists | second Render service per this section | **Not created** — owner decision (cost) |

---

## 7. Routine operations

**Bulk tournament jobs** — `/command/bulk`: pick the tournament, package,
and optionally the specific teams; **Preview** shows exactly what would be
created and what already exists; **Create** runs the whole batch in one
transaction. Re-running after the schedule fills in is safe — existing
(game, team) pairs are skipped.

**A feed is stuck.** Check `/command/ops` → Feeds needing attention, then
the job page: the feed row shows the error. Retry from the job page (the
retry is idempotent — it never creates a duplicate feed). Persistent
failures are usually ffmpeg/ffprobe paths or an unreadable source file.

**Metrics released by mistake.** Reopen the job from
`/command/jobs/:id/review` → **Reopen for correction**, fix the evidence,
re-approve, and release again. Superseded results stay in the history and
the published entry updates in place — it never duplicates.

**Rotating the R2 credentials.** Update the four `R2_*` variables and
redeploy. Playback URLs are signed at request time, so nothing needs
regenerating; in-flight uploads must be restarted.
