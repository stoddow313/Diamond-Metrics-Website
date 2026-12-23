// Facility upload workspaces through the HTTP API, against the brief's GMB
// pilot acceptance criteria: a reusable set-up in Command, several named users
// sharing one workspace, five team-specific rosters, one event, sixteen-plus
// game records with their own lineups and pitchers, uploads with resume, the
// intake queue filtered by facility and event, identity confirmed once and
// reused, revocation, and isolation between facilities.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TEST_DB = `/tmp/dm-facility-${process.pid}.db`;
process.env.DM_DB_PATH = TEST_DB;
process.env.DM_STORAGE = 'local';
process.env.DM_MEDIA_DIR = `/tmp/dm-facility-${process.pid}-store`;
process.env.DM_LOG_SILENT = '1';
process.env.DM_RATE_LIMITS = '0';
delete process.env.RESEND_API_KEY;
delete process.env.DM_EMAIL_FROM;

const { startIntakeApp } = await import('./intakeTestHarness.js');
const { parseRosterPaste, readLineup, gameReadiness, readTeam, teamLabel } = await import('./facilityLogic.js');

let h, db, call, admin, fulfillment;
let gmb, other, oldTeam, legacyPlayer;
const gmbTeams = [];
const users = {};

const TERMS = { uses: { analysis: true, results: true, improvement: false }, contact_permission: true, retention_ack: true, guide_ack: true, attest: true };

async function invite(facilityId, email, role = 'member', as = admin) {
  const r = await call('POST', `/api/command/facilities/${facilityId}/users`, { token: as.token, body: { email, role } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const claim = await call('POST', `/api/staff-invites/${r.body.token}/claim`, { body: { name: email.split('@')[0].replace('.', ' '), password: 'facility-pass-1' } });
  assert.equal(claim.status, 201, JSON.stringify(claim.body));
  return { token: claim.body.token, email };
}

async function upload(token, slug, gameId, { name = 'game.mp4', view = 'behind_home', bytes = Buffer.from(`video ${name} ${Math.random()}`), kind = 'video', stopAfterPart = null, partSize = null } = {}) {
  const reg = await call('POST', `/api/facility/${slug}/games/${gameId}/files`, {
    token, body: { kind, camera_view: kind === 'video' ? view : '', original_name: name, size_bytes: bytes.length, content_hash: h.fingerprint(bytes), mime_type: kind === 'video' ? 'video/mp4' : 'application/pdf' },
  });
  if (reg.status >= 400 || !reg.body.upload) return reg;
  const size = partSize || reg.body.upload.part_size;
  const done = new Set((reg.body.upload.uploaded_parts || []).map(p => p.partNumber));
  const parts = [];
  let sent = 0;
  for (let offset = 0, part = 1; offset < bytes.length; offset += size, part++) {
    if (done.has(part)) { parts.push({ partNumber: part }); continue; }
    if (stopAfterPart != null && sent >= stopAfterPart) return { ...reg, interrupted: true };
    const r = await call('POST', `/api/facility/${slug}/files/${reg.body.file.id}/parts/${part}`, { token, raw: bytes.subarray(offset, offset + size) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    parts.push({ partNumber: part });
    sent++;
  }
  const fin = await call('POST', `/api/facility/${slug}/files/${reg.body.file.id}/complete`, { token, body: { uploadId: reg.body.upload.uploadId, parts } });
  return { ...fin, registered: reg.body };
}

before(async () => {
  h = await startIntakeApp();
  ({ db, call } = h);
  admin = h.internal('admin', 'Wes Admin');
  fulfillment = h.internal('fulfillment', 'Will Fulfillment');
  // An existing team profile with a rostered player, from before the portal.
  const org = db.prepare("INSERT INTO organizations (name) VALUES ('GMB Legacy Club')").run().lastInsertRowid;
  oldTeam = db.prepare("INSERT INTO teams (organization_id, name, slug, age_group) VALUES (?, 'GMB 14U', 'gmb-14u', '14U')").run(org).lastInsertRowid;
  legacyPlayer = db.prepare("INSERT INTO players (first_name, last_name, slug, is_public, grad_year) VALUES ('Lane', 'Legacy', 'lane-legacy', 0, 2030)").run().lastInsertRowid;
  db.prepare("INSERT INTO roster_memberships (team_id, player_id, jersey, start_date) VALUES (?, ?, '21', '2026-01-01')").run(oldTeam, legacyPlayer);
});

after(async () => {
  await h.close();
  db.close();
  fs.rmSync(process.env.DM_MEDIA_DIR, { recursive: true, force: true });
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) fs.rmSync(f, { force: true });
});

// ── Pure rules ───────────────────────────────────────────────────────────
test('a pasted roster reads jersey, name and positions in the common shapes', () => {
  const { players, skipped } = parseRosterPaste('12 Sam Smith SS\n#4 Lee, Jordan\nAlex Kim, 7\nMaria De La Cruz 22 C\n9\tChris Doe\tP/1B\nO\'Neil, Shay #3 OF\nTy Walker INF\nPat');
  assert.deepEqual(players.map(p => [p.jersey, p.first_name, p.last_name, p.positions]), [
    ['12', 'Sam', 'Smith', 'SS'], ['4', 'Jordan', 'Lee', ''], ['7', 'Alex', 'Kim', ''], ['22', 'Maria', 'De La Cruz', 'C'], ['9', 'Chris', 'Doe', 'P, 1B'],
    ['3', 'Shay', "O'Neil", 'OF'], ['', 'Ty', 'Walker', 'IF'],
  ]);
  assert.deepEqual(skipped, ['Pat']);
});

test('a lineup keeps batting order, bench, positions and pitchers; other teams’ players drop off', () => {
  const roster = new Map([[1, { id: 1, team_id: 10, first_name: 'A', last_name: 'One', jersey: '1', player_id: 77 }], [2, { id: 2, team_id: 10, first_name: 'B', last_name: 'Two', jersey: '2' }], [3, { id: 3, team_id: 99, first_name: 'C', last_name: 'Else', jersey: '3' }]]);
  const rows = readLineup({
    players: [{ roster_id: 2, position: 'p' }, { roster_id: 3 }, { roster_id: 1, position: 'SS', batting: false }, { first_name: 'Gus', last_name: 'Guest', jersey: '#40', position: 'CF' }],
    pitchers: [{ player: 0 }, { key: 'gguy' }, { player: 2, entered_inning: 5 }],
  }, { side: 'home', teamId: 10, roster });
  assert.deepEqual(rows.map(r => [r.first_name, r.batting_order, r.position, r.pitch_order, r.entered_inning, r.is_guest, r.player_id]), [
    ['B', 1, 'P', 1, 1, 0, null], ['A', null, 'SS', 2, 5, 0, 77], ['Gus', 2, 'CF', null, null, 1, null],
  ]);
  assert.equal(rows[2].jersey, '40');
  const missing = gameReadiness({ game: { home_team_id: 10, away_label: '' }, players: rows, files: [] }).map(m => m.code);
  assert.deepEqual(missing, ['event', 'game_date', 'away_team', 'rights', 'video']);
});

// ── Set-up in Command ────────────────────────────────────────────────────
test('staff set up GMB through the reusable flow: existing team linked with its roster, new teams created', async () => {
  const r = await call('POST', '/api/command/facilities', { token: fulfillment.token, body: { name: 'GMB Baseball', slug: 'gmb', contact_name: 'Gail Manager', contact_email: 'gail@gmb.test', team_ids: [oldTeam] } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  gmb = r.body.facility;
  assert.equal(gmb.slug, 'gmb');
  for (const [name, age] of [['GMB 8U', '8U'], ['GMB 10U', '10U'], ['GMB 12U', '12U'], ['GMB 16U', '16U']]) {
    const t = await call('POST', `/api/command/facilities/${gmb.id}/teams`, { token: admin.token, body: { new_team: { name, age_group: age } } });
    assert.equal(t.status, 201, JSON.stringify(t.body));
  }
  const o = await call('GET', `/api/command/facilities/${gmb.id}`, { token: admin.token });
  assert.equal(o.body.teams.length, 5);
  gmbTeams.push(...o.body.teams);
  assert.deepEqual(gmbTeams.map(t => t.age_group), ['8U', '10U', '12U', '14U', '16U'], 'sorted youngest first');
  const fourteen = gmbTeams.find(t => t.id === oldTeam);
  assert.equal(fourteen.players, 1, 'the canonical roster is copied in');
  assert.equal(fourteen.confirmed, 1);
  // New teams belong to the facility's own organization.
  const newTeam = db.prepare('SELECT organization_id FROM teams WHERE id = ?').get(gmbTeams[0].id);
  assert.equal(newTeam.organization_id, db.prepare('SELECT organization_id FROM facilities WHERE id = ?').get(gmb.id).organization_id);
  // Duplicate address refused; analysts can look but not create.
  assert.equal((await call('POST', '/api/command/facilities', { token: admin.token, body: { name: 'Other', slug: 'gmb' } })).status, 409);
  assert.equal((await call('POST', '/api/command/facilities', { token: h.internal('analyst').token, body: { name: 'Nope' } })).status, 403);
  // A second facility, same feature, no code change.
  const second = await call('POST', '/api/command/facilities', { token: admin.token, body: { name: 'Canyon Academy', team_ids: [oldTeam] } });
  assert.equal(second.status, 201);
  other = second.body.facility;
  assert.equal(other.slug, 'canyon-academy');
});

test('two named GMB users share one workspace; strangers, other facilities and customers get nothing', async () => {
  users.gail = await invite(gmb.id, 'gail@gmb.test', 'admin');
  users.max = await invite(gmb.id, 'max.coach@gmb.test');
  users.canyon = await invite(other.id, 'ann@canyon.test', 'admin');
  const a = await call('GET', '/api/facility/gmb', { token: users.gail.token });
  const b = await call('GET', '/api/facility/gmb', { token: users.max.token });
  assert.equal(a.status, 200);
  assert.deepEqual(a.body.teams, b.body.teams);
  assert.equal(a.body.viewer.can_manage_users, true);
  assert.equal(b.body.viewer.can_manage_users, false);
  assert.equal(a.body.users.length, 2);
  assert.ok(a.body.users[0].link === null || typeof a.body.users[0].link === 'object', 'admins see invite links');
  assert.equal(b.body.users[0].link, undefined, 'members do not');
  assert.equal((await call('GET', '/api/facility/gmb', { token: users.canyon.token })).status, 404, 'another facility’s user');
  assert.equal((await call('GET', '/api/facility/nope', { token: users.gail.token })).status, 404);
  assert.equal((await call('GET', '/api/facility/gmb')).status, 401);
  const parent = await h.customer();
  assert.equal((await call('GET', '/api/facility/gmb', { token: parent.token })).status, 404, 'a self-serve customer login');
  // Diamond Metrics staff can open any workspace.
  const staffView = await call('GET', '/api/facility/gmb', { token: fulfillment.token });
  assert.equal(staffView.status, 200);
  assert.equal(staffView.body.viewer.kind, 'internal');
  // The staff portal lists the workspace.
  assert.deepEqual((await call('GET', '/api/facility-memberships', { token: users.max.token })).body.facilities.map(f => f.slug), ['gmb']);
  // Members cannot manage people.
  assert.equal((await call('POST', '/api/facility/gmb/users', { token: users.max.token, body: { email: 'x@gmb.test' } })).status, 403);
});

test('five separate team rosters (~47 players); the same athlete may be on two teams', async () => {
  const sizes = [9, 10, 9, 9, 9];   // + the copied 14U player = 47
  for (const [i, team] of gmbTeams.entries()) {
    const word = ['Eight', 'Ten', 'Twelve', 'Fourteen', 'Sixteen'][i];
    const text = Array.from({ length: sizes[i] }, (_, n) => `${n + 1} Kid${String.fromCharCode(65 + n)} ${word}team${n % 2 ? ' SS' : ''}`).join('\n');
    const parsed = (await call('POST', '/api/facility/gmb/roster/parse', { token: users.gail.token, body: { text } })).body;
    assert.equal(parsed.players.length, sizes[i]);
    const r = await call('POST', `/api/facility/gmb/teams/${team.id}/roster`, { token: users.max.token, body: { players: parsed.players } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  // The same athlete on two teams keeps two team-specific rows.
  await call('POST', `/api/facility/gmb/teams/${gmbTeams[1].id}/roster`, { token: users.max.token, body: { first_name: 'Dual', last_name: 'Player', jersey: '44' } });
  await call('POST', `/api/facility/gmb/teams/${gmbTeams[2].id}/roster`, { token: users.max.token, body: { first_name: 'Dual', last_name: 'Player', jersey: '5' } });
  const dup = await call('POST', `/api/facility/gmb/teams/${gmbTeams[2].id}/roster`, { token: users.max.token, body: { first_name: 'dual', last_name: 'player' } });
  assert.deepEqual(dup.body.duplicates, ['dual player']);
  const home = (await call('GET', '/api/facility/gmb', { token: users.gail.token })).body;
  assert.equal(home.teams.reduce((n, t) => n + t.players, 0), 49);
  const r12 = (await call('GET', `/api/facility/gmb/teams/${gmbTeams[2].id}`, { token: users.gail.token })).body.roster;
  assert.ok(r12.every(p => !p.first_name.startsWith('Kid') || p.last_name === 'Twelveteam'), 'each roster holds only its own team');
  // Canyon sees its own copy of the shared team, not GMB's additions.
  const canyonTeam = (await call('GET', `/api/facility/canyon-academy/teams/${oldTeam}`, { token: users.canyon.token })).body.roster;
  assert.equal(canyonTeam.length, 1);
  assert.equal((await call('GET', `/api/facility/gmb/teams/${oldTeam}`, { token: users.canyon.token })).status, 404);
});

let event;
test('one event with the five teams and their divisions', async () => {
  const r = await call('POST', '/api/facility/gmb/events', {
    token: users.gail.token,
    body: { name: 'GMB Winter Classic', start_date: '2026-12-27', end_date: '2026-12-30', location: 'GMB Fieldhouse', teams: gmbTeams.map(t => ({ team_id: t.id, division: t.age_group })) },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  event = r.body.event;
  assert.equal(event.teams.length, 5);
  assert.equal((await call('POST', '/api/facility/gmb/events', { token: users.gail.token, body: { name: 'Bad', teams: [{ team_id: 999999 }] } })).status, 400);
});

const lineupFor = (roster, n = 9) => ({
  players: roster.slice(0, n).map((p, i) => ({ roster_id: p.id, position: ['P', 'C', '1B', '2B', '3B', 'SS', 'LF', 'CF', 'RF'][i] || '' })),
  pitchers: [{ key: `r${roster[0].id}` }, { key: `r${roster[1].id}`, entered_inning: 4 }],
});

let firstGame;
test('sixteen-plus game records, each tied to the event and two teams, with no cap', async () => {
  const rosters = {};
  for (const t of gmbTeams) rosters[t.id] = (await call('GET', `/api/facility/gmb/teams/${t.id}`, { token: users.gail.token })).body.roster;
  for (let i = 0; i < 17; i++) {
    const team = gmbTeams[i % 5];
    const c = await call('POST', '/api/facility/gmb/games', { token: i % 2 ? users.max.token : users.gail.token, body: { event_id: event.id, game_date: '2026-12-28', home_team_id: team.id, away_label: `Opponent ${i}` } });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const s = await call('PUT', `/api/facility/gmb/games/${c.body.game.id}`, {
      token: users.gail.token,
      body: { details: { division: team.age_group, field: `Field ${i % 3 + 1}`, game_number: String(i + 1), gamechanger_url: 'web.gc.com/teams/abc/schedule/xyz' }, lineups: { home: lineupFor(rosters[team.id], Math.min(9, rosters[team.id].length)), away: { players: [{ first_name: 'Opp', last_name: `Batter${i}`, jersey: '1' }] } } },
    });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    if (i === 0) firstGame = s.body;
  }
  const list = (await call('GET', '/api/facility/gmb/games', { token: users.max.token })).body.games;
  assert.equal(list.length, 17);
  assert.ok(list.every(g => g.event.id === event.id && g.home.team_id && g.away.name.startsWith('Opponent')));
  assert.equal((await call('GET', `/api/facility/gmb/games?team=${gmbTeams[0].id}`, { token: users.max.token })).body.games.length, 4);
  // The stored game: the exact GameChanger link, order, positions, pitchers.
  assert.equal(firstGame.game.gamechanger_url, 'https://web.gc.com/teams/abc/schedule/xyz');
  const home = firstGame.sides[0];
  assert.equal(home.players.length, 9);
  assert.deepEqual(home.players.slice(0, 2).map(p => p.position), ['P', 'C']);
  assert.deepEqual(home.pitchers.map(p => p.entered_inning), [1, 4]);
  assert.equal(firstGame.sides[1].players[0].is_guest, true);
  assert.deepEqual(firstGame.warnings.map(w => w.code), ['away_no_pitcher']);
});

test('a later roster edit never rewrites an earlier game', async () => {
  const home = firstGame.sides[0];
  const p = home.players[0];
  const r = await call('PUT', `/api/facility/gmb/roster/${p.roster_id}`, { token: users.gail.token, body: { first_name: 'Renamed', jersey: '99' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const again = (await call('GET', `/api/facility/gmb/games/${firstGame.game.id}`, { token: users.gail.token })).body;
  assert.equal(again.sides[0].players[0].first_name, p.first_name);
  assert.equal(again.sides[0].players[0].jersey, p.jersey);
  // Removing a player from the roster keeps them on games already recorded.
  await call('DELETE', `/api/facility/gmb/roster/${p.roster_id}`, { token: users.gail.token });
  assert.equal((await call('GET', `/api/facility/gmb/games/${firstGame.game.id}`, { token: users.gail.token })).body.sides[0].players.length, 9);
  await call('POST', `/api/facility/gmb/roster/${p.roster_id}/restore`, { token: users.gail.token });
});

test('two people on one game: a stale save names who changed it first', async () => {
  const base = firstGame.game.updated_at;
  const fresh = await call('PUT', `/api/facility/gmb/games/${firstGame.game.id}`, { token: users.gail.token, body: { base_updated_at: base, details: { start_time: '09:30' } } });
  assert.equal(fresh.status, 200);
  db.prepare("UPDATE facility_games SET updated_at = datetime('now', '+1 minute') WHERE id = ?").run(firstGame.game.id);
  const stale = await call('PUT', `/api/facility/gmb/games/${firstGame.game.id}`, { token: users.max.token, body: { base_updated_at: base, details: { start_time: '10:00' } } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'edit_conflict');
  assert.match(stale.body.error, /gail/);
});

test('upload with resume, submit, and the game lands in Will’s queue filtered by facility and event', async () => {
  const gid = firstGame.game.id;
  assert.equal((await upload(users.max.token, 'gmb', gid)).status, 409, 'terms first');
  const terms = await call('GET', `/api/facility/gmb/games/${gid}/terms`, { token: users.max.token });
  assert.match(terms.body.terms.attestation, /represent the event or organization/);
  const acc = await call('POST', `/api/facility/gmb/games/${gid}/rights`, { token: users.max.token, body: TERMS });
  assert.equal(acc.status, 201, JSON.stringify(acc.body));
  assert.equal(acc.body.submission.rights.role, 'director');
  const rights = db.prepare('SELECT r.*, a.email FROM intake_rights r JOIN customer_accounts a ON a.id = r.account_id WHERE r.submission_id = (SELECT submission_id FROM facility_games WHERE id = ?)').get(gid);
  assert.equal(rights.email, 'max.coach@gmb.test', 'consent is recorded against the person who accepted');
  // An interrupted upload resumes from the parts already stored.
  const bytes = Buffer.alloc(300, 7);
  const first = await upload(users.max.token, 'gmb', gid, { bytes, partSize: 100, stopAfterPart: 1 });
  assert.equal(first.interrupted, true);
  const again = await upload(users.max.token, 'gmb', gid, { bytes, partSize: 100 });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.registered.resumed, true);
  // Another facility's user cannot touch the file.
  assert.equal((await call('POST', `/api/facility/gmb/files/${again.registered.file.id}/pause`, { token: users.canyon.token })).status, 404);
  assert.equal((await call('POST', `/api/facility/canyon-academy/files/${again.registered.file.id}/pause`, { token: users.canyon.token })).status, 404);
  const sc = await upload(users.gail.token, 'gmb', gid, { kind: 'scorecard', name: 'gc-export.pdf' });
  assert.equal(sc.status, 200, JSON.stringify(sc.body));
  const sub = await call('POST', `/api/facility/gmb/games/${gid}/submit`, { token: users.gail.token });
  assert.equal(sub.status, 200, JSON.stringify(sub.body));
  assert.equal(sub.body.submission.status.key, 'processing');
  assert.equal(sub.body.can.submit, false);
  const q = await call('GET', `/api/command/intake?facility=${gmb.id}&event=${event.id}`, { token: fulfillment.token });
  assert.equal(q.status, 200);
  assert.equal(q.body.rows.length, 1);
  assert.equal(q.body.rows[0].facility.slug, 'gmb');
  assert.equal(q.body.events.length, 1);
  assert.equal(q.body.teams.length, 5);
  assert.equal(q.body.counts.needs_identity_review, 1, 'the unconfirmed players need staff');
  assert.equal((await call('GET', `/api/command/intake?facility=${other.id}`, { token: fulfillment.token })).body.rows.length, 0);
  assert.equal((await call('GET', `/api/command/intake?team=${gmbTeams[0].id}`, { token: fulfillment.token })).body.rows.length, 1);
  // The record shows the game: event, both sides, order and pitchers.
  const rec = (await call('GET', `/api/command/intake/${q.body.rows[0].id}`, { token: fulfillment.token })).body;
  assert.equal(rec.facility.event.name, 'GMB Winter Classic');
  assert.equal(rec.facility.sides[0].batting.length, 9);
  assert.equal(rec.facility.sides[0].pitchers.length, 2);
  assert.equal(rec.facility.game.gamechanger_url, 'https://web.gc.com/teams/abc/schedule/xyz');
  assert.equal(rec.athletes.length, 10);
});

// Intake email to a facility user names the game and links into the
// workspace, never the customer /submissions pages (off in production).
test('facility emails name the game and link to it in the workspace', async () => {
  const gid = firstGame.game.id;
  const sub = db.prepare('SELECT s.* FROM intake_submissions s JOIN facility_games g ON g.submission_id = s.id WHERE g.id = ?').get(gid);
  const receipt = db.prepare("SELECT email_status FROM intake_notifications WHERE submission_id = ? AND event_key = 'submission_received'").get(sub.id);
  assert.equal(receipt?.email_status, 'skipped', 'submitting recorded a receipt (sent once email is configured)');

  const { emitIntakeNotification, intakeEmailTarget } = await import('./notifications.js');
  const home = firstGame.sides[0].name;
  assert.ok(home);
  const target = intakeEmailTarget(db, sub);
  assert.equal(target.ref, `${home} vs Opponent 0 (Dec 28)`);
  assert.match(target.url, new RegExp(`/facility/gmb/games/${gid}$`));
  assert.deepEqual(intakeEmailTarget(db, { id: -1, public_id: 'DM-ABC123' }),
    { ref: 'DM-ABC123', what: 'submission DM-ABC123', url: 'http://localhost:5173/submissions/DM-ABC123' }, 'customer submissions are unchanged');

  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://api.resend.com/')) return realFetch(url, init);
    sent.push(JSON.parse(init.body));
    return new Response('{"id":"email_test"}', { status: 200 });
  };
  process.env.RESEND_API_KEY = 're_test_facility';
  process.env.DM_EMAIL_FROM = 'Diamond Metrics <noreply@example.test>';
  try {
    const id = emitIntakeNotification(db, { submissionId: sub.id, eventKey: 'action_required', payload: { message: 'Please add the third-base view.' } });
    for (let i = 0; i < 50 && db.prepare('SELECT email_status FROM intake_notifications WHERE id = ?').get(id).email_status === 'queued'; i++) {
      await new Promise(r => setTimeout(r, 10));
    }
    assert.equal(db.prepare('SELECT email_status FROM intake_notifications WHERE id = ?').get(id).email_status, 'sent');
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.RESEND_API_KEY;
    delete process.env.DM_EMAIL_FROM;
  }
  assert.equal(sent.length, 1);
  const [mail] = sent;
  assert.deepEqual(mail.to, ['gail@gmb.test'], 'the person who submitted the game');
  assert.equal(mail.subject, `Action needed on the ${home} vs Opponent 0 game (Dec 28)`);
  assert.ok(mail.text.includes('Please add the third-base view.'));
  assert.ok(mail.text.includes(target.url));
  assert.ok(!mail.text.includes('/submissions/'));
});

test('confirming a roster player once links them on every game that names them', async () => {
  const team = gmbTeams[0];
  const roster = (await call('GET', `/api/command/facilities/${gmb.id}/teams/${team.id}/roster`, { token: fulfillment.token })).body.roster;
  const target = roster.find(r => r.first_name !== 'Renamed' && !r.player_id && r.last_name === 'Eightteam');
  const id = db.prepare("INSERT INTO players (first_name, last_name, slug, is_public) VALUES (?, ?, 'target-kid', 0)").run(target.first_name, target.last_name).lastInsertRowid;
  const r = await call('POST', `/api/command/facility-roster/${target.id}/identity`, { token: fulfillment.token, body: { action: 'link', player_id: id } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // The submitted game's athlete is linked through the intake decision (audited)…
  const submitted = db.prepare("SELECT a.* FROM intake_athletes a JOIN intake_submissions s ON s.id = a.submission_id WHERE a.facility_roster_id = ? AND s.status != 'draft'").get(target.id);
  assert.equal(submitted.player_id, id);
  assert.equal(submitted.resolution, 'linked_existing');
  assert.ok(db.prepare("SELECT 1 FROM intake_events WHERE submission_id = ? AND event_type = 'identity_linked_existing'").get(submitted.submission_id));
  // …drafts update in place, and the canonical roster gains the membership.
  const draftLinks = db.prepare("SELECT a.player_id FROM intake_athletes a JOIN intake_submissions s ON s.id = a.submission_id WHERE a.facility_roster_id = ? AND s.status = 'draft'").all(target.id);
  assert.ok(draftLinks.length >= 1 && draftLinks.every(a => a.player_id === id));
  assert.ok(db.prepare("SELECT 1 FROM roster_memberships WHERE team_id = ? AND player_id = ? AND status = 'active'").get(team.id, id));
  // A new game starts already linked.
  const c = await call('POST', '/api/facility/gmb/games', { token: users.gail.token, body: { event_id: event.id, home_team_id: team.id, away_team_id: gmbTeams[1].id } });
  await call('PUT', `/api/facility/gmb/games/${c.body.game.id}`, { token: users.gail.token, body: { lineups: { home: { players: [{ roster_id: target.id }] }, away: { players: [] } } } });
  assert.equal(db.prepare('SELECT resolution FROM intake_athletes WHERE facility_roster_id = ? AND submission_id = (SELECT submission_id FROM facility_games WHERE id = ?)').get(target.id, c.body.game.id).resolution, 'linked_existing');
  // The other way round: Will resolving an athlete on a record confirms the roster row.
  const rec = db.prepare("SELECT a.* FROM intake_athletes a WHERE a.submission_id = ? AND a.resolution = 'pending' AND a.facility_roster_id IS NOT NULL").get(submitted.submission_id);
  const made = await call('POST', `/api/command/intake/${submitted.submission_id}/athletes/${rec.id}/resolve`, { token: fulfillment.token, body: { action: 'new_player', note: 'Teammates share a surname in this test; none is this player.' } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.ok(db.prepare('SELECT player_id FROM facility_roster WHERE id = ?').get(rec.facility_roster_id).player_id);
  // The opponent's guests clear in one action, and the game is ready for a job.
  const guests = await call('POST', `/api/command/intake/${submitted.submission_id}/athletes/guests`, { token: fulfillment.token, body: {} });
  assert.equal(guests.status, 200, JSON.stringify(guests.body));
  assert.ok(guests.body.athletes.every(a => !['pending', 'deferred'].includes(a.resolution)));
  assert.equal(guests.body.submission.status, 'ready_for_job');
});

test('after a job starts the facility can no longer edit the game; Diamond Metrics staff still can', async () => {
  const subId = db.prepare('SELECT submission_id FROM facility_games WHERE id = ?').get(firstGame.game.id).submission_id;
  const job = await call('POST', `/api/command/intake/${subId}/create-job`, { token: fulfillment.token, body: { team_id: gmbTeams[0].id } });
  assert.equal(job.status, 201, JSON.stringify(job.body));
  const view = (await call('GET', `/api/facility/gmb/games/${firstGame.game.id}`, { token: users.gail.token })).body;
  assert.equal(view.editable, false);
  assert.equal(view.submission.status.key, 'analysis');
  assert.equal((await call('PUT', `/api/facility/gmb/games/${firstGame.game.id}`, { token: users.gail.token, body: { details: { notes: 'late change' } } })).status, 409);
  const staff = await call('PUT', `/api/facility/gmb/games/${firstGame.game.id}`, { token: fulfillment.token, body: { details: { home_score: 6, away_score: 4 } } });
  assert.equal(staff.status, 200, JSON.stringify(staff.body));
  assert.ok(db.prepare("SELECT 1 FROM intake_events WHERE submission_id = ? AND event_type = 'facility_game_updated' AND actor_kind = 'staff'").get(subId));
  // A message to Diamond Metrics goes on the record's timeline.
  const msg = await call('POST', `/api/facility/gmb/games/${firstGame.game.id}/reply`, { token: users.max.token, body: { message: 'Pitcher change was in the 4th, not 5th.' } });
  assert.equal(msg.status, 201, JSON.stringify(msg.body));
});

test('removing a user revokes access at once and keeps every record; reissue resets a password', async () => {
  const before = (await call('GET', '/api/facility/gmb', { token: users.gail.token })).body;
  const max = before.users.find(u => u.email === 'max.coach@gmb.test');
  // A claimed login gets a reset link; the old sessions end when it is used.
  const re = await call('POST', `/api/facility/gmb/users/${max.id}/reissue`, { token: users.gail.token });
  assert.equal(re.status, 200);
  assert.equal(re.body.reset, true);
  const info = await call('GET', `/api/staff-invites/${re.body.token}`);
  assert.equal(info.body.reset, true);
  assert.deepEqual(info.body.facilities.map(f => f.slug), ['gmb']);
  const claimed = await call('POST', `/api/staff-invites/${re.body.token}/claim`, { body: { name: 'Max Coach', password: 'new-password-22' } });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  assert.equal((await call('GET', '/api/facility/gmb', { token: users.max.token })).status, 401, 'old session ended');
  const login = await call('POST', '/api/auth/login', { body: { email: 'max.coach@gmb.test', password: 'new-password-22' } });
  assert.equal(login.status, 200);
  users.max.token = login.body.token;
  // Admins cannot remove themselves; removing Max ends his access, not his games.
  const gail = before.users.find(u => u.email === 'gail@gmb.test');
  assert.equal((await call('DELETE', `/api/facility/gmb/users/${gail.id}`, { token: users.gail.token })).status, 409);
  const gamesBefore = before.games.length;
  assert.equal((await call('DELETE', `/api/command/facility-users/${max.id}`, { token: admin.token })).status, 200);
  assert.equal((await call('GET', '/api/facility/gmb', { token: users.max.token })).status, 404);
  assert.equal((await call('GET', `/api/facility/gmb/games/${firstGame.game.id}`, { token: users.max.token })).status, 404);
  const after = (await call('GET', '/api/facility/gmb', { token: users.gail.token })).body;
  assert.equal(after.games.length, gamesBefore);
  assert.ok(after.activity.some(a => a.action === 'user_removed'));
});

test('staff attach known history by hand; the facility finds it next to its own games', async () => {
  const jobId = db.prepare('SELECT id FROM cmd_jobs ORDER BY id LIMIT 1').get().id;
  const r = await call('POST', `/api/command/facilities/${gmb.id}/history`, { token: fulfillment.token, body: { job_id: jobId, event_id: event.id } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal((await call('POST', `/api/command/facilities/${gmb.id}/history`, { token: fulfillment.token, body: { job_id: jobId } })).status, 409);
  const parent = await h.customer();
  const pid = await h.draft(parent.token);
  await h.upload(parent.token, pid);
  await call('POST', `/api/intake/submissions/${pid}/submit`, { token: parent.token });
  const s = await call('POST', `/api/command/facilities/${gmb.id}/history`, { token: fulfillment.token, body: { submission: pid } });
  assert.equal(s.status, 201, JSON.stringify(s.body));
  const home = (await call('GET', '/api/facility/gmb', { token: users.gail.token })).body;
  assert.deepEqual(home.history.map(x => x.kind).sort(), ['job', 'submission']);
  assert.equal((await call('POST', `/api/command/facilities/${other.id}/history`, { token: fulfillment.token, body: { submission: pid } })).status, 409, 'one facility per record');
});

// ── A facility runs its own team list ────────────────────────────────────
const putTeam = (id, body, token = users.gail.token, slug = 'gmb') => call('PUT', `/api/facility/${slug}/teams/${id}`, { token, body });
const gameOf = async (id, token = users.gail.token) => (await call('GET', `/api/facility/gmb/games/${id}`, { token })).body;
const lineupOf = v => v.sides.map(s => [s.players.map(p => [p.roster_id, p.first_name, p.last_name, p.jersey, p.position, p.batting]), s.pitchers]);

// A complete game between two teams, sent to Diamond Metrics.
async function submittedGame({ home, away, division = '' }) {
  const token = users.gail.token;
  const c = await call('POST', '/api/facility/gmb/games', { token, body: { event_id: event.id, game_date: '2026-12-29', home_team_id: home, ...(typeof away === 'number' ? { away_team_id: away } : { away_label: away }), division } });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  const id = c.body.game.id;
  const lineups = {};
  for (const [side, team] of [['home', home], ['away', away]]) {
    if (typeof team === 'number') lineups[side] = lineupFor((await call('GET', `/api/facility/gmb/teams/${team}`, { token })).body.roster, 9);
  }
  const s = await call('PUT', `/api/facility/gmb/games/${id}`, { token, body: { lineups } });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal((await call('POST', `/api/facility/gmb/games/${id}/rights`, { token, body: TERMS })).status, 201);
  assert.equal((await upload(token, 'gmb', id)).status, 200);
  return { id, submit: () => call('POST', `/api/facility/gmb/games/${id}/submit`, { token }) };
}
const subRow = gameId => db.prepare('SELECT s.* FROM intake_submissions s JOIN facility_games g ON g.submission_id = s.id WHERE g.id = ?').get(gameId);

test('team names and age divisions read the same however they are typed', () => {
  assert.deepEqual(readTeam({ name: '  GMB   9U ', age_group: '9 u' }), { name: 'GMB 9U', age_group: '9U' });
  assert.deepEqual(readTeam({ age_group: 'Varsity' }, { name: 'Huskers', age_group: '18U' }), { name: 'Huskers', age_group: 'Varsity' });
  assert.throws(() => readTeam({ name: ' ' }), /Name the team/);
  assert.equal(teamLabel({ name: 'GMB 12U', age_group: '12U' }), 'GMB 12U');
  assert.equal(teamLabel({ name: 'Huskers', age_group: '12U' }), 'Huskers · 12U');
});

test('a facility admin adds a team in the facility’s own organization; members and other facilities cannot', async () => {
  users.mia = await invite(gmb.id, 'mia.member@gmb.test');
  const body = { name: 'GMB 9U', age_group: '9u' };
  assert.equal((await call('POST', '/api/facility/gmb/teams', { token: users.mia.token, body })).status, 403);
  assert.equal((await call('POST', '/api/facility/gmb/teams', { token: users.canyon.token, body })).status, 404);
  assert.equal((await call('GET', '/api/facility/gmb', { token: users.mia.token })).body.viewer.can_manage_teams, false);
  assert.equal((await call('POST', '/api/facility/gmb/teams', { token: users.gail.token, body: { name: '  ' } })).status, 400);
  const r = await call('POST', '/api/facility/gmb/teams', { token: users.gail.token, body });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual([r.body.team.name, r.body.team.age_group, r.body.team.status, r.body.team.shared, r.body.team.players], ['GMB 9U', '9U', 'active', false, 0]);
  const row = db.prepare('SELECT * FROM teams WHERE id = ?').get(r.body.team.id);
  assert.equal(row.organization_id, gmb.organization_id);
  const audit = db.prepare("SELECT * FROM cmd_review_actions WHERE target_table = 'teams' AND target_id = ?").get(row.id);
  assert.equal(audit.actor_id, null, 'a facility login is never recorded as a staff account');
  assert.match(audit.note, /created by gail in the GMB Baseball workspace/);
  assert.equal((await call('POST', '/api/facility/gmb/teams', { token: users.gail.token, body: { name: 'gmb 9u' } })).status, 409, 'two active teams never read the same');
  // It is a normal team at once: a member fills its roster and starts a game.
  const add = await call('POST', `/api/facility/gmb/teams/${row.id}/roster`, { token: users.mia.token, body: { first_name: 'Nina', last_name: 'Nine', jersey: '9' } });
  assert.equal(add.status, 201, JSON.stringify(add.body));
  assert.equal((await call('POST', '/api/facility/gmb/games', { token: users.mia.token, body: { event_id: event.id, home_team_id: row.id } })).status, 201);
  assert.equal((await putTeam(row.id, { name: 'Mine now' }, users.mia.token)).status, 403);
  assert.equal((await putTeam(row.id, { name: 'Mine now' }, users.canyon.token)).status, 404);
  assert.equal((await putTeam(row.id, { name: 'Mine now' }, users.canyon.token, 'canyon-academy')).status, 404, 'not a team of that facility');
});

test('renaming, moving and archiving a team never rewrite a submitted game', async () => {
  const twelve = gmbTeams.find(t => t.name === 'GMB 12U');
  const ten = gmbTeams.find(t => t.name === 'GMB 10U');
  const sent = await submittedGame({ home: twelve.id, away: ten.id });   // no division typed: it comes from the team
  assert.equal((await sent.submit()).status, 200);
  const draft = await submittedGame({ home: twelve.id, away: 'Vice' });   // ready, not sent
  const before = await gameOf(sent.id);
  const beforeSub = subRow(sent.id);
  assert.equal(before.sides[0].players.length, 9);
  assert.deepEqual([beforeSub.team_label, beforeSub.opponent_label, beforeSub.level], ['GMB 12U', 'GMB 10U', '12U']);

  const r = await putTeam(twelve.id, { name: 'GMB 13U Black', age_group: '13u' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.team.name, r.body.team.age_group, r.body.team.players], ['GMB 13U Black', '13U', 10], 'the roster stays');
  assert.equal(db.prepare('SELECT name FROM teams WHERE id = ?').get(twelve.id).name, 'GMB 13U Black', 'the facility’s own team is renamed everywhere');
  assert.equal(db.prepare('SELECT slug FROM teams WHERE id = ?').get(twelve.id).slug, 'gmb-12u', 'its address does not move');

  const check = async why => {
    const now = await gameOf(sent.id);
    assert.deepEqual(now.sides.map(s => s.name), ['GMB 12U', 'GMB 10U'], why);
    assert.deepEqual(lineupOf(now), lineupOf(before), why);
    const home = (await call('GET', '/api/facility/gmb', { token: users.gail.token })).body;
    assert.equal(home.games.find(g => g.id === sent.id).home.name, 'GMB 12U', why);
    const rec = (await call('GET', `/api/command/intake/${beforeSub.id}`, { token: fulfillment.token })).body;
    assert.deepEqual([rec.facility.sides[0].name, rec.submission.team_label, rec.submission.level], ['GMB 12U', 'GMB 12U', '12U'], why);
    assert.equal(rec.facility.sides[0].batting.length, 9, why);
    assert.ok(rec.athletes.filter(a => a.team_id === twelve.id).every(a => a.team_label === 'GMB 12U'), why);
    const { intakeEmailTarget } = await import('./notifications.js');
    assert.equal(intakeEmailTarget(db, beforeSub).ref, 'GMB 12U vs GMB 10U (Dec 29)', why);
    return home;
  };
  await check('after the rename');
  // The draft follows the team, and goes out under the name it has when sent.
  assert.equal((await gameOf(draft.id)).sides[0].name, 'GMB 13U Black');

  const a = await putTeam(twelve.id, { status: 'archived' });
  assert.equal(a.body.team.status, 'archived');
  const home = await check('after archiving');
  assert.ok(home.teams.some(t => t.id === twelve.id && t.status === 'archived' && t.players > 0), 'its roster is kept');
  // No new work for an archived team…
  assert.equal((await call('POST', '/api/facility/gmb/games', { token: users.gail.token, body: { home_team_id: twelve.id } })).status, 400);
  assert.equal((await call('POST', '/api/facility/gmb/events', { token: users.gail.token, body: { name: 'Spring', teams: [{ team_id: twelve.id }] } })).status, 400);
  // …but an event that already lists it still saves, and so does a game: a
  // correction to a submitted one keeps the name it was sent with.
  const ev = await call('PUT', `/api/facility/gmb/events/${event.id}`, { token: users.gail.token, body: { location: 'Main Fieldhouse', teams: event.teams } });
  assert.equal(ev.status, 200, JSON.stringify(ev.body));
  assert.equal(ev.body.event.teams.length, 5);
  assert.equal((await call('PUT', `/api/facility/gmb/games/${sent.id}`, { token: users.gail.token, body: { details: { home_score: 7 } } })).status, 200);
  await check('after a later correction');
  const late = await draft.submit();
  assert.equal(late.status, 200, JSON.stringify(late.body));
  const lateSub = subRow(draft.id);
  assert.deepEqual([lateSub.team_label, lateSub.level], ['GMB 13U Black', '13U']);
  assert.ok(db.prepare('SELECT team_label FROM intake_athletes WHERE submission_id = ? AND team_id = ?').all(lateSub.id, twelve.id).every(x => x.team_label === 'GMB 13U Black'));
  // A correction that puts another team on the side takes that team's name.
  const eight = gmbTeams.find(t => t.name === 'GMB 8U');
  await call('PUT', `/api/facility/gmb/games/${draft.id}`, { token: users.gail.token, body: { details: { home_team_id: eight.id } } });
  assert.deepEqual([(await gameOf(draft.id)).sides[0].name, subRow(draft.id).level], ['GMB 8U', '8U']);
});

test('an archived team’s name can be used again; restoring waits until the names differ', async () => {
  const old = gmbTeams.find(t => t.name === 'GMB 12U');   // now archived as GMB 13U Black
  const next = await call('POST', '/api/facility/gmb/teams', { token: users.gail.token, body: { name: 'GMB 13U Black', age_group: '13U' } });
  assert.equal(next.status, 201, JSON.stringify(next.body));
  assert.equal((await putTeam(old.id, { status: 'active' })).status, 409);
  assert.equal((await putTeam(old.id, { name: 'GMB 13U Black 2026' })).status, 200, 'an archived team can still be renamed');
  const back = await putTeam(old.id, { status: 'active' });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal((await putTeam(old.id, { status: 'gone' })).status, 400);
  const log = (await call('GET', `/api/command/facilities/${gmb.id}`, { token: admin.token })).body.activity.map(x => x.message);
  for (const m of ['GMB 12U renamed to GMB 13U Black', 'GMB 13U Black set to 13U', 'GMB 13U Black archived', 'GMB 13U Black 2026 restored']) assert.ok(log.includes(m), m);
});

test('a team others use too is renamed in this workspace only', async () => {
  const mine = await putTeam(oldTeam, { name: 'GMB Navy', age_group: '15U' });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.deepEqual([mine.body.team.shared, mine.body.team.name, mine.body.team.age_group, mine.body.team.record_name], [true, 'GMB Navy', '15U', 'GMB 14U']);
  const record = db.prepare('SELECT name, age_group FROM teams WHERE id = ?').get(oldTeam);
  assert.deepEqual(record, { name: 'GMB 14U', age_group: '14U' });
  const canyon = (await call('GET', '/api/facility/canyon-academy', { token: users.canyon.token })).body.teams[0];
  assert.deepEqual([canyon.name, canyon.age_group, canyon.status], ['GMB 14U', '14U', 'active']);
  // The workspace uses its own name throughout, including Will's queue filter.
  const g = await call('POST', '/api/facility/gmb/games', { token: users.gail.token, body: { event_id: event.id, home_team_id: oldTeam, away_label: 'Vice' } });
  assert.equal(g.body.sides[0].name, 'GMB Navy');
  assert.deepEqual([subRow(g.body.game.id).team_label, subRow(g.body.game.id).level], ['GMB Navy', '15U']);
  const home = (await call('GET', '/api/facility/gmb', { token: users.gail.token })).body;
  assert.ok(home.events.find(e => e.id === event.id).teams.some(t => t.name === 'GMB Navy'));
  assert.ok((await call('GET', `/api/command/intake?facility=${gmb.id}`, { token: fulfillment.token })).body.teams.some(t => t.name === 'GMB Navy'));
  // Archiving is this facility's decision alone.
  await putTeam(oldTeam, { status: 'archived' });
  assert.equal((await call('GET', '/api/facility/canyon-academy', { token: users.canyon.token })).body.teams[0].status, 'active');
  assert.equal(db.prepare('SELECT active FROM teams WHERE id = ?').get(oldTeam).active, 1);
  await putTeam(oldTeam, { status: 'active' });
});

test('an attached earlier game keeps the team name it was attached with', async () => {
  const link = db.prepare('SELECT h.*, j.team_id FROM facility_history_links h JOIN cmd_jobs j ON j.id = h.job_id WHERE h.facility_id = ?').get(gmb.id);
  assert.equal(link.team_name, 'GMB 8U');
  assert.equal((await putTeam(link.team_id, { name: 'GMB Minis' })).status, 200);
  const home = (await call('GET', '/api/facility/gmb', { token: users.gail.token })).body;
  assert.equal(home.history.find(x => x.kind === 'job').team, 'GMB 8U');
  await putTeam(link.team_id, { name: 'GMB 8U' });
});

// Games submitted before this shipped have no stored names: the first start
// after the update fills them in, before anyone can rename a team.
test('games submitted before the update get their team names on the next start', () => {
  const games = () => db.prepare("SELECT g.id, g.home_team_name, g.home_team_age, s.status FROM facility_games g JOIN intake_submissions s ON s.id = g.submission_id WHERE g.home_team_id IS NOT NULL ORDER BY g.id").all();
  const first = games().find(g => g.id === firstGame.game.id);
  db.prepare("UPDATE facility_games SET home_team_name = '', home_team_age = '' WHERE id = ?").run(first.id);
  execFileSync(process.execPath, ['--input-type=module', '-e', "const { db } = await import('./server/db.js'); db.close();"], { cwd: fileURLToPath(new URL('..', import.meta.url)), env: process.env });
  const after = games();
  assert.deepEqual(after.find(g => g.id === first.id), { ...first, home_team_name: 'GMB 8U', home_team_age: '8U' });
  assert.ok(after.filter(g => g.status === 'draft').every(g => g.home_team_name === ''), 'drafts keep following their team');
});

test('a paused workspace is read-only; an archived one closes to its users', async () => {
  await call('PUT', `/api/command/facilities/${gmb.id}`, { token: admin.token, body: { status: 'paused' } });
  const view = await call('GET', '/api/facility/gmb', { token: users.gail.token });
  assert.equal(view.status, 200);
  assert.equal(view.body.viewer.can_edit, false);
  assert.equal((await call('POST', '/api/facility/gmb/teams', { token: users.gail.token, body: { name: 'GMB 18U' } })).status, 409);
  assert.equal((await call('POST', '/api/facility/gmb/games', { token: users.gail.token, body: {} })).status, 409);
  await call('PUT', `/api/command/facilities/${gmb.id}`, { token: admin.token, body: { status: 'archived' } });
  assert.equal((await call('GET', '/api/facility/gmb', { token: users.gail.token })).status, 404);
  await call('PUT', `/api/command/facilities/${gmb.id}`, { token: admin.token, body: { status: 'active' } });
  assert.equal((await call('GET', '/api/facility/gmb', { token: users.gail.token })).status, 200);
});
