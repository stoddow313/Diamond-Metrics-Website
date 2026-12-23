import Database from 'better-sqlite3';
import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { REGISTRY_SEED, CAPTURE_PROFILE_SEED } from './commandLogic.js';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = process.env.DM_DB_PATH || path.join(__dirname, 'data', 'diamond-metrics.db');

import fs from 'node:fs';
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

// Player photo uploads live next to the database, so in production they sit
// on the same persistent disk and survive deploys.
export const UPLOADS_DIR = process.env.DM_UPLOADS_DIR || path.join(path.dirname(DB_PATH), 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

export const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS admins (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email         TEXT NOT NULL UNIQUE,
    name          TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    admin_id   INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS players (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    slug               TEXT NOT NULL UNIQUE,
    first_name         TEXT NOT NULL,
    last_name          TEXT NOT NULL,
    school             TEXT DEFAULT '',
    city               TEXT DEFAULT '',
    state              TEXT DEFAULT '',
    grad_year          INTEGER,
    primary_position   TEXT DEFAULT '',
    secondary_position TEXT DEFAULT '',
    height             TEXT DEFAULT '',
    weight_lbs         INTEGER,
    bats               TEXT DEFAULT '',
    throws             TEXT DEFAULT '',
    committed_to       TEXT DEFAULT '',
    college_projection TEXT DEFAULT '',
    overall_rating     INTEGER,
    photo_url          TEXT DEFAULT '',
    -- attribute ratings, 0-100
    attr_power         INTEGER,
    attr_contact       INTEGER,
    attr_speed         INTEGER,
    attr_arm           INTEGER,
    attr_defense       INTEGER,
    attr_athleticism   INTEGER,
    is_public          INTEGER NOT NULL DEFAULT 1,
    created_at         TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS games (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    player_id  INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    game_date  TEXT NOT NULL,            -- ISO date (YYYY-MM-DD)
    game_type  TEXT NOT NULL DEFAULT 'game',
    opponent   TEXT DEFAULT '',
    location   TEXT DEFAULT '',
    notes      TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_games_player ON games(player_id, game_date);

  -- Flexible per-game stat store: one row per (game, metric).
  CREATE TABLE IF NOT EXISTS stat_entries (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    game_id    INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    metric_key TEXT NOT NULL,
    value      REAL NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (game_id, metric_key)
  );
  CREATE INDEX IF NOT EXISTS idx_stats_metric ON stat_entries(metric_key);

  -- Player/parent account claiming: admin generates an invite link per player;
  -- the recipient claims it with an email + password and can then sign in to
  -- see that player's data in isolation.
  CREATE TABLE IF NOT EXISTS invites (
    token      TEXT PRIMARY KEY,
    player_id  INTEGER NOT NULL UNIQUE REFERENCES players(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    claimed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS player_users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    player_id     INTEGER NOT NULL UNIQUE REFERENCES players(id) ON DELETE CASCADE,
    email         TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS player_sessions (
    token          TEXT PRIMARY KEY,
    player_user_id INTEGER NOT NULL REFERENCES player_users(id) ON DELETE CASCADE,
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at     TEXT NOT NULL
  );

  -- Shared events: rating-engine comparisons link participants by event id,
  -- never by matching event-name text (requirements §8).
  CREATE TABLE IF NOT EXISTS events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    event_date TEXT NOT NULL,
    location   TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (name, event_date)
  );

  -- Calculated-rating snapshots: raw measurements stay in stat_entries;
  -- derived ratings live here with full provenance (requirements §10).
  CREATE TABLE IF NOT EXISTS player_ratings (
    player_id           INTEGER PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
    game_id             INTEGER,
    benchmark_group     TEXT,
    benchmark_source    TEXT,
    benchmark_version   TEXT,
    calculation_version TEXT,
    calculated_at       TEXT,
    payload             TEXT NOT NULL
  );

  -- ═══ Team & Tournament platform (docs/PLATFORM_ROADMAP.md, Phases 1–2) ═══
  -- Non-negotiables: dated roster membership (never a single team_id on
  -- players), event rosters override season rosters without mutating them,
  -- teams join tournaments through division-scoped entries, and history is
  -- archived rather than deleted.

  CREATE TABLE IF NOT EXISTS organizations (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    org_type   TEXT DEFAULT '',            -- school | club | academy | program
    city       TEXT DEFAULT '',
    state      TEXT DEFAULT '',
    logo_url   TEXT DEFAULT '',
    archived   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS teams (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    organization_id INTEGER NOT NULL REFERENCES organizations(id),
    name            TEXT NOT NULL,
    slug            TEXT NOT NULL UNIQUE,
    age_group       TEXT DEFAULT '',       -- e.g. 14U, 16U, Varsity
    level           TEXT DEFAULT '',       -- e.g. AAA, Gold, JV
    logo_url        TEXT DEFAULT '',
    active          INTEGER NOT NULL DEFAULT 1,
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS seasons (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    label      TEXT NOT NULL UNIQUE,       -- e.g. "2026 Summer"
    start_date TEXT NOT NULL,
    end_date   TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'active',  -- active | archived
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Dated player <-> team membership. Overlapping memberships are ALLOWED
  -- (club + school + guest scenarios); rows are archived, never deleted.
  CREATE TABLE IF NOT EXISTS roster_memberships (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    player_id  INTEGER NOT NULL REFERENCES players(id),
    team_id    INTEGER NOT NULL REFERENCES teams(id),
    season_id  INTEGER REFERENCES seasons(id),
    start_date TEXT NOT NULL,
    end_date   TEXT,                       -- null = open-ended
    jersey     TEXT DEFAULT '',
    positions  TEXT DEFAULT '',
    roster_role TEXT NOT NULL DEFAULT 'player',  -- player | captain | ...
    status     TEXT NOT NULL DEFAULT 'active',   -- active | archived
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_memberships_player ON roster_memberships(player_id, status);
  CREATE INDEX IF NOT EXISTS idx_memberships_team ON roster_memberships(team_id, status);

  CREATE TABLE IF NOT EXISTS tournaments (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    slug       TEXT NOT NULL UNIQUE,
    start_date TEXT NOT NULL,
    end_date   TEXT NOT NULL,
    location   TEXT DEFAULT '',
    organizer  TEXT DEFAULT '',
    logo_url   TEXT DEFAULT '',
    visibility TEXT NOT NULL DEFAULT 'private',  -- private | public
    published  INTEGER NOT NULL DEFAULT 0,
    archived   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS divisions (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    name          TEXT NOT NULL,
    age_group     TEXT DEFAULT '',
    level         TEXT DEFAULT ''
  );

  -- Team <-> tournament/division participation record.
  CREATE TABLE IF NOT EXISTS tournament_entries (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    division_id   INTEGER NOT NULL REFERENCES divisions(id),
    team_id       INTEGER NOT NULL REFERENCES teams(id),
    seed          INTEGER,
    pool          TEXT DEFAULT '',
    placement     TEXT DEFAULT '',
    wins          INTEGER,
    losses        INTEGER,
    status        TEXT NOT NULL DEFAULT 'active',  -- active | withdrawn | archived
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (division_id, team_id)
  );

  -- Who actually represented an entry at the event. Overrides the season
  -- roster; guest players never join the permanent roster.
  CREATE TABLE IF NOT EXISTS event_rosters (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_id  INTEGER NOT NULL REFERENCES tournament_entries(id) ON DELETE CASCADE,
    player_id INTEGER NOT NULL REFERENCES players(id),
    is_guest  INTEGER NOT NULL DEFAULT 0,
    jersey    TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (entry_id, player_id)
  );

  -- Shared game record between two entries. Distinct from the per-player
  -- \`games\` table, which remains the player's performance context and can
  -- point here via games.tournament_game_id.
  CREATE TABLE IF NOT EXISTS tournament_games (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    division_id   INTEGER NOT NULL REFERENCES divisions(id),
    home_entry_id INTEGER NOT NULL REFERENCES tournament_entries(id),
    away_entry_id INTEGER NOT NULL REFERENCES tournament_entries(id),
    game_date     TEXT NOT NULL,
    game_time     TEXT DEFAULT '',
    field         TEXT DEFAULT '',
    home_score    INTEGER,
    away_score    INTEGER,
    status        TEXT NOT NULL DEFAULT 'scheduled',  -- scheduled | final | canceled
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_tgames_tournament ON tournament_games(tournament_id, game_date);

  -- Strongest evidence a player took part in a specific shared game.
  CREATE TABLE IF NOT EXISTS player_game_appearances (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_game_id INTEGER NOT NULL REFERENCES tournament_games(id) ON DELETE CASCADE,
    player_id          INTEGER NOT NULL REFERENCES players(id),
    entry_id           INTEGER NOT NULL REFERENCES tournament_entries(id),
    starter            INTEGER NOT NULL DEFAULT 0,
    position           TEXT DEFAULT '',
    lineup_slot        INTEGER,
    UNIQUE (tournament_game_id, player_id)
  );

  -- Future coach/director access assignments (accounts claim these by email,
  -- same pattern as player invites — wired up in the connected-views phase).
  CREATE TABLE IF NOT EXISTS team_users (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    email   TEXT NOT NULL,
    role    TEXT NOT NULL DEFAULT 'coach',
    UNIQUE (team_id, email)
  );

  CREATE TABLE IF NOT EXISTS tournament_users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    email         TEXT NOT NULL,
    role          TEXT NOT NULL DEFAULT 'director',
    UNIQUE (tournament_id, email)
  );

  -- Coach/director accounts (staff). Assignments live in team_users /
  -- tournament_users keyed by email; a staff account claims that email via
  -- an invite, mirroring the player invite-claim flow. One account can be a
  -- coach on some teams and a director on some tournaments simultaneously.
  CREATE TABLE IF NOT EXISTS staff_users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email         TEXT NOT NULL UNIQUE,
    name          TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS staff_sessions (
    token         TEXT PRIMARY KEY,
    staff_user_id INTEGER NOT NULL REFERENCES staff_users(id) ON DELETE CASCADE,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at    TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS staff_invites (
    token      TEXT PRIMARY KEY,
    email      TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    claimed_at TEXT
  );

  -- Server-side import audit trail (requirements §8): every preview/apply is
  -- recorded with uploader, source file, and result counts.
  CREATE TABLE IF NOT EXISTS import_audits (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    kind           TEXT NOT NULL,
    filename       TEXT DEFAULT '',
    uploader_email TEXT NOT NULL,
    dry_run        INTEGER NOT NULL DEFAULT 0,
    created_count  INTEGER NOT NULL DEFAULT 0,
    updated_count  INTEGER NOT NULL DEFAULT 0,
    skipped_count  INTEGER NOT NULL DEFAULT 0,
    error_count    INTEGER NOT NULL DEFAULT 0,
    report         TEXT DEFAULT '[]',
    created_at     TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Additive column migrations (SQLite has no ADD COLUMN IF NOT EXISTS).
function addColumnIfMissing(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}
addColumnIfMissing('players', 'date_of_birth', 'date_of_birth TEXT');
addColumnIfMissing('games', 'event_id', 'event_id INTEGER REFERENCES events(id)');
// Per-player performance context can point at the shared tournament game.
addColumnIfMissing('games', 'tournament_game_id', 'tournament_game_id INTEGER REFERENCES tournament_games(id)');
// Team dashboards are private (§9) unless an admin opens one to everyone — a demo or marketing team.
addColumnIfMissing('teams', 'public_dashboard', 'public_dashboard INTEGER NOT NULL DEFAULT 0');
// Admin exclusion of invalid/duplicate observations without deleting them.
addColumnIfMissing('stat_entries', 'excluded', 'excluded INTEGER NOT NULL DEFAULT 0');
// Command metric-release adapter provenance (Phase 4.2 / Command M1+):
addColumnIfMissing('stat_entries', 'method', 'method TEXT');
addColumnIfMissing('stat_entries', 'metric_result_id', 'metric_result_id INTEGER');
// The adapter creates at most one game per player per Command job.
addColumnIfMissing('games', 'command_job_id', 'command_job_id INTEGER REFERENCES cmd_jobs(id)');
// Internal roles: admin (full), analyst (Command workspace), reviewer (QA+publish).
addColumnIfMissing('admins', 'role', "role TEXT NOT NULL DEFAULT 'admin'");
// External/source ids so re-imports are idempotent and never duplicate
// players, teams, games, or events (requirements §3/§8).
for (const table of ['players', 'organizations', 'teams', 'tournaments', 'tournament_games']) {
  addColumnIfMissing(table, 'external_id', 'external_id TEXT');
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${table}_external ON ${table}(external_id) WHERE external_id IS NOT NULL`);
}

// One-time backfill: link existing pro_day games to shared events using the
// legacy (date, name) grouping, so historical data joins the id-based model.
{
  const orphans = db.prepare(
    `SELECT id, game_date, TRIM(opponent) AS name, location FROM games
     WHERE game_type = 'pro_day' AND event_id IS NULL`
  ).all();
  const findEvent = db.prepare('SELECT id FROM events WHERE LOWER(name) = LOWER(?) AND event_date = ?');
  const makeEvent = db.prepare('INSERT INTO events (name, event_date, location) VALUES (?, ?, ?)');
  const linkGame = db.prepare('UPDATE games SET event_id = ? WHERE id = ?');
  for (const g of orphans) {
    const name = g.name || 'Pro Day';
    const existing = findEvent.get(name, g.game_date);
    const eventId = existing ? existing.id : makeEvent.run(name, g.game_date, g.location || '').lastInsertRowid;
    linkGame.run(eventId, g.id);
  }
  if (orphans.length) console.log(`[db] Linked ${orphans.length} pro day game(s) to shared events`);
}

// ── Password hashing (scrypt, no native deps beyond node:crypto) ────────
// ── Field Live (M7): live streams beside the existing footage pipeline ──────
// Kept in this file with the rest of the schema. Additive only: these tables are
// created on boot and nothing else references them, so the feature can be turned
// off without touching data.
db.exec(`
  CREATE TABLE IF NOT EXISTS cmd_live_streams (
    id               TEXT PRIMARY KEY,
    job_id           TEXT NOT NULL,
    label            TEXT,
    path             TEXT NOT NULL UNIQUE,
    stream_key       TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'created',
    consent          TEXT NOT NULL DEFAULT 'team',
    created_at       TEXT NOT NULL,
    started_at       TEXT,
    ended_at         TEXT,
    recording_prefix TEXT
  );

  -- The relay's own timestamps. Availability and reconnect time are computed
  -- from these, so this is evidence rather than bookkeeping.
  CREATE TABLE IF NOT EXISTS cmd_live_events (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    stream_id TEXT NOT NULL REFERENCES cmd_live_streams(id) ON DELETE CASCADE,
    kind      TEXT NOT NULL,
    at        TEXT NOT NULL,
    detail    TEXT,
    source    TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_live_events_stream ON cmd_live_events (stream_id, id);

  -- The 10-second operator overlay log from the phone.
  CREATE TABLE IF NOT EXISTS cmd_live_samples (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    stream_id TEXT NOT NULL REFERENCES cmd_live_streams(id) ON DELETE CASCADE,
    at        TEXT NOT NULL,
    payload   TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_live_samples_stream ON cmd_live_samples (stream_id, id);

  -- The HD master, uploaded from the phone after the game by presigned part.
  -- Distinct from the relay's live copy: two recordings of the same event.
  CREATE TABLE IF NOT EXISTS cmd_live_masters (
    id           TEXT PRIMARY KEY,
    stream_id    TEXT NOT NULL REFERENCES cmd_live_streams(id) ON DELETE CASCADE,
    filename     TEXT NOT NULL,
    bytes        INTEGER NOT NULL,
    part_size    INTEGER NOT NULL,
    parts_total  INTEGER NOT NULL,
    status       TEXT NOT NULL DEFAULT 'uploading',
    created_at   TEXT NOT NULL,
    completed_at TEXT,
    storage_key  TEXT NOT NULL,
    upload_id    TEXT,
    expected_fps REAL
  );
  CREATE INDEX IF NOT EXISTS idx_live_masters_stream ON cmd_live_masters (stream_id, created_at);
`);

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const candidate = scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

// ═══ Diamond Metrics Command (internal analyst platform) ═════════════════
// Shared-foundation rule: Command references existing organizations, teams,
// rosters, tournaments, tournament_games, and players. It never duplicates
// them. Approved results publish through the metric-release adapter into the
// existing stat_entries path. docs/COMMAND_TDR.md is the decision record.
db.exec(`
  CREATE TABLE IF NOT EXISTS sports (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    key  TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS rulesets (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    sport_id  INTEGER NOT NULL REFERENCES sports(id),
    key       TEXT NOT NULL UNIQUE,
    name      TEXT NOT NULL,
    config    TEXT NOT NULL DEFAULT '{}'      -- innings, time/run rules, tiebreaker
  );

  -- Sellable/production metric registry (appendix recipes). Distinct from the
  -- display catalog: a registry row knows its recipe, capture tier, and which
  -- public metric keys it publishes to.
  CREATE TABLE IF NOT EXISTS cmd_metric_registry (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    metric_code        TEXT NOT NULL UNIQUE,      -- e.g. pitch_velocity_radar
    label              TEXT NOT NULL,
    category           TEXT NOT NULL,             -- rookie | pitching | hitting | fielding | athleticism | game_context
    availability_tier  TEXT NOT NULL,             -- A | B | C | D | X (appendix)
    recipe_version     TEXT NOT NULL,
    unit               TEXT DEFAULT '',
    decimals           INTEGER NOT NULL DEFAULT 2,
    method             TEXT NOT NULL,             -- radar_verified | frame_timed | video_estimated | manual | scorebook_derived
    publishes_to       TEXT NOT NULL DEFAULT '[]',-- JSON array of public metricCatalog keys
    capture_requirements TEXT NOT NULL DEFAULT '',
    dependencies       TEXT NOT NULL DEFAULT '[]',
    sellable           INTEGER NOT NULL DEFAULT 1,
    active             INTEGER NOT NULL DEFAULT 0,-- activated per delivery phase
    created_at         TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Orders select the metric modules for a job (package or custom).
  CREATE TABLE IF NOT EXISTS cmd_orders (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    package_key TEXT NOT NULL,                  -- rookie | rookie_plus | pro | custom
    label       TEXT DEFAULT '',
    notes       TEXT DEFAULT '',
    created_by  INTEGER REFERENCES admins(id),
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS cmd_metric_requirements (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id            INTEGER NOT NULL REFERENCES cmd_orders(id) ON DELETE CASCADE,
    metric_code         TEXT NOT NULL REFERENCES cmd_metric_registry(metric_code),
    priority            INTEGER NOT NULL DEFAULT 100,
    capture_requirement TEXT DEFAULT '',
    enabled             INTEGER NOT NULL DEFAULT 1,
    UNIQUE (order_id, metric_code)
  );

  -- The analyst job: one game/event to produce. Metric release and game
  -- record advance independently (two-release model).
  CREATE TABLE IF NOT EXISTS cmd_jobs (
    id                    INTEGER PRIMARY KEY AUTOINCREMENT,
    sport_id              INTEGER NOT NULL REFERENCES sports(id),
    ruleset_id            INTEGER REFERENCES rulesets(id),
    team_id               INTEGER NOT NULL REFERENCES teams(id),
    opponent_label        TEXT DEFAULT '',
    tournament_id         INTEGER REFERENCES tournaments(id),
    tournament_game_id    INTEGER REFERENCES tournament_games(id),
    event_label           TEXT DEFAULT '',
    game_date             TEXT NOT NULL,
    game_type             TEXT NOT NULL DEFAULT 'game',   -- game | pro_day
    order_id              INTEGER NOT NULL REFERENCES cmd_orders(id),
    assigned_to           INTEGER REFERENCES admins(id),
    due_date              TEXT,
    metric_release_status TEXT NOT NULL DEFAULT 'not_started',
    game_record_status    TEXT NOT NULL DEFAULT 'pending',
    blocker_reason        TEXT DEFAULT '',
    created_by            INTEGER REFERENCES admins(id),
    created_at            TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at            TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_cmd_jobs_status ON cmd_jobs(metric_release_status, assigned_to);

  -- Order/job-level consent snapshot (auditable; legal language pending).
  CREATE TABLE IF NOT EXISTS cmd_consent (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id        INTEGER NOT NULL REFERENCES cmd_jobs(id) ON DELETE CASCADE,
    media_consent INTEGER NOT NULL DEFAULT 0,
    sharing_scope TEXT NOT NULL DEFAULT 'internal',   -- internal | customer | public
    recorded_by   INTEGER REFERENCES admins(id),
    recorded_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Reusable capture profiles (expected eligible metrics + standard metadata).
  CREATE TABLE IF NOT EXISTS cmd_capture_profiles (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    key              TEXT NOT NULL UNIQUE,
    label            TEXT NOT NULL,
    expected_metrics TEXT NOT NULL DEFAULT '[]',
    notes            TEXT DEFAULT ''
  );

  -- Append-only audit trail for every Command state change.
  CREATE TABLE IF NOT EXISTS cmd_review_actions (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    target_table TEXT NOT NULL,
    target_id    INTEGER NOT NULL,
    actor_id     INTEGER REFERENCES admins(id),
    action       TEXT NOT NULL,               -- created | assigned | status_changed | requirement_toggled | blocked | note
    note         TEXT DEFAULT '',
    prev_state   TEXT DEFAULT '',
    new_state    TEXT DEFAULT '',
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_cmd_audit_target ON cmd_review_actions(target_table, target_id);

  -- Auditable customer/internal notification events (owner directive: in
  -- Phase 1). Email dispatch rides the adapter; event rows are the audit.
  CREATE TABLE IF NOT EXISTS cmd_notifications (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id       INTEGER NOT NULL REFERENCES cmd_jobs(id) ON DELETE CASCADE,
    event_key    TEXT NOT NULL,          -- footage_received | review_started | metrics_ready | full_review_pending | full_review_complete | paid_metric_unavailable
    audience     TEXT NOT NULL DEFAULT 'customer',   -- customer | internal
    payload      TEXT NOT NULL DEFAULT '{}',
    email_status TEXT NOT NULL DEFAULT 'skipped',    -- skipped | queued | sent | failed
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_cmd_notifications_job ON cmd_notifications(job_id, created_at);

  -- Game-record sources (GameChanger scorecard import, live internal entry,
  -- postgame manual score). Non-blocking for Rookie; raw import preserved
  -- for later validation and box-score completion.
  -- Video feeds: one row per independent camera source on a job. Multiple
  -- unaligned feeds allowed; original metadata retained; VFR flagged.
  CREATE TABLE IF NOT EXISTS cmd_video_feeds (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id         INTEGER NOT NULL REFERENCES cmd_jobs(id) ON DELETE CASCADE,
    label          TEXT NOT NULL DEFAULT 'Behind Home',
    capture_profile_key TEXT DEFAULT '',
    storage_key    TEXT NOT NULL,            -- original object key
    original_name  TEXT DEFAULT '',
    size_bytes     INTEGER,
    content_hash   TEXT DEFAULT '',          -- idempotency: same hash+size = same feed
    status         TEXT NOT NULL DEFAULT 'uploading',  -- uploading | uploaded | queued | processing | ready | failed | retrying
    error          TEXT DEFAULT '',
    duration_s     REAL,
    codec          TEXT DEFAULT '',
    width          INTEGER, height INTEGER, rotation INTEGER DEFAULT 0,
    nominal_fps    REAL, effective_fps REAL,
    vfr            INTEGER NOT NULL DEFAULT 0,
    manual_offset_s REAL DEFAULT 0,
    recording_notes TEXT DEFAULT '',
    quality_notes  TEXT DEFAULT '',
    created_by     INTEGER REFERENCES admins(id),
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_cmd_feeds_job ON cmd_video_feeds(job_id);

  CREATE TABLE IF NOT EXISTS cmd_media_renditions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    feed_id     INTEGER NOT NULL REFERENCES cmd_video_feeds(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL,               -- proxy | thumbnails | clip
    storage_key TEXT NOT NULL,
    fps         REAL, width INTEGER, height INTEGER, duration_s REAL,
    params      TEXT NOT NULL DEFAULT '{}',  -- clip bounds / encode settings
    status      TEXT NOT NULL DEFAULT 'ready',
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Background work queue for the media worker (probe | proxy | clip).
  CREATE TABLE IF NOT EXISTS cmd_media_jobs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    feed_id     INTEGER NOT NULL REFERENCES cmd_video_feeds(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL,
    params_hash TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'queued',  -- queued | running | done | failed
    attempts    INTEGER NOT NULL DEFAULT 0,
    error       TEXT DEFAULT '',
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (feed_id, kind, params_hash)
  );
  CREATE INDEX IF NOT EXISTS idx_cmd_media_jobs_status ON cmd_media_jobs(status, id);

  -- Radar imports: one row per uploaded CSV (raw preserved, idempotent by
  -- file hash per job). Readings reference their batch for provenance.
  CREATE TABLE IF NOT EXISTS cmd_radar_imports (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id     INTEGER NOT NULL REFERENCES cmd_jobs(id) ON DELETE CASCADE,
    filename   TEXT NOT NULL,
    file_hash  TEXT NOT NULL,
    raw_content TEXT NOT NULL,
    row_count  INTEGER NOT NULL DEFAULT 0,
    created_by INTEGER REFERENCES admins(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (job_id, file_hash)
  );

  -- Radar readings: immutable source rows (velocity/timestamp/raw never
  -- change). Analyst decisions — player, pitch/exit, pitch type, status —
  -- layer on top and are audited. matched + player → draft metric result.
  CREATE TABLE IF NOT EXISTS cmd_radar_readings (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id           INTEGER NOT NULL REFERENCES cmd_jobs(id) ON DELETE CASCADE,
    source           TEXT NOT NULL,                 -- csv_import | manual
    import_id        INTEGER REFERENCES cmd_radar_imports(id),
    row_index        INTEGER,
    velocity         REAL,                          -- null when the row didn't parse
    unit             TEXT NOT NULL DEFAULT 'mph',
    source_timestamp TEXT DEFAULT '',
    raw_row          TEXT DEFAULT '',
    player_id        INTEGER REFERENCES players(id),
    pitch_or_exit    TEXT NOT NULL DEFAULT 'unknown',   -- pitch | exit | unknown
    pitch_type       TEXT NOT NULL DEFAULT 'unknown',   -- fastball | curveball | slider | changeup | other | unknown
    context          TEXT DEFAULT '',
    note             TEXT DEFAULT '',
    status           TEXT NOT NULL DEFAULT 'unmatched', -- unmatched | matched | invalid
    confirmed_by     INTEGER REFERENCES admins(id),
    confirmed_at     TEXT,
    created_by       INTEGER REFERENCES admins(id),
    created_at       TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_cmd_radar_job ON cmd_radar_readings(job_id, status);

  -- Evidence provenance is permanent. What the radar device recorded — the
  -- import it came from, the row, the timestamp, the velocity, the raw
  -- line — can never be rewritten by any code path; analyst decisions live
  -- in the other columns and in cmd_review_actions.
  CREATE TRIGGER IF NOT EXISTS trg_radar_reading_source_immutable
  BEFORE UPDATE ON cmd_radar_readings
  WHEN NEW.source IS NOT OLD.source OR NEW.import_id IS NOT OLD.import_id OR NEW.row_index IS NOT OLD.row_index
    OR NEW.velocity IS NOT OLD.velocity OR NEW.unit IS NOT OLD.unit OR NEW.source_timestamp IS NOT OLD.source_timestamp
    OR NEW.raw_row IS NOT OLD.raw_row OR NEW.created_by IS NOT OLD.created_by OR NEW.created_at IS NOT OLD.created_at
  BEGIN
    SELECT RAISE(ABORT, 'radar reading source fields are immutable — record analyst decisions in status/player/note');
  END;

  -- Atomic metric results: every individual reading/attempt with evidence
  -- (TDR §5a). The M5 release adapter rolls approved results up into the
  -- existing stat_entries path; unavailable stays unavailable with a reason.
  CREATE TABLE IF NOT EXISTS cmd_metric_results (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id              INTEGER NOT NULL REFERENCES cmd_jobs(id) ON DELETE CASCADE,
    metric_code         TEXT NOT NULL REFERENCES cmd_metric_registry(metric_code),
    player_id           INTEGER NOT NULL REFERENCES players(id),
    value               REAL,
    unit                TEXT DEFAULT '',
    method              TEXT NOT NULL,
    status              TEXT NOT NULL DEFAULT 'draft',   -- draft | ready_for_review | approved | published | unavailable
    unavailable_reason  TEXT DEFAULT '',
    evidence_kind       TEXT NOT NULL,                   -- radar_reading | measurement | manual
    evidence_id         INTEGER,
    calculation_version TEXT NOT NULL DEFAULT '',
    superseded_by       INTEGER,
    created_by          INTEGER REFERENCES admins(id),
    created_at          TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_cmd_results_job ON cmd_metric_results(job_id, metric_code, player_id, status);

  -- Ordered event spine (TDR §1). Phase 1 uses running_attempt events;
  -- Phase 2 scorekeeping adds pitch/PA/play types to the SAME table so the
  -- Rookie workflow never becomes a dead-end schema.
  CREATE TABLE IF NOT EXISTS cmd_events (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id           INTEGER NOT NULL REFERENCES cmd_jobs(id) ON DELETE CASCADE,
    sequence         INTEGER NOT NULL DEFAULT 0,
    event_type       TEXT NOT NULL,              -- running_attempt (Phase 1) | pitch | plate_appearance | play … (Phase 2)
    parent_event_id  INTEGER REFERENCES cmd_events(id),
    player_id        INTEGER REFERENCES players(id),
    payload          TEXT NOT NULL DEFAULT '{}', -- typed per event_type (attempt_type, bases, outcome…)
    selected_feed_id INTEGER REFERENCES cmd_video_feeds(id),
    timecode_s       REAL,
    clip_start_s     REAL, clip_end_s REAL,
    status           TEXT NOT NULL DEFAULT 'active',   -- active | superseded
    superseded_by    INTEGER,
    created_by       INTEGER REFERENCES admins(id),
    created_at       TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_cmd_events_job ON cmd_events(job_id, event_type, status);

  -- Frame measurements: the Kinovea replacement. The system does the
  -- arithmetic; the analyst only marks frames. FPS always comes from the
  -- measured rendition (never nominal source FPS).
  CREATE TABLE IF NOT EXISTS cmd_measurements (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id           INTEGER NOT NULL REFERENCES cmd_events(id) ON DELETE CASCADE,
    measurement_type   TEXT NOT NULL DEFAULT 'elapsed_time',
    rendition_id       INTEGER REFERENCES cmd_media_renditions(id),
    start_frame        INTEGER,
    end_frame          INTEGER,
    fps_used           REAL,
    elapsed_s          REAL,
    formula_version    TEXT NOT NULL DEFAULT '',
    validity           TEXT NOT NULL DEFAULT 'valid',   -- valid | unavailable
    unavailable_reason TEXT DEFAULT '',
    note               TEXT DEFAULT '',
    created_by         INTEGER REFERENCES admins(id),
    created_at         TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_cmd_measurements_event ON cmd_measurements(event_id);

  CREATE TABLE IF NOT EXISTS cmd_game_record_sources (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id            INTEGER NOT NULL REFERENCES cmd_jobs(id) ON DELETE CASCADE,
    source_kind       TEXT NOT NULL,     -- gamechanger_export | live_internal | postgame_manual
    label             TEXT DEFAULT '',
    storage_key       TEXT DEFAULT '',   -- raw file reference once media storage lands (M2)
    raw_import        TEXT DEFAULT '',   -- raw parsed payload when supplied inline
    validation_status TEXT NOT NULL DEFAULT 'pending_validation',  -- pending_validation | validating | validated | rejected
    note              TEXT DEFAULT '',
    created_by        INTEGER REFERENCES admins(id),
    created_at        TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
addColumnIfMissing('cmd_orders', 'contact_email', 'contact_email TEXT DEFAULT \'\'');
// Synthetic pipeline-test orders. Marked jobs never emit a customer
// notification and are labelled everywhere they appear, so internal test
// traffic can never be mistaken for — or billed as — a real order.
addColumnIfMissing('cmd_orders', 'synthetic', 'synthetic INTEGER NOT NULL DEFAULT 0');

// Explicit, audited exceptions to a metric's capture requirements. An
// override is the only way a blocked metric proceeds, and it names who
// decided and why.
db.exec(`
  CREATE TABLE IF NOT EXISTS cmd_capture_overrides (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id      INTEGER NOT NULL REFERENCES cmd_jobs(id) ON DELETE CASCADE,
    metric_code TEXT NOT NULL REFERENCES cmd_metric_registry(metric_code),
    note        TEXT NOT NULL DEFAULT '',
    actor_id    INTEGER REFERENCES admins(id),
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (job_id, metric_code)
  );
`);

// ── Command M6: operations (backups + media job timing) ─────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS ops_backups (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    storage_key TEXT NOT NULL,
    bytes       INTEGER NOT NULL DEFAULT 0,
    status      TEXT NOT NULL DEFAULT 'ok',      -- ok | failed
    mode        TEXT NOT NULL DEFAULT '',        -- r2 | local
    error       TEXT DEFAULT '',
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
// Stage timing for pipeline telemetry: queue wait vs processing time.
// In-flight multipart session (M-upload hardening): persisting the R2
// uploadId is what makes a resumed transfer able to skip finished parts.
addColumnIfMissing('cmd_video_feeds', 'upload_id', 'upload_id TEXT');
addColumnIfMissing('cmd_media_jobs', 'started_at', 'started_at TEXT');
addColumnIfMissing('cmd_media_jobs', 'finished_at', 'finished_at TEXT');
// Liveness + ownership for running media jobs: the encoder's last progress
// report (the stall sweep reads it), how far along it is, and a per-claim
// token so a retried job's outcome cannot be overwritten by the run it
// replaced.
addColumnIfMissing('cmd_media_jobs', 'heartbeat_at', 'heartbeat_at TEXT');
addColumnIfMissing('cmd_media_jobs', 'progress_pct', 'progress_pct REAL');
addColumnIfMissing('cmd_media_jobs', 'progress_s', 'progress_s REAL');
addColumnIfMissing('cmd_media_jobs', 'claim_token', 'claim_token TEXT');
// Provider response for a failed customer email, so "failed" is diagnosable.
addColumnIfMissing('cmd_notifications', 'email_error', "email_error TEXT DEFAULT ''");
// One raw reading/measurement ↔ one derived result per metric. A withdrawn
// result remembers the status it held so restoring the same evidence to the
// same player revives that row (a published value returns to the profile)
// instead of creating a second result.
addColumnIfMissing('cmd_metric_results', 'restore_status', 'restore_status TEXT');
// Game-record sources carry their validation report and the analyst's row
// resolutions; scorebook-derived stat entries point back at their source.
addColumnIfMissing('cmd_game_record_sources', 'parsed_report', 'parsed_report TEXT');
addColumnIfMissing('cmd_game_record_sources', 'resolutions', 'resolutions TEXT');
addColumnIfMissing('cmd_game_record_sources', 'validated_at', 'validated_at TEXT');
addColumnIfMissing('stat_entries', 'game_record_source_id', 'game_record_source_id INTEGER');
// Scheduled regulation length for the game (innings). Set at job setup; the
// scorebook will not accept a 'regulation' final before it is reached.
addColumnIfMissing('cmd_jobs', 'regulation_innings', 'regulation_innings INTEGER NOT NULL DEFAULT 7');
// Job-scoped guest / unknown-player placeholders (roadmap §4.2). The player
// row is real but never public; the link says which job it stands in for.
db.exec(`
  CREATE TABLE IF NOT EXISTS cmd_job_guests (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id     INTEGER NOT NULL REFERENCES cmd_jobs(id) ON DELETE CASCADE,
    player_id  INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    jersey     TEXT DEFAULT '',
    label      TEXT DEFAULT '',
    created_by INTEGER REFERENCES admins(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (job_id, player_id)
  );
`);
// Guard the invariant at the database for live rows. Legacy supersede
// chains (superseded_by set) and withdrawn rows are exempt; if a pre-existing
// duplicate ever blocks the index it must not take the API down — the
// application logic enforces the rule regardless.
try {
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_cmd_results_one_live_per_evidence
             ON cmd_metric_results(evidence_kind, evidence_id, metric_code)
             WHERE superseded_by IS NULL AND status != 'withdrawn' AND evidence_id IS NOT NULL`);
} catch (err) {
  console.error(JSON.stringify({ level: 'warn', event: 'results_unique_index_skipped', message: String(err?.message || err) }));
}

db.exec('CREATE INDEX IF NOT EXISTS idx_cmd_events_job_seq ON cmd_events(job_id, sequence)');

// Innings pitched used to publish as thirds notation (4.2); the appendix wants
// outs. Convert once — the profile shows thirds again from the outs.
{
  const rows = db.prepare("SELECT s.id, s.game_id, s.value, s.method, s.metric_result_id, s.game_record_source_id FROM stat_entries s WHERE s.metric_key = 'bs_ip'").all();
  if (rows.length) {
    const toOuts = ip => { const whole = Math.floor(ip); const frac = Math.round((ip - whole) * 10); return whole * 3 + Math.min(Math.max(frac, 0), 2); };
    const up = db.prepare(`INSERT INTO stat_entries (game_id, metric_key, value, method, metric_result_id, game_record_source_id) VALUES (?, 'bs_outs', ?, ?, ?, ?)
                           ON CONFLICT (game_id, metric_key) DO UPDATE SET value = excluded.value, method = excluded.method, game_record_source_id = excluded.game_record_source_id`);
    const del = db.prepare('DELETE FROM stat_entries WHERE id = ?');
    db.transaction(() => { for (const r of rows) { up.run(r.game_id, toOuts(r.value), r.method, r.metric_result_id ?? null, r.game_record_source_id ?? null); del.run(r.id); } })();
    console.error(JSON.stringify({ level: 'info', event: 'stat_entries_ip_to_outs', rows: rows.length }));
  }
}

// The game itself, published with the game record (score, line score, team
// totals); one row per job, rewritten on every release.
db.exec(`
  CREATE TABLE IF NOT EXISTS cmd_game_results (
    job_id       INTEGER PRIMARY KEY REFERENCES cmd_jobs(id) ON DELETE CASCADE,
    source_id    INTEGER,
    us_runs      INTEGER NOT NULL,
    them_runs    INTEGER NOT NULL,
    winner       TEXT NOT NULL,
    final_reason TEXT DEFAULT '',
    line_score   TEXT NOT NULL DEFAULT '{}',
    team         TEXT NOT NULL DEFAULT '{}',
    released_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// ═══ Customer footage intake (CRM-lite) ═════════════════════════════════
// The website's front door into Command (docs/COMMAND_TDR.md §8). Customers —
// parents and guardians, coaches, directors, adult athletes — sign in, describe
// the game, accept versioned rights terms and upload footage. Fulfillment staff
// resolve identity and create or link the Command job; from there the existing
// order → job → feed → release path takes over. Nothing here is a second source
// of truth: players, teams, jobs and feeds stay the authoritative records, and
// these tables hold only what the intake itself owns (who asked, what they
// attested, what they sent, and every decision made about it).
db.exec(`
  -- The contact account (doc §8 "Contact account"). One login covers every
  -- athlete and team the person is linked to. A coach or player who already
  -- has a staff/player login is linked here by email (password_hash NULL) so
  -- they submit under the same identity instead of a second account.
  CREATE TABLE IF NOT EXISTS customer_accounts (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    email             TEXT NOT NULL UNIQUE,            -- normalized: trimmed, lowercase
    email_verified_at TEXT,
    verified_via      TEXT NOT NULL DEFAULT '',        -- email_link | staff
    password_hash     TEXT,
    first_name        TEXT NOT NULL DEFAULT '',
    last_name         TEXT NOT NULL DEFAULT '',
    phone             TEXT NOT NULL DEFAULT '',        -- as entered
    phone_normalized  TEXT NOT NULL DEFAULT '',        -- digits with country code, duplicate detection only
    role              TEXT NOT NULL DEFAULT 'parent',  -- parent | guardian | coach | team_rep | director | athlete
    preferred_contact TEXT NOT NULL DEFAULT 'email',   -- email | text | phone
    organization      TEXT NOT NULL DEFAULT '',
    status            TEXT NOT NULL DEFAULT 'active',  -- active | suspended | closed
    is_test           INTEGER NOT NULL DEFAULT 0,      -- internal test account: every submission is synthetic
    staff_user_id     INTEGER REFERENCES staff_users(id) ON DELETE SET NULL,
    player_user_id    INTEGER REFERENCES player_users(id) ON DELETE SET NULL,
    created_at        TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_customer_phone ON customer_accounts(phone_normalized);

  CREATE TABLE IF NOT EXISTS customer_sessions (
    token      TEXT PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES customer_accounts(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL
  );

  -- Single-use email verification and password-reset links. Only a hash of
  -- the token is stored, so a database snapshot cannot be replayed.
  CREATE TABLE IF NOT EXISTS customer_tokens (
    token_hash TEXT PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES customer_accounts(id) ON DELETE CASCADE,
    purpose    TEXT NOT NULL,                          -- verify_email | reset_password
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    used_at    TEXT
  );

  -- Staff-verified relationships. A parent sees "my athletes" only from rows
  -- staff confirmed; there is no customer-side player search (minors).
  CREATE TABLE IF NOT EXISTS customer_athletes (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id           INTEGER NOT NULL REFERENCES customer_accounts(id) ON DELETE CASCADE,
    player_id            INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    relationship         TEXT NOT NULL,                -- parent | guardian | self
    verified_by          INTEGER REFERENCES admins(id),
    verified_at          TEXT NOT NULL DEFAULT (datetime('now')),
    source_submission_id INTEGER,
    UNIQUE (account_id, player_id)
  );

  -- Coaches and directors are linked to teams, never to athlete ownership.
  CREATE TABLE IF NOT EXISTS customer_team_links (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id           INTEGER NOT NULL REFERENCES customer_accounts(id) ON DELETE CASCADE,
    team_id              INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    relationship         TEXT NOT NULL,                -- coach | team_rep | director | parent
    verified_by          INTEGER REFERENCES admins(id),
    verified_at          TEXT NOT NULL DEFAULT (datetime('now')),
    source_submission_id INTEGER,
    UNIQUE (account_id, team_id)
  );

  -- The submission (doc §8 "Submission" + "Fulfillment task"). status is the
  -- intake stage; once a Command job is linked, the fulfillment stage (in
  -- analysis → metrics released → game record → complete) is derived from the
  -- job's two release tracks rather than copied, so it can never go stale.
  CREATE TABLE IF NOT EXISTS intake_submissions (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    public_id          TEXT NOT NULL UNIQUE,           -- DM-XXXX-XXXX, shown to the customer
    account_id         INTEGER NOT NULL REFERENCES customer_accounts(id),
    kind               TEXT NOT NULL DEFAULT 'footage',-- footage | inquiry (Hall of Fame: no upload)
    status             TEXT NOT NULL DEFAULT 'draft',  -- draft | new | needs_identity_review | needs_customer_action | ready_for_job | linked | closed | declined
    step               TEXT NOT NULL DEFAULT 'role',   -- where the draft resumes
    form               TEXT NOT NULL DEFAULT '{}',     -- draft answers, kept verbatim for save/resume
    submitter_role     TEXT NOT NULL DEFAULT '',
    source_page        TEXT NOT NULL DEFAULT '',
    source_params      TEXT NOT NULL DEFAULT '{}',
    package_key        TEXT NOT NULL DEFAULT '',       -- rookie | pro | hall_of_fame | custom
    requested_metrics  TEXT NOT NULL DEFAULT '',
    order_reference    TEXT NOT NULL DEFAULT '',
    payment_status     TEXT NOT NULL DEFAULT 'unconfirmed', -- unconfirmed | confirmed | not_required | waived
    game_date          TEXT,
    event_label        TEXT NOT NULL DEFAULT '',
    team_label         TEXT NOT NULL DEFAULT '',
    opponent_label     TEXT NOT NULL DEFAULT '',
    location           TEXT NOT NULL DEFAULT '',
    level              TEXT NOT NULL DEFAULT '',
    footage_context    TEXT NOT NULL DEFAULT '{}',
    team_id            INTEGER REFERENCES teams(id),
    tournament_game_id INTEGER REFERENCES tournament_games(id),
    job_id             INTEGER REFERENCES cmd_jobs(id),
    owner_id           INTEGER REFERENCES admins(id),
    next_action        TEXT NOT NULL DEFAULT '',
    due_at             TEXT,
    blocked_reason     TEXT NOT NULL DEFAULT '',
    customer_message   TEXT NOT NULL DEFAULT '',       -- the open action-required message
    escalated_at       TEXT,
    synthetic          INTEGER NOT NULL DEFAULT 0,
    submitted_at       TEXT,
    closed_at          TEXT,
    close_reason       TEXT NOT NULL DEFAULT '',
    last_activity_at   TEXT NOT NULL DEFAULT (datetime('now')),
    created_at         TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_intake_sub_account ON intake_submissions(account_id, status);
  CREATE INDEX IF NOT EXISTS idx_intake_sub_status ON intake_submissions(status, owner_id);
  CREATE INDEX IF NOT EXISTS idx_intake_sub_job ON intake_submissions(job_id);

  -- Athlete candidates: what the submitter told us, and what staff decided.
  -- player_id is set only by a staff decision or a previously verified link.
  CREATE TABLE IF NOT EXISTS intake_athletes (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    submission_id   INTEGER NOT NULL REFERENCES intake_submissions(id) ON DELETE CASCADE,
    player_id       INTEGER REFERENCES players(id) ON DELETE SET NULL,
    first_name      TEXT NOT NULL DEFAULT '',
    last_name       TEXT NOT NULL DEFAULT '',
    birth_year      INTEGER,
    age_band        TEXT NOT NULL DEFAULT '',
    team_label      TEXT NOT NULL DEFAULT '',
    jersey          TEXT NOT NULL DEFAULT '',
    relationship    TEXT NOT NULL DEFAULT '',          -- the submitter's relationship to this athlete
    resolution      TEXT NOT NULL DEFAULT 'pending',   -- pending | linked_existing | new_player | guest | deferred
    resolved_by     INTEGER REFERENCES admins(id),
    resolved_at     TEXT,
    resolution_note TEXT NOT NULL DEFAULT '',
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_intake_athletes_sub ON intake_athletes(submission_id);

  -- Rights and consent (doc §10): versioned data, append-only. A revocation
  -- is a new row that supersedes the grant; nothing is edited or deleted.
  CREATE TABLE IF NOT EXISTS intake_rights (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    submission_id      INTEGER NOT NULL REFERENCES intake_submissions(id),
    account_id         INTEGER NOT NULL REFERENCES customer_accounts(id),
    action             TEXT NOT NULL DEFAULT 'grant',  -- grant | revoke
    supersedes_id      INTEGER REFERENCES intake_rights(id),
    policy_key         TEXT NOT NULL,
    policy_version     TEXT NOT NULL,
    policy_hash        TEXT NOT NULL,                  -- sha256 of the exact text shown
    pending_legal      INTEGER NOT NULL DEFAULT 1,     -- 1 while the wording is the unapproved draft
    relationship       TEXT NOT NULL DEFAULT '',
    attestation        TEXT NOT NULL DEFAULT '',
    permitted_uses     TEXT NOT NULL DEFAULT '{}',
    contact_permission INTEGER NOT NULL DEFAULT 0,
    retention_ack      INTEGER NOT NULL DEFAULT 0,
    retention_days     INTEGER NOT NULL,
    retention_deadline TEXT NOT NULL,
    restrictions       TEXT NOT NULL DEFAULT '',
    athlete_ids        TEXT NOT NULL DEFAULT '[]',
    guide_version      TEXT NOT NULL DEFAULT '',
    guide_ack          INTEGER NOT NULL DEFAULT 0,
    actor_kind         TEXT NOT NULL DEFAULT 'customer',
    actor_id           INTEGER,
    ip                 TEXT NOT NULL DEFAULT '',
    user_agent         TEXT NOT NULL DEFAULT '',
    created_at         TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_intake_rights_sub ON intake_rights(submission_id, id);
  CREATE TRIGGER IF NOT EXISTS trg_intake_rights_no_update BEFORE UPDATE ON intake_rights
  BEGIN SELECT RAISE(ABORT, 'rights records are immutable — append a new record instead'); END;
  CREATE TRIGGER IF NOT EXISTS trg_intake_rights_no_delete BEFORE DELETE ON intake_rights
  BEGIN SELECT RAISE(ABORT, 'rights records are never deleted'); END;

  -- One row per uploaded file (doc §6 "File records"). Video becomes a Command
  -- feed when staff create or link the job: the same storage object, never a
  -- copy; feed_id records the hand-off.
  CREATE TABLE IF NOT EXISTS intake_files (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    submission_id      INTEGER NOT NULL REFERENCES intake_submissions(id),
    account_id         INTEGER NOT NULL REFERENCES customer_accounts(id),
    kind               TEXT NOT NULL DEFAULT 'video',  -- video | radar_csv | scorecard | roster
    camera_view        TEXT NOT NULL DEFAULT '',       -- behind_home | center_field | side_first_base | side_third_base | other
    label              TEXT NOT NULL DEFAULT '',
    original_name      TEXT NOT NULL DEFAULT '',
    size_bytes         INTEGER,
    mime_type          TEXT NOT NULL DEFAULT '',
    content_hash       TEXT NOT NULL DEFAULT '',
    storage_key        TEXT NOT NULL DEFAULT '',
    upload_id          TEXT,
    status             TEXT NOT NULL DEFAULT 'uploading', -- uploading | paused | uploaded | processing | ready | needs_customer_action | rejected | archived | deleted
    duration_s         REAL,
    codec              TEXT NOT NULL DEFAULT '',
    width              INTEGER,
    height             INTEGER,
    rotation           INTEGER NOT NULL DEFAULT 0,
    nominal_fps        REAL,
    effective_fps      REAL,
    vfr                INTEGER NOT NULL DEFAULT 0,
    issues             TEXT NOT NULL DEFAULT '[]',     -- customer-relevant findings [{code, severity, text}]
    diagnostics        TEXT NOT NULL DEFAULT '',       -- internal only, never sent to a customer
    probe_attempts     INTEGER NOT NULL DEFAULT 0,
    rights_id          INTEGER REFERENCES intake_rights(id),
    retention_deadline TEXT,
    feed_id            INTEGER REFERENCES cmd_video_feeds(id),
    uploaded_at        TEXT,
    processed_at       TEXT,
    deleted_at         TEXT,
    created_at         TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_intake_files_sub ON intake_files(submission_id);
  CREATE INDEX IF NOT EXISTS idx_intake_files_hash ON intake_files(content_hash, size_bytes);
  CREATE INDEX IF NOT EXISTS idx_intake_files_status ON intake_files(status);

  -- The immutable timeline (doc §10): submission, consent, upload, matching,
  -- staff review, job creation, release, correction and deletion actions.
  -- visibility separates what the customer may read from internal notes.
  CREATE TABLE IF NOT EXISTS intake_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    submission_id INTEGER REFERENCES intake_submissions(id),
    account_id    INTEGER REFERENCES customer_accounts(id),
    actor_kind    TEXT NOT NULL,                       -- customer | staff | system
    actor_id      INTEGER,
    event_type    TEXT NOT NULL,
    visibility    TEXT NOT NULL DEFAULT 'internal',    -- internal | customer
    message       TEXT NOT NULL DEFAULT '',
    data          TEXT NOT NULL DEFAULT '{}',
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_intake_events_sub ON intake_events(submission_id, id);
  CREATE INDEX IF NOT EXISTS idx_intake_events_account ON intake_events(account_id, id);
  -- The one permitted edit: redacting what a customer wrote, when an approved
  -- deletion request closes their account. Every other column must stay as
  -- it was, so the shape of the history survives the redaction.
  CREATE TRIGGER IF NOT EXISTS trg_intake_events_no_update BEFORE UPDATE ON intake_events
  WHEN NOT (NEW.message = '[redacted]' AND NEW.data = '{"redacted":true}' AND NEW.id = OLD.id
            AND NEW.submission_id IS OLD.submission_id AND NEW.account_id IS OLD.account_id
            AND NEW.actor_kind = OLD.actor_kind AND NEW.actor_id IS OLD.actor_id
            AND NEW.event_type = OLD.event_type AND NEW.visibility = OLD.visibility AND NEW.created_at = OLD.created_at)
  BEGIN SELECT RAISE(ABORT, 'the intake timeline is append-only — redaction under an approved deletion request is the only permitted edit'); END;
  CREATE TRIGGER IF NOT EXISTS trg_intake_events_no_delete BEFORE DELETE ON intake_events
  BEGIN SELECT RAISE(ABORT, 'the intake timeline is append-only'); END;

  -- Customer notifications for the intake stage (job-stage events stay in
  -- cmd_notifications). The row is the audit; email rides the adapter.
  CREATE TABLE IF NOT EXISTS intake_notifications (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    submission_id INTEGER REFERENCES intake_submissions(id),
    account_id    INTEGER REFERENCES customer_accounts(id),
    event_key     TEXT NOT NULL,
    payload       TEXT NOT NULL DEFAULT '{}',
    email_status  TEXT NOT NULL DEFAULT 'skipped',     -- skipped | queued | sent | failed | suppressed_synthetic | no_permission
    email_error   TEXT NOT NULL DEFAULT '',
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_intake_notifications_sub ON intake_notifications(submission_id, id);

  -- Deletion / revocation requests (doc §10): the inventory of everything a
  -- request touches is captured when it is decided, and each executed step
  -- records its own result.
  CREATE TABLE IF NOT EXISTS intake_deletion_requests (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    scope             TEXT NOT NULL,                   -- account | submission | file
    target_id         INTEGER NOT NULL,
    account_id        INTEGER REFERENCES customer_accounts(id),
    requested_by_kind TEXT NOT NULL,                   -- customer | staff
    requested_by_id   INTEGER,
    reason            TEXT NOT NULL,                   -- customer_request | consent_revoked | retention_expired | other
    note              TEXT NOT NULL DEFAULT '',
    status            TEXT NOT NULL DEFAULT 'open',    -- open | completed | declined
    actions           TEXT NOT NULL DEFAULT '[]',
    inventory         TEXT NOT NULL DEFAULT '{}',
    result            TEXT NOT NULL DEFAULT '{}',
    decided_by        INTEGER REFERENCES admins(id),
    decided_at        TEXT,
    decision_note     TEXT NOT NULL DEFAULT '',
    created_at        TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Players a job may attribute evidence to beyond its dated team roster,
  -- added when a submission names them (an existing player confirmed by staff).
  -- Distinct from cmd_job_guests: these are identified players, not placeholders,
  -- and they never change the season roster.
  CREATE TABLE IF NOT EXISTS cmd_job_participants (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id        INTEGER NOT NULL REFERENCES cmd_jobs(id) ON DELETE CASCADE,
    player_id     INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    jersey        TEXT NOT NULL DEFAULT '',
    source        TEXT NOT NULL DEFAULT 'intake',
    submission_id INTEGER REFERENCES intake_submissions(id),
    created_by    INTEGER REFERENCES admins(id),
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (job_id, player_id)
  );

  -- Small operator-editable settings (e.g. who owns new intake submissions).
  CREATE TABLE IF NOT EXISTS app_settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL DEFAULT '',
    updated_by INTEGER REFERENCES admins(id),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
// Internal accounts can be created and deactivated from Command (Team page);
// a deactivated account cannot sign in or use an existing session.
addColumnIfMissing('admins', 'active', 'active INTEGER NOT NULL DEFAULT 1');
addColumnIfMissing('admins', 'created_by', 'created_by INTEGER');
// A feed that arrived through intake carries its submission, rights record,
// uploader and deletion date with it into Command (doc §9 "Evidence").
addColumnIfMissing('cmd_video_feeds', 'submission_id', 'submission_id INTEGER');
addColumnIfMissing('cmd_video_feeds', 'intake_file_id', 'intake_file_id INTEGER');
addColumnIfMissing('cmd_video_feeds', 'rights_id', 'rights_id INTEGER');
addColumnIfMissing('cmd_video_feeds', 'retention_deadline', 'retention_deadline TEXT');
addColumnIfMissing('cmd_video_feeds', 'uploader_account_id', 'uploader_account_id INTEGER');

// ═══ Tournament orders (QR checkout) ════════════════════════════════════
// A parent at a filmed tournament scans a QR code, picks a package and pays
// through Stripe Checkout (docs/COMMAND_TDR.md, tournament checkout). These
// are their own records — not intake submissions, not customer accounts: one
// row per checkout, created pending before Stripe sees it and marked paid
// only by Stripe's signed webhook. Parent and player details stay here, never
// in Stripe. Rules: tournamentOrderLogic.js; data access: tournamentOrderStore.js.
db.exec(`
  CREATE TABLE IF NOT EXISTS tournament_orders (
    id                       INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id                 TEXT NOT NULL UNIQUE,            -- TO-XXXX-XXXX, random; Stripe's client_reference_id
    status                   TEXT NOT NULL DEFAULT 'pending', -- pending | paid (only the signed webhook sets paid)
    guardian_name            TEXT NOT NULL,
    player_name              TEXT NOT NULL,
    email                    TEXT NOT NULL,
    phone                    TEXT NOT NULL DEFAULT '',
    tournament_id            TEXT NOT NULL,                   -- a key of TOURNAMENTS in tournamentOrderLogic.js
    package_key              TEXT NOT NULL,                   -- individual_basic | individual_pro | tournament_basic | tournament_pro
    price_id                 TEXT NOT NULL,                   -- the Stripe Price the server chose for the key
    stripe_session_id        TEXT UNIQUE,
    stripe_payment_intent_id TEXT,
    amount_total             INTEGER,                         -- cents, as Stripe reported it
    currency                 TEXT,
    payment_status           TEXT,
    paid_event_id            TEXT,
    paid_at                  TEXT,                            -- when the first paid webhook arrived
    team_club                TEXT NOT NULL DEFAULT '',        -- the post-purchase identification step
    jersey_number            TEXT NOT NULL DEFAULT '',
    primary_position         TEXT NOT NULL DEFAULT '',
    bats_throws              TEXT NOT NULL DEFAULT '',
    game_context             TEXT NOT NULL DEFAULT '',
    notes                    TEXT NOT NULL DEFAULT '',
    details_received_at      TEXT,                            -- NULL: "Details missing"
    created_at               TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at               TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_tournament_orders_paid ON tournament_orders(status, paid_at);

  -- Append-only history: created, checkout started, paid, details received or
  -- replaced, delivered or delivery undone. data carries ids only, never
  -- names, emails or phone numbers.
  CREATE TABLE IF NOT EXISTS tournament_order_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id   INTEGER NOT NULL REFERENCES tournament_orders(id),
    event_type TEXT NOT NULL,
    actor_kind TEXT NOT NULL,                                 -- parent | stripe | staff
    data       TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_tournament_order_events_order ON tournament_order_events(order_id, id);
  CREATE TRIGGER IF NOT EXISTS trg_tournament_order_events_no_update BEFORE UPDATE ON tournament_order_events
  BEGIN SELECT RAISE(ABORT, 'the tournament order history is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS trg_tournament_order_events_no_delete BEFORE DELETE ON tournament_order_events
  BEGIN SELECT RAISE(ABORT, 'the tournament order history is append-only'); END;

  -- One row per Stripe event this server acted on, so a redelivered event is
  -- recognised by its id before anything else happens (handoff §5).
  CREATE TABLE IF NOT EXISTS stripe_events (
    event_id    TEXT PRIMARY KEY,                             -- evt_…
    type        TEXT NOT NULL,
    order_id    INTEGER REFERENCES tournament_orders(id),
    outcome     TEXT NOT NULL DEFAULT '',                     -- paid | already_paid | not_paid
    received_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
// Fulfillment (ship gate, 2026-10-06): Will marks a paid order delivered once
// its analysis has gone to the parent, so tournament progress stays in Command
// rather than a spreadsheet. NULL: not delivered. The history row says who.
addColumnIfMissing('tournament_orders', 'delivered_at', 'delivered_at TEXT');
addColumnIfMissing('tournament_orders', 'delivered_by', 'delivered_by INTEGER REFERENCES admins(id)');
addColumnIfMissing('tournament_order_events', 'actor_id', 'actor_id INTEGER REFERENCES admins(id)'); // staff actions only

// ═══ Event registration (server/eventLogic.js, docs/COMMAND_OPS.md §3.23) ═══
// One public sign-up page per event (a Pro Day, showcase or camp), paid by a
// Stripe Checkout our server starts for each registration, and a live
// check-in list in Command. Set up in Command → Events: nothing in code.
db.exec(`
  CREATE TABLE IF NOT EXISTS signup_events (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    slug            TEXT NOT NULL UNIQUE,                    -- /events/{slug}; old slugs live on in signup_event_aliases
    name            TEXT NOT NULL,
    event_type      TEXT NOT NULL DEFAULT 'pro_day',         -- pro_day | showcase | camp | clinic | other
    location        TEXT NOT NULL DEFAULT '',
    description     TEXT NOT NULL DEFAULT '',
    what_to_bring   TEXT NOT NULL DEFAULT '',
    days            TEXT NOT NULL DEFAULT '[]',              -- [{ date: 'YYYY-MM-DD', label?, capacity? }]
    allow_either    INTEGER NOT NULL DEFAULT 1,              -- offer "Either day" when there are two or more
    price_cents     INTEGER NOT NULL,
    status          TEXT NOT NULL DEFAULT 'draft',           -- draft | open | closed | archived
    listed          INTEGER NOT NULL DEFAULT 0,              -- on /events and its tournament's page
    opens_on        TEXT,                                    -- registration window (dates, inclusive); NULL: no limit
    closes_on       TEXT,
    tournament_id   INTEGER REFERENCES tournaments(id),
    consent_text    TEXT NOT NULL,
    consent_version TEXT NOT NULL,                           -- a hash of consent_text: what each registration accepted
    created_by      INTEGER REFERENCES admins(id),
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS signup_event_aliases (
    slug       TEXT PRIMARY KEY,
    event_id   INTEGER NOT NULL REFERENCES signup_events(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS event_registrations (
    id                       INTEGER PRIMARY KEY AUTOINCREMENT,
    registration_id          TEXT NOT NULL UNIQUE,           -- ER-XXXX-XXXX, random; Stripe's client_reference_id
    event_id                 INTEGER NOT NULL REFERENCES signup_events(id),
    status                   TEXT NOT NULL DEFAULT 'pending', -- pending | paid
    guardian_name            TEXT NOT NULL,
    email                    TEXT NOT NULL,
    phone                    TEXT NOT NULL DEFAULT '',
    player_name              TEXT NOT NULL,
    player_age               INTEGER,
    player_team              TEXT NOT NULL DEFAULT '',
    preferred_day            TEXT NOT NULL DEFAULT '',       -- YYYY-MM-DD or 'either'
    consent_version          TEXT NOT NULL DEFAULT '',
    consent_at               TEXT,
    source                   TEXT NOT NULL DEFAULT '',       -- ?src= tag: qr, flyer, booth… (never personal data)
    walk_up                  INTEGER NOT NULL DEFAULT 0,
    created_by_kind          TEXT NOT NULL DEFAULT 'parent', -- parent | internal | staff
    created_by_id            INTEGER,
    payment_method           TEXT,                           -- stripe | cash | venmo | other | comp
    amount_total             INTEGER,                        -- cents
    currency                 TEXT,
    stripe_session_id        TEXT,                           -- the session that paid
    stripe_payment_intent_id TEXT,
    paid_event_id            TEXT,
    paid_at                  TEXT,
    paid_note                TEXT NOT NULL DEFAULT '',
    paid_by_kind             TEXT,
    paid_by_id               INTEGER,
    paid_by_name             TEXT,
    checked_in_at            TEXT,
    checked_in_by_kind       TEXT,
    checked_in_by_id         INTEGER,
    checked_in_by_name       TEXT,
    created_at               TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at               TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_event_registrations_event ON event_registrations(event_id, status);

  -- Every Checkout Session started for a registration (the parent's, a booth
  -- pay link): Stripe's paid event must name one of them.
  CREATE TABLE IF NOT EXISTS event_registration_sessions (
    session_id      TEXT PRIMARY KEY,
    registration_id INTEGER NOT NULL REFERENCES event_registrations(id),
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Append-only history; data carries ids only, never names, emails or phones.
  CREATE TABLE IF NOT EXISTS event_registration_history (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    registration_id INTEGER NOT NULL REFERENCES event_registrations(id),
    event_type      TEXT NOT NULL,
    actor_kind      TEXT NOT NULL,                           -- parent | stripe | internal | staff
    actor_id        INTEGER,
    data            TEXT NOT NULL DEFAULT '{}',
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_event_registration_history ON event_registration_history(registration_id, id);
  CREATE TRIGGER IF NOT EXISTS trg_event_registration_history_no_update BEFORE UPDATE ON event_registration_history
  BEGIN SELECT RAISE(ABORT, 'the registration history is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS trg_event_registration_history_no_delete BEFORE DELETE ON event_registration_history
  BEGIN SELECT RAISE(ABORT, 'the registration history is append-only'); END;

  -- Booth logins: a staff account (staff_users, invite-claimed) granted one event.
  CREATE TABLE IF NOT EXISTS event_users (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id   INTEGER NOT NULL REFERENCES signup_events(id) ON DELETE CASCADE,
    email      TEXT NOT NULL,
    role       TEXT NOT NULL DEFAULT 'booth',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (event_id, email)
  );
`);
// A Stripe event this server acted on can be a registration's, not only a tournament order's.
addColumnIfMissing('stripe_events', 'registration_id', 'registration_id INTEGER REFERENCES event_registrations(id)');

// Team packages (2026-10-22): a team order covers a roster, not one player.
// team_name is what the buyer typed; the order waits as "roster match needed"
// until staff link it to the team's tournament entry (entry_id, team_id),
// whose event roster is who gets the included analytics. player_name stays
// '' unless the buyer named one.
addColumnIfMissing('tournament_orders', 'order_kind', "order_kind TEXT NOT NULL DEFAULT 'player'");   // player | team
addColumnIfMissing('tournament_orders', 'team_name', "team_name TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('tournament_orders', 'team_division', "team_division TEXT NOT NULL DEFAULT ''");   // the team's post-purchase step
addColumnIfMissing('tournament_orders', 'head_coach', "head_coach TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('tournament_orders', 'entry_id', 'entry_id INTEGER REFERENCES tournament_entries(id)');
addColumnIfMissing('tournament_orders', 'team_id', 'team_id INTEGER REFERENCES teams(id)');
addColumnIfMissing('tournament_orders', 'team_matched_at', 'team_matched_at TEXT');
addColumnIfMissing('tournament_orders', 'team_matched_by', 'team_matched_by INTEGER REFERENCES admins(id)');

// Team registration (2026-10): an event may also sell a team spot at its own
// price. A team registration's contact is its coach or manager (guardian_name),
// its name is player_team, and team_size players count toward a day's limit.
// price_cents is what the registration was quoted, so a later price change
// never changes what a pending one is charged.
addColumnIfMissing('signup_events', 'team_price_cents', 'team_price_cents INTEGER');   // NULL: no team option
addColumnIfMissing('signup_events', 'team_divisions', "team_divisions TEXT NOT NULL DEFAULT ''");   // "8U, 10U, 12U"; blank: typed in
addColumnIfMissing('signup_events', 'team_consent_text', "team_consent_text TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('signup_events', 'team_consent_version', "team_consent_version TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('event_registrations', 'kind', "kind TEXT NOT NULL DEFAULT 'player'");   // player | team
addColumnIfMissing('event_registrations', 'team_size', 'team_size INTEGER');
addColumnIfMissing('event_registrations', 'division', "division TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('event_registrations', 'price_cents', 'price_cents INTEGER');

// The profile's spray chart: where each of a player's batted balls landed, as
// placed in the Command scorebook, published with the game record (server/gameRecord.js)
// and rewritten on every release. x, y: home plate (0,0), center field up y, 1 = the fence.
db.exec(`
  CREATE TABLE IF NOT EXISTS published_batted_balls (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    game_id    INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    player_id  INTEGER NOT NULL REFERENCES players(id),
    event_id   INTEGER,                                  -- the scorebook plate appearance
    x          REAL NOT NULL,
    y          REAL NOT NULL,
    zone       TEXT NOT NULL,                            -- pull | middle | oppo
    bats       TEXT NOT NULL DEFAULT 'R',                -- the side they hit from
    result     TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_published_batted_balls_game ON published_batted_balls(game_id);
`);

// Paired game jobs (server/gamePairing.js): the two teams of one game get a
// job each — own order, customer and release — but one set of footage and one
// scorebook. The second team's job (the guest) points at the first (the host):
// it uses the host's feeds and finished proxies as they are, and reads and
// writes the host's scorebook with the sides swapped.
addColumnIfMissing('cmd_jobs', 'game_host_job_id', 'game_host_job_id INTEGER REFERENCES cmd_jobs(id)');

// Tournament admin corrections (server/tournamentAdminRoutes.js). A game's
// bracket stage (pool | gold | silver | single; NULL = not set) is separate
// from its age division, so 14U Gold and 14U Silver are one 14U division.
// Archived games leave the schedule and standings until restored. A changed
// public URL keeps answering at the old slug. Deleted event records leave a
// restorable snapshot; shared teams and players are never part of one.
addColumnIfMissing('tournament_games', 'stage', 'stage TEXT');
addColumnIfMissing('tournament_games', 'archived_at', 'archived_at TEXT');
db.exec(`
  CREATE TABLE IF NOT EXISTS tournament_slug_aliases (
    slug          TEXT PRIMARY KEY,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS event_trash (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    kind          TEXT NOT NULL,                -- tournament | division | entry | game
    record_id     INTEGER NOT NULL,
    tournament_id INTEGER,                      -- not a foreign key: the tournament may be the deleted record
    label         TEXT NOT NULL DEFAULT '',
    snapshot      TEXT NOT NULL,                -- JSON [[table, rows], …] in insert order
    deleted_by    INTEGER REFERENCES admins(id),
    deleted_at    TEXT NOT NULL DEFAULT (datetime('now')),
    restored_at   TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_event_trash_tournament ON event_trash(tournament_id, deleted_at);
  CREATE TABLE IF NOT EXISTS giveaway_entries (
    id                    INTEGER PRIMARY KEY AUTOINCREMENT,
    full_name             TEXT NOT NULL,
    email                 TEXT NOT NULL,
    phone                 TEXT NOT NULL DEFAULT '',
    age_confirmed         INTEGER NOT NULL CHECK (age_confirmed = 1),
    utah_resident         INTEGER NOT NULL DEFAULT 0 CHECK (utah_resident IN (0, 1)),
    tournament_attendance_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (tournament_attendance_confirmed IN (0, 1)),
    sponsor_eligibility_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (sponsor_eligibility_confirmed IN (0, 1)),
    marketing_consent     INTEGER NOT NULL CHECK (marketing_consent = 1),
    consent_version       TEXT NOT NULL,
    consented_at          TEXT NOT NULL DEFAULT (datetime('now')),
    created_at            TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_giveaway_entries_created ON giveaway_entries(created_at);
`);
// Eligibility confirmations were added after the first giveaway page release.
addColumnIfMissing('giveaway_entries', 'utah_resident', 'utah_resident INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('giveaway_entries', 'tournament_attendance_confirmed', 'tournament_attendance_confirmed INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('giveaway_entries', 'sponsor_eligibility_confirmed', 'sponsor_eligibility_confirmed INTEGER NOT NULL DEFAULT 0');

// The giveaway's entry window and drawing date are settings, not code
// (server/giveawayLogic.js; Command → Events → Giveaway). One row; seeded with
// the first giveaway's window (Nov 6, 7 AM – Nov 7, 11:59 PM MST) and drawing.
db.exec(`
  CREATE TABLE IF NOT EXISTS giveaway_settings (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    opens_at   TEXT,                       -- ISO UTC; NULL: open now
    closes_at  TEXT,                       -- ISO UTC; NULL: no end
    drawing_on TEXT,                       -- YYYY-MM-DD, shown in the official rules
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_by INTEGER REFERENCES admins(id)
  );
  INSERT OR IGNORE INTO giveaway_settings (id, opens_at, closes_at, drawing_on)
    VALUES (1, '2026-11-06T14:00:00.000Z', '2026-11-08T07:00:00.000Z', '2026-11-11');
`);

// ═══ Facility upload workspaces (server/facilityLogic.js; docs/COMMAND_OPS.md §3.26) ═══
// A facility is a portal over one organization: its named users, the team
// profiles it manages (each with its own roster), its events and one game
// record per game. Every game is an intake submission underneath, so uploads,
// consent and Will's review are the existing ones. Nothing here is specific to
// one facility: GMB is configured in Command like any other.
db.exec(`
  CREATE TABLE IF NOT EXISTS facilities (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    organization_id INTEGER NOT NULL UNIQUE REFERENCES organizations(id),
    slug            TEXT NOT NULL UNIQUE,                    -- the portal address: /facility/{slug}
    name            TEXT NOT NULL,
    contact_name    TEXT NOT NULL DEFAULT '',
    contact_email   TEXT NOT NULL DEFAULT '',
    contact_phone   TEXT NOT NULL DEFAULT '',
    package_key     TEXT NOT NULL DEFAULT 'rookie',          -- what each game is analyzed as
    billing         TEXT NOT NULL DEFAULT 'agreement',       -- agreement (no per-game payment) | per_game
    status          TEXT NOT NULL DEFAULT 'active',          -- active | paused (read-only) | archived
    notes           TEXT NOT NULL DEFAULT '',                -- internal only
    created_by      INTEGER REFERENCES admins(id),
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Named portal users, keyed by email like team_users / event_users: a staff
  -- login (invite-claimed) whose email is listed here may open the portal.
  -- Removing the row revokes access at once and deletes no facility data.
  CREATE TABLE IF NOT EXISTS facility_users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    facility_id   INTEGER NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
    email         TEXT NOT NULL,
    role          TEXT NOT NULL DEFAULT 'member',            -- admin (manages users) | member
    added_by_kind TEXT NOT NULL DEFAULT 'internal',          -- internal | facility
    added_by_id   INTEGER,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (facility_id, email)
  );

  -- The team profiles a facility manages: explicit links to canonical teams.
  CREATE TABLE IF NOT EXISTS facility_teams (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    facility_id INTEGER NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
    team_id     INTEGER NOT NULL REFERENCES teams(id),
    added_by    INTEGER REFERENCES admins(id),
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (facility_id, team_id)
  );

  -- Each team's roster as the facility keeps it. Names and numbers are the
  -- facility's word until staff confirm an identity (player_id, confirmed_by);
  -- rows are marked removed, never deleted, so past games still resolve.
  CREATE TABLE IF NOT EXISTS facility_roster (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    facility_id     INTEGER NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
    team_id         INTEGER NOT NULL REFERENCES teams(id),
    first_name      TEXT NOT NULL,
    last_name       TEXT NOT NULL,
    jersey          TEXT NOT NULL DEFAULT '',
    positions       TEXT NOT NULL DEFAULT '',
    bats            TEXT NOT NULL DEFAULT '',
    throws          TEXT NOT NULL DEFAULT '',
    grad_year       INTEGER,
    player_id       INTEGER REFERENCES players(id),
    membership_id   INTEGER REFERENCES roster_memberships(id),
    confirmed_by    INTEGER REFERENCES admins(id),           -- NULL with a player_id: copied from the canonical roster
    confirmed_at    TEXT,
    status          TEXT NOT NULL DEFAULT 'active',          -- active | removed
    created_by_kind TEXT NOT NULL DEFAULT 'facility',        -- facility | internal | system
    created_by_id   INTEGER,
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_facility_roster_team ON facility_roster(facility_id, team_id, status);

  CREATE TABLE IF NOT EXISTS facility_events (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    facility_id     INTEGER NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    start_date      TEXT,
    end_date        TEXT,
    location        TEXT NOT NULL DEFAULT '',
    tournament_id   INTEGER REFERENCES tournaments(id),      -- set by staff: the canonical event record
    status          TEXT NOT NULL DEFAULT 'active',          -- active | archived
    created_by_kind TEXT NOT NULL DEFAULT 'facility',
    created_by_id   INTEGER,
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS facility_event_teams (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id INTEGER NOT NULL REFERENCES facility_events(id) ON DELETE CASCADE,
    team_id  INTEGER NOT NULL REFERENCES teams(id),
    division TEXT NOT NULL DEFAULT '',
    UNIQUE (event_id, team_id)
  );

  -- One row per game. submission_id is the game's Command intake record: its
  -- files, consent, status and review all live there.
  CREATE TABLE IF NOT EXISTS facility_games (
    id                    INTEGER PRIMARY KEY AUTOINCREMENT,
    facility_id           INTEGER NOT NULL REFERENCES facilities(id),
    event_id              INTEGER REFERENCES facility_events(id),
    submission_id         INTEGER NOT NULL UNIQUE REFERENCES intake_submissions(id),
    game_date             TEXT,
    start_time            TEXT NOT NULL DEFAULT '',
    division              TEXT NOT NULL DEFAULT '',
    field                 TEXT NOT NULL DEFAULT '',
    game_number           TEXT NOT NULL DEFAULT '',
    location              TEXT NOT NULL DEFAULT '',
    home_team_id          INTEGER REFERENCES teams(id),      -- a facility team, or NULL with home_label
    home_label            TEXT NOT NULL DEFAULT '',
    away_team_id          INTEGER REFERENCES teams(id),
    away_label            TEXT NOT NULL DEFAULT '',
    home_score            INTEGER,
    away_score            INTEGER,
    coverage              TEXT NOT NULL DEFAULT 'full',      -- full | clips
    gamechanger_url       TEXT NOT NULL DEFAULT '',          -- kept as a reference; never fetched
    gamechanger_note      TEXT NOT NULL DEFAULT '',
    notes                 TEXT NOT NULL DEFAULT '',
    created_by_account_id INTEGER REFERENCES customer_accounts(id),
    created_by_name       TEXT NOT NULL DEFAULT '',
    updated_by_kind       TEXT NOT NULL DEFAULT 'facility',
    updated_by_name       TEXT NOT NULL DEFAULT '',
    created_at            TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at            TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_facility_games ON facility_games(facility_id, event_id, game_date);

  -- The game's own snapshot of who played for each side, the batting order,
  -- positions and pitchers. Copied from the roster when saved, so a later
  -- roster edit never rewrites an earlier game.
  CREATE TABLE IF NOT EXISTS facility_game_players (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    game_id        INTEGER NOT NULL REFERENCES facility_games(id) ON DELETE CASCADE,
    side           TEXT NOT NULL,                            -- home | away
    team_id        INTEGER REFERENCES teams(id),
    roster_id      INTEGER REFERENCES facility_roster(id),
    player_id      INTEGER REFERENCES players(id),
    first_name     TEXT NOT NULL DEFAULT '',
    last_name      TEXT NOT NULL DEFAULT '',
    jersey         TEXT NOT NULL DEFAULT '',
    is_guest       INTEGER NOT NULL DEFAULT 0,
    batting_order  INTEGER,                                  -- NULL: played but did not bat
    position       TEXT NOT NULL DEFAULT '',
    pitch_order    INTEGER,                                  -- 1 = starting pitcher
    entered_inning INTEGER,                                  -- relief pitchers; NULL when unknown
    sort           INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_facility_game_players ON facility_game_players(game_id, side);

  -- Known history staff attach by hand (never by a matching name).
  CREATE TABLE IF NOT EXISTS facility_history_links (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    facility_id INTEGER NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
    job_id      INTEGER NOT NULL REFERENCES cmd_jobs(id),
    event_id    INTEGER REFERENCES facility_events(id),
    note        TEXT NOT NULL DEFAULT '',
    linked_by   INTEGER REFERENCES admins(id),
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (facility_id, job_id)
  );

  -- Who did what in the workspace (users, rosters, events, games).
  CREATE TABLE IF NOT EXISTS facility_activity (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    facility_id INTEGER NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
    game_id     INTEGER,
    actor_kind  TEXT NOT NULL,                               -- facility | internal | system
    actor_id    INTEGER,
    actor_name  TEXT NOT NULL DEFAULT '',
    action      TEXT NOT NULL,
    message     TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_facility_activity ON facility_activity(facility_id, id);
`);
// A facility game's intake record knows its facility (the queue filter), and
// each athlete on it knows the roster row and side it came from, so a staff
// identity decision flows back to the facility roster and vice versa.
addColumnIfMissing('intake_submissions', 'facility_id', 'facility_id INTEGER REFERENCES facilities(id)');
addColumnIfMissing('intake_athletes', 'facility_roster_id', 'facility_roster_id INTEGER REFERENCES facility_roster(id)');
addColumnIfMissing('intake_athletes', 'facility_key', "facility_key TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('intake_athletes', 'team_id', 'team_id INTEGER REFERENCES teams(id)');
// A facility runs its own team list. status hides a finished team from new
// games and events without touching its record; name / age_group are this
// workspace's own wording for a team it shares with others (NULL: the team
// record's), so a facility never renames somebody else's team.
addColumnIfMissing('facility_teams', 'status', "status TEXT NOT NULL DEFAULT 'active'");   // active | archived
addColumnIfMissing('facility_teams', 'name', 'name TEXT');
addColumnIfMissing('facility_teams', 'age_group', 'age_group TEXT');
// A submitted game keeps the team names and age divisions it was sent with
// ('' while a draft, which follows the team), and so does an attached job.
for (const side of ['home', 'away']) {
  addColumnIfMissing('facility_games', `${side}_team_name`, `${side}_team_name TEXT NOT NULL DEFAULT ''`);
  addColumnIfMissing('facility_games', `${side}_team_age`, `${side}_team_age TEXT NOT NULL DEFAULT ''`);
  // Games submitted before these columns existed.
  db.exec(
    `UPDATE facility_games SET (${side}_team_name, ${side}_team_age) = (SELECT t.name, COALESCE(t.age_group, '') FROM teams t WHERE t.id = ${side}_team_id)
      WHERE ${side}_team_id IS NOT NULL AND ${side}_team_name = '' AND submission_id IN (SELECT id FROM intake_submissions WHERE status != 'draft')`
  );
}
addColumnIfMissing('facility_history_links', 'team_name', "team_name TEXT NOT NULL DEFAULT ''");
db.exec(`UPDATE facility_history_links SET team_name = COALESCE((SELECT t.name FROM cmd_jobs j JOIN teams t ON t.id = j.team_id WHERE j.id = job_id), '') WHERE team_name = ''`);
// A reset invite replaces an existing staff login's password (a facility user
// who lost theirs); a plain invite creates the login.
addColumnIfMissing('staff_invites', 'reset', 'reset INTEGER NOT NULL DEFAULT 0');

// ── Seed Command reference data (idempotent; active flags follow code) ──
{
  const insSport = db.prepare('INSERT OR IGNORE INTO sports (key, name) VALUES (?, ?)');
  insSport.run('baseball', 'Baseball');
  const baseball = db.prepare("SELECT id FROM sports WHERE key = 'baseball'").get().id;
  // Phase 2 ruleset defaults (roadmap §4.2 "honor configured event rules").
  // Innings, run rule, tiebreaker and substitution rules drive the scorebook's
  // game-over suggestions and re-entry checks; the scorer always decides.
  const BASEBALL_DEFAULT_RULESET = {
    innings: 7, extra_innings: true,
    run_rule: [{ after_inning: 3, margin: 15 }, { after_inning: 5, margin: 10 }],
    time_limit_minutes: null, tiebreaker: 'runner_on_second',
    dh: 'allowed', extra_hitter: 'allowed', re_entry: 'starters_once', courtesy_runner: 'pitcher_catcher',
  };
  db.prepare('INSERT OR IGNORE INTO rulesets (sport_id, key, name, config) VALUES (?, ?, ?, ?)')
    .run(baseball, 'baseball_default', 'Baseball — default', JSON.stringify(BASEBALL_DEFAULT_RULESET));
  {
    // Databases seeded before Phase 2 hold only { innings, extra_innings }: fill in the rest, keeping what was set.
    const rs = db.prepare("SELECT config FROM rulesets WHERE key = 'baseball_default'").get();
    let cfg = {};
    try { cfg = JSON.parse(rs?.config || '{}'); } catch { cfg = {}; }
    if (!cfg.run_rule) db.prepare("UPDATE rulesets SET config = ? WHERE key = 'baseball_default'").run(JSON.stringify({ ...BASEBALL_DEFAULT_RULESET, ...cfg }));
  }

  const insMetric = db.prepare(
    `INSERT OR IGNORE INTO cmd_metric_registry
       (metric_code, label, category, availability_tier, recipe_version, unit, decimals, method, publishes_to, capture_requirements, dependencies, sellable, active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
  );
  // The registry is code-owned: activation, the profile keys a metric publishes
  // to, and its description follow REGISTRY_SEED on every boot.
  const setActive = db.prepare(
    `UPDATE cmd_metric_registry SET active = ?, recipe_version = ?, publishes_to = ?, label = ?, category = ?, availability_tier = ?,
            unit = ?, decimals = ?, method = ?, capture_requirements = ?, dependencies = ? WHERE metric_code = ?`
  );
  for (const r of REGISTRY_SEED) {
    insMetric.run(r.metric_code, r.label, r.category, r.availability_tier, r.recipe_version, r.unit, r.decimals,
      r.method, JSON.stringify(r.publishes_to || []), r.capture_requirements || '', JSON.stringify(r.dependencies || []), r.active);
    setActive.run(r.active, r.recipe_version, JSON.stringify(r.publishes_to || []), r.label, r.category, r.availability_tier,
      r.unit, r.decimals, r.method, r.capture_requirements || '', JSON.stringify(r.dependencies || []), r.metric_code);
  }
  const insProfile = db.prepare('INSERT OR IGNORE INTO cmd_capture_profiles (key, label, expected_metrics, notes) VALUES (?, ?, ?, ?)');
  for (const cp of CAPTURE_PROFILE_SEED) insProfile.run(cp.key, cp.label, JSON.stringify(cp.expected_metrics), cp.notes);
}

// ── Player logins that cover a family, and emailed claim links ───────────
// player_users.player_id is the athlete a login opens on; this table is every
// athlete it covers. One login per athlete, any number of athletes per login.
db.exec(`
  CREATE TABLE IF NOT EXISTS player_user_players (
    player_id      INTEGER PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
    player_user_id INTEGER NOT NULL REFERENCES player_users(id) ON DELETE CASCADE,
    created_at     TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_player_user_players_login ON player_user_players(player_user_id);

  -- Password resets for those logins. Only the hash is stored.
  CREATE TABLE IF NOT EXISTS player_login_tokens (
    token_hash     TEXT PRIMARY KEY,
    player_user_id INTEGER NOT NULL REFERENCES player_users(id) ON DELETE CASCADE,
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at     TEXT NOT NULL,
    used_at        TEXT
  );
`);
db.exec('INSERT OR IGNORE INTO player_user_players (player_id, player_user_id, created_at) SELECT player_id, id, created_at FROM player_users');
// The athlete this session is looking at; NULL = the one the login opens on.
addColumnIfMissing('player_sessions', 'player_id', 'player_id INTEGER REFERENCES players(id) ON DELETE SET NULL');
// Where the current claim link was emailed. '' = made by hand to copy.
addColumnIfMissing('invites', 'email', "email TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('invites', 'email_status', "email_status TEXT NOT NULL DEFAULT ''"); // '' | sent | failed
addColumnIfMissing('invites', 'email_error', "email_error TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('invites', 'emailed_at', 'emailed_at TEXT');
addColumnIfMissing('invites', 'emailed_by', 'emailed_by INTEGER REFERENCES admins(id)');
// A parent's address for the claim link. Facility admins and our staff only.
addColumnIfMissing('facility_roster', 'parent_email', "parent_email TEXT NOT NULL DEFAULT ''");

// ── Seed default admin ───────────────────────────────────────────────────
const ADMIN_EMAIL = process.env.DM_ADMIN_EMAIL || 'admin@diamondmetrics.ai';
const ADMIN_PASSWORD = process.env.DM_ADMIN_PASSWORD || 'diamond-admin-2026';

const existingAdmin = db.prepare('SELECT id FROM admins WHERE email = ?').get(ADMIN_EMAIL);
if (!existingAdmin) {
  db.prepare('INSERT INTO admins (email, name, password_hash) VALUES (?, ?, ?)')
    .run(ADMIN_EMAIL, 'Admin', hashPassword(ADMIN_PASSWORD));
  console.log(`[db] Seeded admin account: ${ADMIN_EMAIL}`);
}

export function newSlug(firstName, lastName) {
  const base = `${firstName}-${lastName}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  let slug = base;
  // Add a short suffix on collision so profile links stay unique.
  while (db.prepare('SELECT 1 FROM players WHERE slug = ?').get(slug)) {
    slug = `${base}-${randomBytes(2).toString('hex')}`;
  }
  return slug;
}
