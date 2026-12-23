// Facility upload workspaces — data access and operations for the portal
// (facilityRoutes.js) and Command (facilityCommandRoutes.js). Each game is an
// intake submission underneath: uploads, consent, submission, Will's queue
// and identity review are the intake's own functions, called here with the
// facility user's contact account. Rules live in facilityLogic.js.
import {
  FACILITY_ROLES, BILLING, FACILITY_STATUSES, TEAM_STATUSES, SIDES, POSITIONS, checkSlug, slugFrom, readFacilityUser, readTeam, teamLabel, readRosterPlayer,
  readEvent, readGameDetails, readLineup, gameReadiness, gameWarnings, playerKey, sideTeam,
} from './facilityLogic.js';
import {
  INTAKE_PACKAGES, FILMING_GUIDES, newPublicId, rightsTerms, retentionDays, customerStatus, queueStage, safeJson, isoDate,
} from './intakeLogic.js';
import { addEvent, getAccount, provisionAccount, latestRights } from './intakeStore.js';
import { customerSubmissionView, submitSubmission, discardDraft } from './intakeService.js';
import { resolveAthlete } from './intakeFulfillment.js';
import { loadPlayerIndex, scorePlayerCandidates, isAmbiguous } from './intakeMatching.js';
import { gameLineups, gameSideNames, gameSideTeams, facilityTeamsById, TEAM_NAME, TEAM_AGE } from './facilityShared.js';
import { upsertStaffInvite } from './staffAccess.js';
import { revokeInvite } from './playerAccess.js';
import { slugify } from './rosterLogic.js';
import { newSlug } from './db.js';
import { randomBytes } from 'node:crypto';

const fail = (message, status = 400, extra = {}) => { throw Object.assign(new Error(message), { status, ...extra }); };
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const today = () => new Date().toISOString().slice(0, 10);
const DISCARDED = "NOT (s.status = 'closed' AND s.close_reason = 'customer_discarded_draft')";
const ageKey = t => [parseInt(String(t.age_group || ''), 10) || 999, String(t.name || '')];
const byAge = (a, b) => { const [x, y] = [ageKey(a), ageKey(b)]; return x[0] - y[0] || x[1].localeCompare(y[1]); };

// ── Who is looking ───────────────────────────────────────────────────────
export function facilityBySlug(db, slug) {
  return db.prepare('SELECT * FROM facilities WHERE slug = ?').get(String(slug || '').toLowerCase()) || null;
}

export function loadFacility(db, id) {
  const f = db.prepare('SELECT * FROM facilities WHERE id = ?').get(Number(id));
  if (!f) fail('Facility not found', 404);
  return f;
}

// A facility user is a staff login (invite-claimed) whose email is on the
// facility's list; Diamond Metrics staff may open any workspace. Anyone else
// gets the same "not found" whether or not the workspace exists.
export function portalViewer(db, principals, token, facility) {
  if (!token) fail('Sign in to open this workspace.', 401);
  const internal = principals.internalFromToken(token);
  if (internal) {
    if (!facility) fail('Not found', 404, { code: 'no_access' });
    const manage = ['admin', 'fulfillment'].includes(internal.role);
    return { kind: 'internal', id: internal.id, name: internal.name, email: internal.email, role: internal.role, can_edit: manage, can_manage_users: manage, can_manage_teams: manage, can_see_emails: manage, can_upload: false };
  }
  const staff = principals.staffFromToken(token);
  // No live session of any kind: sign in again (a 401 the page acts on).
  if (!staff && !principals.customerFromToken(token) && !principals.playerFromToken(token)) fail('Your session has expired — sign in again.', 401);
  const member = staff && facility ? db.prepare('SELECT * FROM facility_users WHERE facility_id = ? AND email = ?').get(facility.id, staff.email) : null;
  if (!member || facility.status === 'archived') fail('Not found', 404, { code: 'no_access' });
  const [first = '', ...rest] = String(staff.name || '').trim().split(/\s+/);
  const account = provisionAccount(db, { email: staff.email, first_name: first, last_name: rest.join(' '), role: 'director', staff_user_id: staff.staff_user_id });
  if (account.status !== 'active') fail('This login is closed. Contact Diamond Metrics if you think that is a mistake.', 403);
  const active = facility.status === 'active';
  const manage = active && member.role === 'admin';
  return {
    kind: 'facility', id: staff.staff_user_id, name: staff.name || staff.email, email: staff.email, role: member.role, member_id: member.id, account,
    can_edit: active, can_manage_users: manage, can_manage_teams: manage, can_see_emails: member.role === 'admin', can_upload: active,
  };
}

const requireEdit = (viewer, facility) => {
  if (facility.status !== 'active') fail('This workspace is paused — nothing can be changed right now.', 409);
  if (!viewer.can_edit) fail('Your role can view this workspace but not change it.', 403);
};
const requireFacilityUser = viewer => {
  if (viewer.kind !== 'facility') fail('Only the facility’s own users can do this.', 403);
};

export function activity(db, facility, actor, action, message, gameId = null) {
  db.prepare('INSERT INTO facility_activity (facility_id, game_id, actor_kind, actor_id, actor_name, action, message) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(facility.id, gameId, actor.kind || 'system', actor.id ?? null, str(actor.name, 120), action, str(message, 500));
}

// ── People ───────────────────────────────────────────────────────────────
// Unclaimed: an invite link to create the login. Claimed: the person signs in
// with it; "reissue" makes a reset link that sets a new password.
export function usersView(db, facilityId, { withLinks = false } = {}) {
  return db.prepare(
    `SELECT fu.id, fu.email, fu.role, fu.created_at, su.name AS name, su.id AS staff_user_id,
            (SELECT token FROM staff_invites si WHERE si.email = fu.email AND si.claimed_at IS NULL AND si.expires_at > datetime('now') ORDER BY si.created_at DESC LIMIT 1) AS link,
            (SELECT reset FROM staff_invites si WHERE si.email = fu.email AND si.claimed_at IS NULL AND si.expires_at > datetime('now') ORDER BY si.created_at DESC LIMIT 1) AS link_reset
       FROM facility_users fu LEFT JOIN staff_users su ON su.email = fu.email
      WHERE fu.facility_id = ? ORDER BY fu.role = 'admin' DESC, COALESCE(su.name, fu.email)`
  ).all(facilityId).map(u => ({
    id: u.id, email: u.email, role: u.role, role_label: FACILITY_ROLES[u.role] || u.role, name: u.name || '', claimed: !!u.staff_user_id,
    added_at: u.created_at,
    ...(withLinks ? { link: u.link ? { token: u.link, reset: !!u.link_reset } : null } : {}),
  }));
}

export function addFacilityUser(db, facility, body, actor) {
  const { email, role } = readFacilityUser(body);
  if (db.prepare('SELECT 1 FROM admins WHERE email = ?').get(email)) fail('That email is a Diamond Metrics staff login — staff already see every workspace.', 409);
  if (db.prepare('SELECT 1 FROM facility_users WHERE facility_id = ? AND email = ?').get(facility.id, email)) fail('That person already has access.', 409);
  db.prepare('INSERT INTO facility_users (facility_id, email, role, added_by_kind, added_by_id) VALUES (?, ?, ?, ?, ?)')
    .run(facility.id, email, role, actor.kind === 'internal' ? 'internal' : 'facility', actor.id ?? null);
  const token = upsertStaffInvite(db, email);
  activity(db, facility, actor, 'user_added', `${email} added as ${FACILITY_ROLES[role].toLowerCase()}`);
  return { token, existing_login: !token };
}

export function updateFacilityUser(db, facility, userId, body, actor) {
  const u = db.prepare('SELECT * FROM facility_users WHERE id = ? AND facility_id = ?').get(Number(userId), facility.id);
  if (!u) fail('User not found', 404);
  const role = FACILITY_ROLES[body.role] ? body.role : null;
  if (!role) fail('Choose admin or member.');
  if (actor.kind === 'facility' && u.email === actor.email && role !== 'admin') fail('You can’t remove your own admin role — ask another admin.', 409);
  db.prepare('UPDATE facility_users SET role = ? WHERE id = ?').run(role, u.id);
  activity(db, facility, actor, 'user_role', `${u.email} is now ${FACILITY_ROLES[role].toLowerCase()}`);
}

// Removing access deletes the assignment only: games, rosters and uploads
// stay with the facility. The person's other access (if any) is untouched.
export function removeFacilityUser(db, facility, userId, actor) {
  const u = db.prepare('SELECT * FROM facility_users WHERE id = ? AND facility_id = ?').get(Number(userId), facility.id);
  if (!u) fail('User not found', 404);
  if (actor.kind === 'facility' && u.email === actor.email) fail('You can’t remove yourself — ask another admin or Diamond Metrics.', 409);
  db.prepare('DELETE FROM facility_users WHERE id = ?').run(u.id);
  activity(db, facility, actor, 'user_removed', `${u.email} removed`);
}

export function reissueAccess(db, facility, userId, actor) {
  const u = db.prepare('SELECT * FROM facility_users WHERE id = ? AND facility_id = ?').get(Number(userId), facility.id);
  if (!u) fail('User not found', 404);
  db.prepare("UPDATE staff_invites SET expires_at = datetime('now') WHERE email = ? AND claimed_at IS NULL").run(u.email);
  const claimed = db.prepare('SELECT 1 FROM staff_users WHERE email = ?').get(u.email);
  const token = randomBytes(16).toString('hex');
  db.prepare(`INSERT INTO staff_invites (token, email, expires_at, reset) VALUES (?, ?, datetime('now', '+${claimed ? 2 : 30} days'), ?)`).run(token, u.email, claimed ? 1 : 0);
  activity(db, facility, actor, 'access_reissued', `${claimed ? 'Password reset' : 'New invite'} link for ${u.email}`);
  return { token, reset: !!claimed };
}

// ── Teams and rosters ────────────────────────────────────────────────────
export function teamIdSet(db, facilityId) {
  return new Set(db.prepare('SELECT team_id FROM facility_teams WHERE facility_id = ?').all(facilityId).map(r => r.team_id));
}

// The teams a new game or event may use. One that already names an archived
// team keeps it, so finished work can still be saved and submitted.
function pickableTeams(db, facilityId, already = []) {
  const active = db.prepare("SELECT team_id FROM facility_teams WHERE facility_id = ? AND status = 'active'").all(facilityId).map(r => r.team_id);
  return new Set([...active, ...already.filter(Boolean)]);
}

// `shared`: others use this team's record too (it belongs to another
// organization, or another facility has it), so what this facility calls it
// stays in this workspace; record_name is what everyone else sees.
export function teamsView(db, facilityId) {
  return db.prepare(
    `SELECT t.id, ${TEAM_NAME} AS name, ${TEAM_AGE} AS age_group, t.level, t.slug, ft.status, t.name AS record_name,
            (t.organization_id != f.organization_id OR EXISTS (SELECT 1 FROM facility_teams o WHERE o.team_id = t.id AND o.facility_id != ft.facility_id)) AS shared,
            (SELECT COUNT(*) FROM facility_roster r WHERE r.facility_id = ft.facility_id AND r.team_id = t.id AND r.status = 'active') AS players,
            (SELECT COUNT(*) FROM facility_roster r WHERE r.facility_id = ft.facility_id AND r.team_id = t.id AND r.status = 'active' AND r.player_id IS NOT NULL) AS confirmed
       FROM facility_teams ft JOIN teams t ON t.id = ft.team_id JOIN facilities f ON f.id = ft.facility_id WHERE ft.facility_id = ?`
  ).all(facilityId).map(t => ({ ...t, shared: !!t.shared })).sort(byAge);
}

// Two active teams that read the same can't be told apart when picking one.
// An archived team's name is free again: next season's 12U replaces this one's.
function requireDistinctTeam(db, facilityId, team, exceptId = null) {
  const key = teamLabel(team).toLowerCase();
  if (teamsView(db, facilityId).some(t => t.status === 'active' && t.id !== exceptId && teamLabel(t).toLowerCase() === key)) {
    fail(`You already have a team called ${teamLabel(team)}.`, 409);
  }
}

// A new team is a permanent team record in the facility's own organization,
// whoever adds it: a facility admin here or our staff in Command.
export function createFacilityTeam(db, facility, body, actor) {
  const { name, age_group } = readTeam(body);
  requireDistinctTeam(db, facility.id, { name, age_group });
  const staffId = actor.kind === 'facility' ? null : actor.id;
  let slug = slugify(name) || 'team';
  for (let i = 2; db.prepare('SELECT 1 FROM teams WHERE slug = ?').get(slug); i++) slug = `${slugify(name) || 'team'}-${i}`;
  const id = db.transaction(() => {
    const teamId = db.prepare('INSERT INTO teams (organization_id, name, slug, age_group, level) VALUES (?, ?, ?, ?, ?)')
      .run(facility.organization_id, name, slug, age_group, str(body.level, 30)).lastInsertRowid;
    db.prepare('INSERT INTO facility_teams (facility_id, team_id, added_by) VALUES (?, ?, ?)').run(facility.id, teamId, staffId);
    db.prepare("INSERT INTO cmd_review_actions (target_table, target_id, actor_id, action, note) VALUES ('teams', ?, ?, 'created', ?)")
      .run(teamId, staffId, `${name} — created ${staffId ? 'for' : `by ${actor.name} in`} the ${facility.name} workspace`);
    return teamId;
  })();
  activity(db, facility, { kind: 'internal', ...actor }, 'team_created', `${name} added`);
  return teamsView(db, facility.id).find(t => t.id === id);
}

// Rename a team, change its age division, archive it or bring it back. Games
// already submitted keep the names, divisions and lineups they were sent with
// (freezeSides), and an archived team keeps its roster and games.
export function updateFacilityTeam(db, facility, teamId, body, actor) {
  const cur = teamsView(db, facility.id).find(t => t.id === Number(teamId));
  if (!cur) fail('Team not found', 404);
  const next = { ...readTeam(body, cur), status: body.status ?? cur.status };
  if (!TEAM_STATUSES.includes(next.status)) fail('A team is active or archived.');
  const renamed = next.name !== cur.name;
  const moved = next.age_group !== cur.age_group;
  const restatus = next.status !== cur.status;
  if (!renamed && !moved && !restatus) return cur;
  if (next.status === 'active') requireDistinctTeam(db, facility.id, next, cur.id);
  db.transaction(() => {
    if ((renamed || moved) && cur.shared) {
      db.prepare('UPDATE facility_teams SET name = ?, age_group = ? WHERE facility_id = ? AND team_id = ?').run(next.name, next.age_group, facility.id, cur.id);
    } else if (renamed || moved) {
      db.prepare("UPDATE teams SET name = ?, age_group = ?, updated_at = datetime('now') WHERE id = ?").run(next.name, next.age_group, cur.id);
      db.prepare('UPDATE facility_teams SET name = NULL, age_group = NULL WHERE facility_id = ? AND team_id = ?').run(facility.id, cur.id);
      const label = t => [t.name, t.age_group].filter(Boolean).join(' · ');
      db.prepare("INSERT INTO cmd_review_actions (target_table, target_id, actor_id, action, note, prev_state, new_state) VALUES ('teams', ?, ?, 'updated', ?, ?, ?)")
        .run(cur.id, actor.kind === 'facility' ? null : actor.id, `Changed by ${actor.name} in the ${facility.name} workspace`, label(cur), label(next));
    }
    if (restatus) db.prepare('UPDATE facility_teams SET status = ? WHERE facility_id = ? AND team_id = ?').run(next.status, facility.id, cur.id);
  })();
  if (renamed) activity(db, facility, actor, 'team_renamed', `${cur.name} renamed to ${next.name}`);
  if (moved) activity(db, facility, actor, 'team_division', next.age_group ? `${next.name} set to ${next.age_group}` : `${next.name}’s age division cleared`);
  if (restatus) activity(db, facility, actor, next.status === 'archived' ? 'team_archived' : 'team_restored', `${next.name} ${next.status === 'archived' ? 'archived' : 'restored'}`);
  return teamsView(db, facility.id).find(t => t.id === cur.id);
}

// Parents' addresses go only to a caller that asks for them (`emails`): facility
// admins and our own staff. Anyone else learns just whether one is on file.
export function rosterView(db, facilityId, teamId, { includeRemoved = false, emails = false } = {}) {
  return db.prepare(
    `SELECT r.*, (SELECT COUNT(DISTINCT gp.game_id) FROM facility_game_players gp JOIN facility_games g ON g.id = gp.game_id
                    JOIN intake_submissions s ON s.id = g.submission_id
                   WHERE gp.roster_id = r.id AND ${DISCARDED}) AS games
       FROM facility_roster r WHERE r.facility_id = ? AND r.team_id = ? ${includeRemoved ? '' : "AND r.status = 'active'"}`
  ).all(facilityId, teamId)
    .sort((a, b) => (Number(a.jersey) || 999) - (Number(b.jersey) || 999) || a.last_name.localeCompare(b.last_name))
    .map(r => ({
      id: r.id, first_name: r.first_name, last_name: r.last_name, jersey: r.jersey, positions: r.positions, bats: r.bats, throws: r.throws,
      grad_year: r.grad_year, verified: !!r.player_id, status: r.status, games: r.games,
      has_parent_email: !!r.parent_email, ...(emails ? { parent_email: r.parent_email } : {}),
    }));
}

function rosterRow(db, facility, rosterId) {
  const r = db.prepare('SELECT * FROM facility_roster WHERE id = ? AND facility_id = ?').get(Number(rosterId), facility.id);
  if (!r) fail('Player not found', 404);
  return r;
}

// One address per player: a confirmed player on several of this facility's
// teams gets the same one on each (`fill`: only where there is none). A link
// already emailed to an address that is being replaced stops working.
function setParentEmail(db, r, email, { fill = false } = {}) {
  const rows = r.player_id ? db.prepare('SELECT id, parent_email FROM facility_roster WHERE facility_id = ? AND player_id = ?').all(r.facility_id, r.player_id) : [r];
  for (const row of rows) {
    if (row.parent_email === email || (fill && row.parent_email)) continue;
    db.prepare("UPDATE facility_roster SET parent_email = ?, updated_at = datetime('now') WHERE id = ?").run(email, row.id);
    revokeInvite(db, r.player_id, row.parent_email);
  }
}

// Someone already on the roster is not added twice, but a parent email they
// were missing is filled in, so pasting the list again is how a facility adds
// emails to a roster it already has. An address on file is never overwritten.
export function addRosterPlayers(db, facility, teamId, list, actor) {
  if (!teamIdSet(db, facility.id).has(Number(teamId))) fail('Team not found', 404);
  const players = (Array.isArray(list) ? list : [list]).slice(0, 80).map(readRosterPlayer);
  if (!players.length) fail('Add at least one player.');
  const key = p => `${p.first_name} ${p.last_name}`.toLowerCase();
  const has = new Map(db.prepare("SELECT * FROM facility_roster WHERE facility_id = ? AND team_id = ? AND status = 'active'").all(facility.id, teamId).map(r => [key(r), r]));
  const ins = db.prepare(
    `INSERT INTO facility_roster (facility_id, team_id, first_name, last_name, jersey, positions, bats, throws, grad_year, parent_email, created_by_kind, created_by_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const out = { added: 0, duplicates: [], emails_added: 0, emails_kept: [], emails_ignored: 0 };
  db.transaction(() => {
    for (const p of players) {
      const name = `${p.first_name} ${p.last_name}`;
      if (p.parent_email && !actor.can_see_emails) { p.parent_email = ''; out.emails_ignored++; }
      const cur = has.get(key(p));
      if (cur) {
        if (p.parent_email && !cur.parent_email) { setParentEmail(db, cur, p.parent_email, { fill: true }); cur.parent_email = p.parent_email; out.emails_added++; }
        else {
          out.duplicates.push(name);
          if (p.parent_email && p.parent_email !== cur.parent_email) out.emails_kept.push(name);
        }
        continue;
      }
      const id = ins.run(facility.id, teamId, p.first_name, p.last_name, p.jersey, p.positions, p.bats, p.throws, p.grad_year, p.parent_email, actor.kind, actor.id ?? null).lastInsertRowid;
      has.set(key(p), { id, facility_id: facility.id, player_id: null, ...p });
      out.added++;
    }
  })();
  const n = (count, what) => `${count} ${what}${count === 1 ? '' : 's'}`;
  const team = facilityTeamsById(db, facility.id, [teamId]).get(Number(teamId)).name;
  if (out.added) activity(db, facility, actor, 'roster_added', `${n(out.added, 'player')} added to ${team}`);
  if (out.emails_added) activity(db, facility, actor, 'parent_email', `${n(out.emails_added, 'parent email')} added to ${team}`);
  return out;
}

// A confirmed identity keeps its name: changing it is a request to staff, not
// an edit, so a link to a permanent profile is never silently re-pointed.
export function updateRosterPlayer(db, facility, rosterId, body, actor) {
  const r = rosterRow(db, facility, rosterId);
  if ('parent_email' in body && !actor.can_see_emails) fail('Only a facility admin can change a parent’s email.', 403);
  const next = readRosterPlayer({ ...r, ...body });
  if (r.player_id && actor.kind !== 'internal' && (next.first_name !== r.first_name || next.last_name !== r.last_name)) {
    fail('This player is confirmed by Diamond Metrics — message us to change the name.', 409);
  }
  db.transaction(() => {
    db.prepare(
      `UPDATE facility_roster SET first_name = ?, last_name = ?, jersey = ?, positions = ?, bats = ?, throws = ?, grad_year = ?, updated_at = datetime('now') WHERE id = ?`
    ).run(next.first_name, next.last_name, next.jersey, next.positions, next.bats, next.throws, next.grad_year, r.id);
    if ('parent_email' in body) setParentEmail(db, r, next.parent_email);
  })();
  if (next.parent_email !== r.parent_email) {
    activity(db, facility, actor, 'parent_email', `Parent email ${!r.parent_email ? 'added' : next.parent_email ? 'changed' : 'removed'} for ${next.first_name} ${next.last_name}`);
  }
  return rosterRow(db, facility, r.id);
}

export function removeRosterPlayer(db, facility, rosterId, actor) {
  const r = rosterRow(db, facility, rosterId);
  db.prepare("UPDATE facility_roster SET status = 'removed', updated_at = datetime('now') WHERE id = ?").run(r.id);
  activity(db, facility, actor, 'roster_removed', `${r.first_name} ${r.last_name} removed from the roster`);
}

export function restoreRosterPlayer(db, facility, rosterId, actor) {
  const r = rosterRow(db, facility, rosterId);
  db.prepare("UPDATE facility_roster SET status = 'active', updated_at = datetime('now') WHERE id = ?").run(r.id);
  activity(db, facility, actor, 'roster_restored', `${r.first_name} ${r.last_name} back on the roster`);
}

// ── Events ───────────────────────────────────────────────────────────────
export function eventsView(db, facilityId) {
  const events = db.prepare(
    `SELECT e.*, t.name AS tournament_name, t.slug AS tournament_slug,
            (SELECT COUNT(*) FROM facility_games g JOIN intake_submissions s ON s.id = g.submission_id WHERE g.event_id = e.id AND ${DISCARDED}) AS games
       FROM facility_events e LEFT JOIN tournaments t ON t.id = e.tournament_id
      WHERE e.facility_id = ? ORDER BY e.status = 'archived', COALESCE(e.start_date, e.created_at) DESC, e.id DESC`
  ).all(facilityId);
  const teams = db.prepare(
    `SELECT et.event_id, et.team_id, et.division, ${TEAM_NAME} AS name, ${TEAM_AGE} AS age_group
       FROM facility_event_teams et JOIN facility_events e ON e.id = et.event_id JOIN teams t ON t.id = et.team_id
       LEFT JOIN facility_teams ft ON ft.team_id = t.id AND ft.facility_id = e.facility_id WHERE e.facility_id = ?`
  ).all(facilityId);
  return events.map(e => ({
    id: e.id, name: e.name, start_date: e.start_date, end_date: e.end_date, location: e.location, status: e.status, games: e.games,
    tournament: e.tournament_id ? { id: e.tournament_id, name: e.tournament_name, slug: e.tournament_slug } : null,
    teams: teams.filter(t => t.event_id === e.id).map(t => ({ team_id: t.team_id, name: t.name, division: t.division || t.age_group || '' })).sort((a, b) => byAge({ age_group: a.division, name: a.name }, { age_group: b.division, name: b.name })),
    created_at: e.created_at,
  }));
}

function eventRow(db, facility, eventId) {
  const e = db.prepare('SELECT * FROM facility_events WHERE id = ? AND facility_id = ?').get(Number(eventId), facility.id);
  if (!e) fail('Event not found', 404);
  return e;
}

function writeEventTeams(db, eventId, teams) {
  db.prepare('DELETE FROM facility_event_teams WHERE event_id = ?').run(eventId);
  const ins = db.prepare('INSERT INTO facility_event_teams (event_id, team_id, division) VALUES (?, ?, ?)');
  for (const t of teams) ins.run(eventId, t.team_id, t.division);
}

export function createEvent(db, facility, body, actor) {
  const e = readEvent(body, { teamIds: pickableTeams(db, facility.id) });
  const id = db.transaction(() => {
    const newId = db.prepare('INSERT INTO facility_events (facility_id, name, start_date, end_date, location, created_by_kind, created_by_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(facility.id, e.name, e.start_date, e.end_date, e.location, actor.kind, actor.id ?? null).lastInsertRowid;
    writeEventTeams(db, newId, e.teams);
    return newId;
  })();
  activity(db, facility, actor, 'event_created', `${e.name} created`);
  return eventsView(db, facility.id).find(x => x.id === id);
}

export function updateEvent(db, facility, eventId, body, actor) {
  const cur = eventRow(db, facility, eventId);
  const current = eventsView(db, facility.id).find(x => x.id === cur.id);
  const e = readEvent({ name: cur.name, start_date: cur.start_date, end_date: cur.end_date, location: cur.location, teams: current.teams, ...body },
    { teamIds: pickableTeams(db, facility.id, current.teams.map(t => t.team_id)) });
  const status = body.status === 'archived' ? 'archived' : body.status === 'active' ? 'active' : cur.status;
  db.transaction(() => {
    db.prepare("UPDATE facility_events SET name = ?, start_date = ?, end_date = ?, location = ?, status = ?, updated_at = datetime('now') WHERE id = ?")
      .run(e.name, e.start_date, e.end_date, e.location, status, cur.id);
    if ('teams' in body) writeEventTeams(db, cur.id, e.teams);
  })();
  activity(db, facility, actor, 'event_updated', `${e.name} updated${status !== cur.status ? ` (${status})` : ''}`);
  return eventsView(db, facility.id).find(x => x.id === cur.id);
}

// ── Games ────────────────────────────────────────────────────────────────
const gameRowsSql = `
  SELECT g.*, s.public_id, s.status AS sub_status, s.job_id, s.customer_message, s.kind, s.submitted_at, s.last_activity_at, s.synthetic,
         e.name AS event_name, j.metric_release_status, j.game_record_status, j.id AS j_id
    FROM facility_games g JOIN intake_submissions s ON s.id = g.submission_id
    LEFT JOIN facility_events e ON e.id = g.event_id
    LEFT JOIN cmd_jobs j ON j.id = s.job_id
   WHERE g.facility_id = ? AND ${DISCARDED}`;

export function gameRows(db, facilityId, { event = '', team = '', status = '', internal = false } = {}) {
  const rows = db.prepare(`${gameRowsSql} ORDER BY COALESCE(g.game_date, '9999-12-31') DESC, g.start_time DESC, g.id DESC`).all(facilityId);
  const files = new Map();
  for (const f of db.prepare(
    `SELECT f.submission_id, f.kind, f.status FROM intake_files f JOIN facility_games g ON g.submission_id = f.submission_id
      WHERE g.facility_id = ? AND f.status NOT IN ('deleted', 'archived')`
  ).all(facilityId)) {
    if (!files.has(f.submission_id)) files.set(f.submission_id, []);
    files.get(f.submission_id).push(f);
  }
  const counts = new Map(db.prepare(
    `SELECT gp.game_id, gp.side, COUNT(*) AS n FROM facility_game_players gp JOIN facility_games g ON g.id = gp.game_id WHERE g.facility_id = ? GROUP BY gp.game_id, gp.side`
  ).all(facilityId).map(r => [`${r.game_id}:${r.side}`, r.n]));
  const teams = facilityTeamsById(db, facilityId, rows.flatMap(r => [r.home_team_id, r.away_team_id]));
  const out = rows.map(r => {
    const sub = { status: r.sub_status, job_id: r.job_id, customer_message: r.customer_message, kind: r.kind };
    const job = r.j_id ? { metric_release_status: r.metric_release_status, game_record_status: r.game_record_status } : null;
    const f = files.get(r.submission_id) || [];
    const side = s => ({ team_id: r[`${s}_team_id`], name: sideTeam(r, s, teams).name, score: r[`${s}_score`], players: counts.get(`${r.id}:${s}`) || 0 });
    return {
      id: r.id, public_id: r.public_id, event: r.event_id ? { id: r.event_id, name: r.event_name } : null,
      game_date: r.game_date, start_time: r.start_time, division: r.division, field: r.field, game_number: r.game_number,
      home: side('home'), away: side('away'),
      status: customerStatus({ sub, job, files: f }),
      ...(internal ? { stage: queueStage(sub, job), submission_id: r.submission_id, job_id: r.job_id, test: !!r.synthetic } : {}),
      files: { videos: f.filter(x => x.kind === 'video').length, uploading: f.filter(x => ['uploading', 'paused'].includes(x.status)).length, total: f.length },
      created_by_name: r.created_by_name, updated_by_name: r.updated_by_name, updated_at: r.updated_at, submitted_at: r.submitted_at,
    };
  });
  return out.filter(g => (!event || String(g.event?.id) === String(event))
    && (!team || [g.home.team_id, g.away.team_id].map(String).includes(String(team)))
    && (!status || g.status.key === status));
}

export function loadGame(db, facility, gameId) {
  const g = db.prepare(
    `SELECT g.* FROM facility_games g JOIN intake_submissions s ON s.id = g.submission_id WHERE g.id = ? AND g.facility_id = ? AND ${DISCARDED}`
  ).get(Number(gameId), facility.id);
  if (!g) fail('Game not found', 404);
  return g;
}

const subOf = (db, game) => db.prepare('SELECT * FROM intake_submissions WHERE id = ?').get(game.submission_id);
const eventIdSet = (db, facilityId) => new Set(db.prepare('SELECT id FROM facility_events WHERE facility_id = ?').all(facilityId).map(r => r.id));

// A facility user edits a game until Diamond Metrics starts on it (a job is
// linked); our staff can correct it until it is closed.
export function gameEditable(sub, viewer, facility) {
  if (facility.status !== 'active' || !viewer.can_edit) return false;
  if (['closed', 'declined'].includes(sub.status)) return false;
  return viewer.kind === 'internal' || !sub.job_id;
}

export function createGame(db, facility, viewer, body = {}) {
  requireEdit(viewer, facility);
  requireFacilityUser(viewer);
  const details = readGameDetails(body, { teamIds: pickableTeams(db, facility.id), eventIds: eventIdSet(db, facility.id) });
  const account = viewer.account;
  let publicId;
  for (let i = 0; i < 8; i++) {
    publicId = newPublicId();
    if (!db.prepare('SELECT 1 FROM intake_submissions WHERE public_id = ?').get(publicId)) break;
  }
  const pkg = INTAKE_PACKAGES[facility.package_key] ? facility.package_key : 'rookie';
  const gameId = db.transaction(() => {
    const subId = db.prepare(
      `INSERT INTO intake_submissions (public_id, account_id, kind, status, step, form, submitter_role, source_page, source_params, package_key, payment_status, synthetic, facility_id)
       VALUES (?, ?, 'footage', 'draft', 'game', '{}', 'director', 'facility_portal', ?, ?, ?, ?, ?)`
    ).run(publicId, account.id, JSON.stringify({ facility: facility.slug }), pkg, facility.billing === 'agreement' ? 'not_required' : 'unconfirmed',
      account.is_test ? 1 : 0, facility.id).lastInsertRowid;
    const id = db.prepare(
      `INSERT INTO facility_games (facility_id, event_id, submission_id, game_date, start_time, division, field, game_number, location,
                                   home_team_id, home_label, away_team_id, away_label, created_by_account_id, created_by_name, updated_by_kind, updated_by_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'facility', ?)`
    ).run(facility.id, details.event_id, subId, details.game_date, details.start_time, details.division, details.field, details.game_number, details.location,
      details.home_team_id, details.home_label, details.away_team_id, details.away_label, account.id, viewer.name, viewer.name).lastInsertRowid;
    addEvent(db, { submissionId: subId, accountId: account.id, actorKind: 'customer', actorId: account.id, type: 'draft_started', message: `Started in the ${facility.name} workspace`, data: { source_page: 'facility_portal', facility_id: facility.id } });
    syncSubmission(db, facility, db.prepare('SELECT * FROM facility_games WHERE id = ?').get(id));
    return id;
  })();
  activity(db, facility, viewer, 'game_created', 'Started a game', gameId);
  return loadGame(db, facility, gameId);
}

// The intake record's own columns follow the game, so the queue, search and
// job creation read the same facts the facility entered.
function syncSubmission(db, facility, game) {
  const sub = subOf(db, game);
  const teams = gameSideTeams(db, game);
  const primary = !game.home_team_id && game.away_team_id ? 'away' : 'home';
  const other = primary === 'home' ? 'away' : 'home';
  const event = game.event_id ? db.prepare('SELECT name FROM facility_events WHERE id = ?').get(game.event_id) : null;
  const teamId = game[`${primary}_team_id`] || null;
  const level = game.division || teams[primary].age_group;
  const ctx = { ...safeJson(sub.footage_context), coverage: game.coverage, gamechanger_url: game.gamechanger_url, no_event: !game.event_id };
  db.prepare(
    `UPDATE intake_submissions SET game_date = ?, event_label = ?, team_label = ?, opponent_label = ?, location = ?, level = ?, footage_context = ?,
            team_id = CASE WHEN job_id IS NULL THEN ? ELSE team_id END, updated_at = datetime('now'), last_activity_at = datetime('now') WHERE id = ?`
  ).run(game.game_date, event?.name || '', teams[primary].name, teams[other].name, game.location, level, JSON.stringify(ctx), teamId, sub.id);
}

// From submission on, the game keeps its teams' names and age divisions, so
// renaming or moving a team later never rewrites it. A correction that puts a
// different team on a side takes that team as it is now.
function freezeSides(db, game, before = null) {
  const teams = facilityTeamsById(db, game.facility_id, [game.home_team_id, game.away_team_id]);
  for (const side of SIDES) {
    const id = game[`${side}_team_id`];
    if (id && before?.[`${side}_team_id`] === id && before[`${side}_team_name`]) continue;
    const t = teams.get(id);
    db.prepare(`UPDATE facility_games SET ${side}_team_name = ?, ${side}_team_age = ? WHERE id = ?`).run(t?.name || '', t?.age_group || '', game.id);
  }
  return db.prepare('SELECT * FROM facility_games WHERE id = ?').get(game.id);
}

// Every player in the game is an athlete on its intake record. A confirmed
// roster player arrives already linked; everyone else waits for staff. After
// submission the list changes in place, so a staff decision is never lost.
function syncAthletes(db, game, rows) {
  const sub = subOf(db, game);
  const names = gameSideNames(db, game);
  const desired = rows.map(r => ({ ...r, fkey: `${r.side}:${playerKey(r)}`, team_label: names[r.side] || '' }));
  const ins = db.prepare(
    `INSERT INTO intake_athletes (submission_id, player_id, first_name, last_name, age_band, team_label, jersey, relationship, resolution, resolution_note, facility_roster_id, facility_key, team_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'director', ?, ?, ?, ?, ?)`
  );
  const insert = d => ins.run(sub.id, d.player_id || null, d.first_name, d.last_name, game.division, d.team_label, d.jersey,
    d.player_id ? 'linked_existing' : 'pending', d.player_id ? 'confirmed on the facility roster' : '', d.roster_id || null, d.fkey, d.team_id || null);
  if (sub.status === 'draft') {
    db.prepare('DELETE FROM intake_athletes WHERE submission_id = ?').run(sub.id);
    desired.forEach(insert);
    return 0;
  }
  const existing = new Map(db.prepare('SELECT * FROM intake_athletes WHERE submission_id = ?').all(sub.id).map(a => [a.facility_key, a]));
  let added = 0;
  for (const d of desired) {
    const a = existing.get(d.fkey);
    if (a) {
      db.prepare('UPDATE intake_athletes SET jersey = ?, team_label = ?, age_band = ? WHERE id = ?').run(d.jersey, d.team_label, game.division, a.id);
      existing.delete(d.fkey);
    } else { insert(d); added++; }
  }
  for (const a of existing.values()) {
    if (!a.resolved_by && a.facility_key) db.prepare('DELETE FROM intake_athletes WHERE id = ?').run(a.id);
  }
  if (added && db.prepare("SELECT COUNT(*) n FROM intake_athletes WHERE submission_id = ? AND resolution IN ('pending', 'deferred')").get(sub.id).n
      && ['new', 'ready_for_job'].includes(sub.status)) {
    db.prepare("UPDATE intake_submissions SET status = 'needs_identity_review', next_action = 'Resolve athlete identity', updated_at = datetime('now') WHERE id = ?").run(sub.id);
  }
  return added;
}

function rosterMap(db, facilityId) {
  return new Map(db.prepare('SELECT * FROM facility_roster WHERE facility_id = ?').all(facilityId).map(r => [r.id, r]));
}

function currentDetails(game) {
  const keys = ['event_id', 'game_date', 'start_time', 'division', 'field', 'game_number', 'location', 'home_team_id', 'home_label', 'away_team_id', 'away_label',
    'home_score', 'away_score', 'coverage', 'gamechanger_url', 'gamechanger_note', 'notes'];
  return Object.fromEntries(keys.map(k => [k, game[k] ?? '']));
}

export function saveGame(db, facility, game, viewer, body = {}) {
  requireEdit(viewer, facility);
  const sub = subOf(db, game);
  if (!gameEditable(sub, viewer, facility)) {
    fail(sub.job_id ? 'Diamond Metrics has started on this game — send us a message about any change.' : 'This game can’t be changed.', 409);
  }
  // Two people on one game: the second save names who got there first.
  if (body.base_updated_at && body.base_updated_at !== game.updated_at && game.updated_by_name !== viewer.name) {
    fail(`${game.updated_by_name || 'Someone else'} changed this game a moment ago — reload to see their changes.`, 409, { code: 'edit_conflict' });
  }
  const details = readGameDetails({ ...currentDetails(game), ...(body.details || {}) },
    { teamIds: pickableTeams(db, facility.id, [game.home_team_id, game.away_team_id]), eventIds: eventIdSet(db, facility.id) });
  const roster = rosterMap(db, facility.id);
  const rows = body.lineups
    ? SIDES.flatMap(side => readLineup(body.lineups[side] || {}, { side, teamId: details[`${side}_team_id`], roster }))
    : null;
  let added = 0;
  db.transaction(() => {
    db.prepare(
      `UPDATE facility_games SET event_id = ?, game_date = ?, start_time = ?, division = ?, field = ?, game_number = ?, location = ?,
              home_team_id = ?, home_label = ?, away_team_id = ?, away_label = ?, home_score = ?, away_score = ?, coverage = ?,
              gamechanger_url = ?, gamechanger_note = ?, notes = ?, updated_by_kind = ?, updated_by_name = ?, updated_at = datetime('now') WHERE id = ?`
    ).run(details.event_id, details.game_date, details.start_time, details.division, details.field, details.game_number, details.location,
      details.home_team_id, details.home_label, details.away_team_id, details.away_label, details.home_score, details.away_score, details.coverage,
      details.gamechanger_url, details.gamechanger_note, details.notes, viewer.kind, viewer.name, game.id);
    let fresh = db.prepare('SELECT * FROM facility_games WHERE id = ?').get(game.id);
    if (sub.status !== 'draft') fresh = freezeSides(db, fresh, game);
    // A side whose team changed keeps only players who belong to the new team.
    const keep = rows || db.prepare('SELECT * FROM facility_game_players WHERE game_id = ?').all(game.id)
      .filter(p => !p.roster_id || p.team_id === fresh[`${p.side}_team_id`]);
    db.prepare('DELETE FROM facility_game_players WHERE game_id = ?').run(game.id);
    const ins = db.prepare(
      `INSERT INTO facility_game_players (game_id, side, team_id, roster_id, player_id, first_name, last_name, jersey, is_guest, batting_order, position, pitch_order, entered_inning, sort)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    keep.forEach((p, i) => ins.run(game.id, p.side, fresh[`${p.side}_team_id`] || null, p.roster_id || null, p.player_id || null, p.first_name, p.last_name,
      p.jersey, p.is_guest ? 1 : 0, p.batting_order ?? null, p.position || '', p.pitch_order ?? null, p.entered_inning ?? null, p.sort ?? i));
    syncSubmission(db, facility, fresh);
    added = syncAthletes(db, fresh, keep);
    if (sub.status !== 'draft') {
      const actor = viewer.kind === 'internal' ? { actorKind: 'staff', actorId: viewer.id } : { actorKind: 'customer', actorId: viewer.account.id };
      addEvent(db, { submissionId: sub.id, accountId: sub.account_id, ...actor, type: 'facility_game_updated', message: `Game details updated by ${viewer.name}${added ? ` — ${added} player${added === 1 ? '' : 's'} added` : ''}`, data: { game_id: game.id } });
    }
  })();
  // One line per editor per half hour keeps "who edited this, and when".
  const last = db.prepare('SELECT actor_name, created_at FROM facility_activity WHERE game_id = ? ORDER BY id DESC LIMIT 1').get(game.id);
  const recent = last && last.actor_name === viewer.name && last.created_at > new Date(Date.now() - 30 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
  if (!recent) activity(db, facility, viewer, 'game_edited', 'Edited a game', game.id);
  return loadGame(db, facility, game.id);
}

export function gameTerms(facility) {
  return {
    terms: rightsTerms({ role: 'director', retention: retentionDays() }),
    guide: FILMING_GUIDES[facility.package_key] || FILMING_GUIDES.rookie,
  };
}

function readinessFor(db, game, sub) {
  const players = db.prepare('SELECT side, batting_order, pitch_order FROM facility_game_players WHERE game_id = ?').all(game.id);
  const files = db.prepare('SELECT kind, status FROM intake_files WHERE submission_id = ?').all(sub.id);
  return gameReadiness({ game, players, files, rights: latestRights(db, sub.id), sides: gameSideNames(db, game) });
}

export function submitGame(db, facility, game, viewer) {
  requireEdit(viewer, facility);
  requireFacilityUser(viewer);
  let sub = subOf(db, game);
  // Whoever submits becomes the record's contact (the draft may have been
  // started by a colleague); the consent row already names who accepted.
  if (sub.status === 'draft' && sub.account_id !== viewer.account.id) {
    db.prepare('UPDATE intake_submissions SET account_id = ? WHERE id = ?').run(viewer.account.id, sub.id);
    sub = subOf(db, game);
  }
  const missing = sub.status === 'draft' ? readinessFor(db, game, sub) : [];
  db.transaction(() => {
    if (sub.status === 'draft' && !missing.length) {
      // The record goes out under the teams' names as of now, even if one was
      // renamed since the draft was last saved.
      const sent = freezeSides(db, game);
      syncSubmission(db, facility, sent);
      syncAthletes(db, sent, db.prepare('SELECT * FROM facility_game_players WHERE game_id = ? ORDER BY side DESC, sort, id').all(game.id));
    }
    submitSubmission(db, sub, viewer.account, { missing });
  })();
  activity(db, facility, viewer, 'game_submitted', `Submitted game ${sub.public_id}`, game.id);
}

export async function discardGame(db, facility, game, viewer) {
  requireEdit(viewer, facility);
  requireFacilityUser(viewer);
  await discardDraft(db, subOf(db, game), viewer.account);
  activity(db, facility, viewer, 'game_discarded', 'Discarded a draft game', game.id);
}

export function gameView(db, facility, game, viewer) {
  const sub = subOf(db, game);
  const view = customerSubmissionView(db, sub, getAccount(db, sub.account_id));
  const names = gameSideNames(db, game);
  const lineups = gameLineups(db, game.id);
  const sides = SIDES.map(side => {
    const teamId = game[`${side}_team_id`];
    const l = lineups[side];
    return {
      side, team_id: teamId, label: game[`${side}_label`], name: names[side], facility_team: !!teamId,
      players: [...l.batting, ...l.bench].map(p => ({
        key: p.key, roster_id: p.roster_id, first_name: p.first_name, last_name: p.last_name, jersey: p.jersey, is_guest: !!p.is_guest,
        batting: !!p.batting_order, position: p.position, verified: !!p.player_id,
      })),
      pitchers: l.pitchers.map(p => ({ key: p.key, entered_inning: p.entered_inning })),
      roster: teamId ? rosterView(db, facility.id, teamId) : [],
    };
  });
  const players = db.prepare('SELECT side, batting_order, pitch_order FROM facility_game_players WHERE game_id = ?').all(game.id);
  const event = game.event_id ? eventsView(db, facility.id).find(e => e.id === game.event_id) || null : null;
  const editable = gameEditable(sub, viewer, facility);
  return {
    game: { id: game.id, ...currentDetails(game), created_by_name: game.created_by_name, created_at: game.created_at, updated_by_name: game.updated_by_name, updated_at: game.updated_at },
    event,
    sides,
    submission: { ...view, form: undefined, readiness: sub.status === 'draft' ? readinessFor(db, game, sub) : [] },
    warnings: gameWarnings({ game, players, sides: names }),
    editable,
    can: {
      ...view.can,
      add_files: view.can.add_files && viewer.can_upload,
      reply: view.can.reply && viewer.kind === 'facility',
      submit: sub.status === 'draft' && viewer.kind === 'facility' && facility.status === 'active',
      discard: sub.status === 'draft' && viewer.kind === 'facility' && facility.status === 'active',
      accept_terms: sub.status === 'draft' && viewer.kind === 'facility' && facility.status === 'active',
    },
    positions: POSITIONS,
  };
}

export function facilityFile(db, facility, fileId) {
  const f = db.prepare(
    'SELECT f.* FROM intake_files f JOIN intake_submissions s ON s.id = f.submission_id WHERE f.id = ? AND s.facility_id = ?'
  ).get(Number(fileId), facility.id);
  if (!f) fail('File not found', 404);
  return f;
}

export { subOf as gameSubmission };

// ── The workspace ────────────────────────────────────────────────────────
export function historyView(db, facilityId) {
  const jobs = db.prepare(
    `SELECT h.id, h.job_id, h.note, h.created_at, j.game_date, j.opponent_label, j.event_label, j.metric_release_status, j.game_record_status,
            COALESCE(NULLIF(h.team_name, ''), t.name) AS team_name, e.name AS event_name
       FROM facility_history_links h JOIN cmd_jobs j ON j.id = h.job_id LEFT JOIN teams t ON t.id = j.team_id
       LEFT JOIN facility_events e ON e.id = h.event_id
      WHERE h.facility_id = ? ORDER BY j.game_date DESC`
  ).all(facilityId).map(j => ({
    kind: 'job', id: j.id, job_id: j.job_id, game_date: j.game_date, team: j.team_name, opponent: j.opponent_label, event: j.event_name || j.event_label,
    status: j.metric_release_status === 'released' ? (['released', 'not_ordered'].includes(j.game_record_status) ? 'Complete' : 'Metrics ready') : 'In analysis',
  }));
  const subs = db.prepare(
    `SELECT s.id, s.public_id, s.game_date, s.team_label, s.opponent_label, s.event_label, s.status, s.job_id, s.kind, s.customer_message
       FROM intake_submissions s WHERE s.facility_id = ? AND s.status != 'draft' AND ${DISCARDED}
        AND NOT EXISTS (SELECT 1 FROM facility_games g WHERE g.submission_id = s.id) ORDER BY s.game_date DESC`
  ).all(facilityId).map(s => {
    const job = s.job_id ? db.prepare('SELECT metric_release_status, game_record_status FROM cmd_jobs WHERE id = ?').get(s.job_id) : null;
    return { kind: 'submission', id: s.id, public_id: s.public_id, game_date: s.game_date, team: s.team_label, opponent: s.opponent_label, event: s.event_label, status: customerStatus({ sub: s, job, files: [] }).label };
  });
  return [...subs, ...jobs].sort((a, b) => String(b.game_date || '').localeCompare(String(a.game_date || '')));
}

export function workspaceView(db, facility, viewer) {
  const games = gameRows(db, facility.id);
  const count = key => games.filter(g => g.status.key === key).length;
  return {
    facility: {
      id: facility.id, slug: facility.slug, name: facility.name, status: facility.status,
      contact: { name: facility.contact_name, email: facility.contact_email, phone: facility.contact_phone },
      package: INTAKE_PACKAGES[facility.package_key]?.label || 'Rookie',
    },
    viewer: {
      kind: viewer.kind, name: viewer.name, email: viewer.email, role: viewer.role, can_edit: viewer.can_edit, can_manage_users: viewer.can_manage_users, can_manage_teams: viewer.can_manage_teams, can_see_emails: viewer.can_see_emails, can_upload: viewer.can_upload,
      // The staff portal has more for this login than this one workspace.
      staff_portal: viewer.kind === 'facility' && !!db.prepare(
        `SELECT 1 FROM team_users WHERE email = ? UNION SELECT 1 FROM tournament_users WHERE email = ? UNION SELECT 1 FROM event_users WHERE email = ?
         UNION SELECT 1 FROM facility_users WHERE email = ? AND facility_id != ?`
      ).get(viewer.email, viewer.email, viewer.email, viewer.email, facility.id),
    },
    users: usersView(db, facility.id, { withLinks: viewer.can_manage_users }),
    teams: teamsView(db, facility.id),
    events: eventsView(db, facility.id),
    games,
    history: historyView(db, facility.id),
    counts: { games: games.length, drafts: count('draft'), in_review: games.length - count('draft') - count('complete') - count('closed') - count('declined'), complete: count('complete'), action: count('action_required') },
    activity: db.prepare('SELECT actor_name, action, message, game_id, created_at FROM facility_activity WHERE facility_id = ? ORDER BY id DESC LIMIT 15').all(facility.id),
    positions: POSITIONS,
  };
}

// ── Command: set-up ──────────────────────────────────────────────────────
function readFacility(body, cur = {}) {
  const name = str(body.name ?? cur.name, 120);
  if (!name) fail('Name the facility.');
  const slug = checkSlug(slugFrom(body.slug ?? cur.slug ?? name));
  const contactEmail = str(body.contact_email ?? cur.contact_email, 200).toLowerCase();
  const pkg = body.package_key ?? cur.package_key ?? 'rookie';
  if (!INTAKE_PACKAGES[pkg]?.command_package) fail('Choose a package that can be analyzed (Rookie or Pro).');
  const billing = body.billing ?? cur.billing ?? 'agreement';
  if (!BILLING[billing]) fail('Choose how the facility is billed.');
  const status = body.status ?? cur.status ?? 'active';
  if (!FACILITY_STATUSES.includes(status)) fail('Status must be active, paused or archived.');
  return {
    name, slug, contact_name: str(body.contact_name ?? cur.contact_name, 120), contact_email: contactEmail,
    contact_phone: str(body.contact_phone ?? cur.contact_phone, 40), package_key: pkg, billing, status, notes: str(body.notes ?? cur.notes, 2000),
  };
}

export function createFacility(db, body, actor) {
  const f = readFacility(body);
  if (db.prepare('SELECT 1 FROM facilities WHERE slug = ?').get(f.slug)) fail('Another facility already uses that portal address.', 409);
  let orgId = body.organization_id ? Number(body.organization_id) : null;
  if (orgId) {
    if (!db.prepare('SELECT 1 FROM organizations WHERE id = ?').get(orgId)) fail('Organization not found', 404);
    if (db.prepare('SELECT 1 FROM facilities WHERE organization_id = ?').get(orgId)) fail('That organization already has a workspace.', 409);
  }
  const id = db.transaction(() => {
    if (!orgId) orgId = db.prepare("INSERT INTO organizations (name, org_type) VALUES (?, 'facility')").run(f.name).lastInsertRowid;
    const newId = db.prepare(
      `INSERT INTO facilities (organization_id, slug, name, contact_name, contact_email, contact_phone, package_key, billing, status, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(orgId, f.slug, f.name, f.contact_name, f.contact_email, f.contact_phone, f.package_key, f.billing, f.status, f.notes, actor.id).lastInsertRowid;
    return newId;
  })();
  const facility = loadFacility(db, id);
  activity(db, facility, { kind: 'internal', ...actor }, 'facility_created', `${f.name} workspace created`);
  for (const teamId of Array.isArray(body.team_ids) ? body.team_ids : []) linkTeam(db, facility, teamId, actor);
  return facility;
}

export function updateFacility(db, facility, body, actor) {
  const f = readFacility(body, facility);
  if (f.slug !== facility.slug && db.prepare('SELECT 1 FROM facilities WHERE slug = ? AND id != ?').get(f.slug, facility.id)) fail('Another facility already uses that portal address.', 409);
  db.prepare(
    `UPDATE facilities SET name = ?, slug = ?, contact_name = ?, contact_email = ?, contact_phone = ?, package_key = ?, billing = ?, status = ?, notes = ?,
            updated_at = datetime('now') WHERE id = ?`
  ).run(f.name, f.slug, f.contact_name, f.contact_email, f.contact_phone, f.package_key, f.billing, f.status, f.notes, facility.id);
  activity(db, facility, { kind: 'internal', ...actor }, 'facility_updated', 'Workspace settings updated');
  return loadFacility(db, facility.id);
}

// Link a canonical team. Its current roster is copied in as already-confirmed
// players, so the facility starts from what Diamond Metrics knows.
export function linkTeam(db, facility, teamId, actor) {
  const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(Number(teamId));
  if (!team) fail('Team not found', 404);
  const info = db.prepare('INSERT OR IGNORE INTO facility_teams (facility_id, team_id, added_by) VALUES (?, ?, ?)').run(facility.id, team.id, actor.id ?? null);
  const members = db.prepare(
    `SELECT m.id, m.player_id, m.jersey, m.positions, p.first_name, p.last_name, p.grad_year, p.bats, p.throws
       FROM roster_memberships m JOIN players p ON p.id = m.player_id
      WHERE m.team_id = ? AND m.status = 'active' AND (m.end_date IS NULL OR m.end_date >= ?)`
  ).all(team.id, today());
  const have = new Set(db.prepare('SELECT player_id FROM facility_roster WHERE facility_id = ? AND team_id = ? AND player_id IS NOT NULL').all(facility.id, team.id).map(r => r.player_id));
  const ins = db.prepare(
    `INSERT INTO facility_roster (facility_id, team_id, first_name, last_name, jersey, positions, bats, throws, grad_year, player_id, membership_id, created_by_kind)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'system')`
  );
  let copied = 0;
  for (const m of members) {
    if (have.has(m.player_id)) continue;
    have.add(m.player_id);
    ins.run(facility.id, team.id, m.first_name, m.last_name, m.jersey || '', m.positions || '', ['R', 'L', 'S'].includes(m.bats) ? m.bats : '', ['R', 'L'].includes(m.throws) ? m.throws : '', m.grad_year || null, m.player_id, m.id);
    copied++;
  }
  if (info.changes) activity(db, facility, { kind: 'internal', ...actor }, 'team_linked', `${team.name} linked${copied ? ` with ${copied} rostered player${copied === 1 ? '' : 's'}` : ''}`);
  return { team_id: team.id, copied };
}

export function unlinkTeam(db, facility, teamId, actor) {
  const t = teamsView(db, facility.id).find(x => x.id === Number(teamId));
  if (!t) fail('Team not found', 404);
  db.prepare('DELETE FROM facility_teams WHERE facility_id = ? AND team_id = ?').run(facility.id, Number(teamId));
  activity(db, facility, { kind: 'internal', ...actor }, 'team_unlinked', `${t.name} unlinked (its roster and games are kept)`);
}

// ── Command: roster identity ─────────────────────────────────────────────
export function rosterForStaff(db, facility, teamId) {
  if (!teamIdSet(db, facility.id).has(Number(teamId))) fail('Team not found', 404);
  const index = loadPlayerIndex(db);
  return db.prepare('SELECT * FROM facility_roster WHERE facility_id = ? AND team_id = ? ORDER BY status, last_name, first_name').all(facility.id, Number(teamId)).map(r => {
    const player = r.player_id ? db.prepare('SELECT id, first_name, last_name, slug, grad_year, is_public FROM players WHERE id = ?').get(r.player_id) : null;
    const candidates = r.player_id ? [] : scorePlayerCandidates(db, index, { first_name: r.first_name, last_name: r.last_name, birth_year: r.grad_year ? r.grad_year - 18 : null }, { teamIds: [r.team_id] });
    return {
      ...r, parent_email: undefined, has_parent_email: !!r.parent_email, player, candidates, ambiguous: isAmbiguous(candidates),
      confirmed_by_name: r.confirmed_by ? db.prepare('SELECT name FROM admins WHERE id = ?').get(r.confirmed_by)?.name : null,
    };
  });
}

function ensureMembership(db, r, playerId) {
  const m = db.prepare("SELECT id FROM roster_memberships WHERE player_id = ? AND team_id = ? AND status = 'active' AND (end_date IS NULL OR end_date >= ?)").get(playerId, r.team_id, today());
  if (m) return m.id;
  return db.prepare('INSERT INTO roster_memberships (player_id, team_id, start_date, jersey, positions) VALUES (?, ?, ?, ?, ?)')
    .run(playerId, r.team_id, today(), r.jersey || '', r.positions || '').lastInsertRowid;
}

// Staff confirm who a roster player is (link an existing profile or create a
// private one). The decision reaches every game that names them: drafts are
// updated in place, submitted games get the same decision on their record.
export function confirmRosterIdentity(db, facility, rosterId, body, actor) {
  const r = rosterRow(db, facility, rosterId);
  const action = body.action;
  const note = str(body.note, 500);
  let playerId = null;
  if (action === 'unlink') {
    // This parent was sent the wrong player's profile.
    revokeInvite(db, r.player_id, r.parent_email);
    db.prepare("UPDATE facility_roster SET player_id = NULL, membership_id = NULL, confirmed_by = NULL, confirmed_at = NULL, updated_at = datetime('now') WHERE id = ?").run(r.id);
    activity(db, facility, { kind: 'internal', ...actor }, 'roster_unlinked', `${r.first_name} ${r.last_name} unlinked from their profile`);
    return rosterRow(db, facility, r.id);
  }
  if (action === 'link') {
    playerId = Number(body.player_id);
    if (!db.prepare('SELECT 1 FROM players WHERE id = ?').get(playerId)) fail('player_id must be an existing player');
  } else if (action === 'new_player') {
    const index = loadPlayerIndex(db);
    const candidates = scorePlayerCandidates(db, index, { first_name: r.first_name, last_name: r.last_name }, { teamIds: [r.team_id] });
    if (candidates.some(c => c.confidence !== 'low') && !note) fail('There are possible matches — say why none of them is this player before creating a new one.', 409);
    const pos = String(r.positions || '').split(',')[0].trim();
    playerId = db.prepare('INSERT INTO players (first_name, last_name, slug, is_public, grad_year, primary_position, bats, throws) VALUES (?, ?, ?, 0, ?, ?, ?, ?)')
      .run(r.first_name, r.last_name, newSlug(r.first_name, r.last_name), r.grad_year || null, pos, r.bats || '', r.throws || '').lastInsertRowid;
  } else {
    fail('action must be link, new_player or unlink');
  }
  db.transaction(() => {
    if (r.player_id !== playerId) revokeInvite(db, r.player_id, r.parent_email);
    const membershipId = ensureMembership(db, r, playerId);
    db.prepare("UPDATE facility_roster SET player_id = ?, membership_id = ?, confirmed_by = ?, confirmed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
      .run(playerId, membershipId, actor.id, r.id);
    db.prepare('UPDATE facility_game_players SET player_id = ? WHERE roster_id = ? AND player_id IS NULL').run(playerId, r.id);
    for (const a of db.prepare("SELECT a.id, a.submission_id FROM intake_athletes a WHERE a.facility_roster_id = ? AND a.resolution IN ('pending', 'deferred')").all(r.id)) {
      const sub = db.prepare('SELECT * FROM intake_submissions WHERE id = ?').get(a.submission_id);
      if (sub.status === 'draft') {
        db.prepare("UPDATE intake_athletes SET player_id = ?, resolution = 'linked_existing', resolution_note = 'confirmed on the facility roster' WHERE id = ?").run(playerId, a.id);
      } else if (!['closed', 'declined'].includes(sub.status)) {
        resolveAthlete(db, sub, a.id, { action: 'link', player_id: playerId, note: note || 'Confirmed on the facility roster' }, actor);
      }
    }
  })();
  const p = db.prepare('SELECT first_name, last_name FROM players WHERE id = ?').get(playerId);
  const rosterName = `${r.first_name} ${r.last_name}`;
  const profileName = `${p.first_name} ${p.last_name}`;
  activity(db, facility, { kind: 'internal', ...actor }, 'roster_confirmed',
    action === 'new_player' ? `${rosterName} confirmed as a new player`
      : profileName.toLowerCase() === rosterName.toLowerCase() ? `${rosterName} confirmed` : `${rosterName} confirmed as ${profileName}`);
  return rosterRow(db, facility, r.id);
}

// ── Command: events and history ──────────────────────────────────────────
export function linkEventTournament(db, facility, eventId, tournamentId, actor) {
  const e = eventRow(db, facility, eventId);
  const tid = tournamentId ? Number(tournamentId) : null;
  if (tid && !db.prepare('SELECT 1 FROM tournaments WHERE id = ?').get(tid)) fail('Tournament not found', 404);
  db.prepare("UPDATE facility_events SET tournament_id = ?, updated_at = datetime('now') WHERE id = ?").run(tid, e.id);
  activity(db, facility, { kind: 'internal', ...actor }, 'event_linked', tid ? `${e.name} linked to ${db.prepare('SELECT name FROM tournaments WHERE id = ?').get(tid).name}` : `${e.name} unlinked from its tournament`);
}

export function linkHistory(db, facility, body, actor) {
  const who = { kind: 'internal', ...actor };
  if (body.submission) {
    const ref = str(body.submission, 40).toUpperCase();
    const s = db.prepare('SELECT * FROM intake_submissions WHERE public_id = ? OR id = ?').get(ref, Number(ref) || -1);
    if (!s) fail('Submission not found', 404);
    if (s.facility_id && s.facility_id !== facility.id) fail('That submission belongs to another facility.', 409);
    db.prepare('UPDATE intake_submissions SET facility_id = ? WHERE id = ?').run(facility.id, s.id);
    addEvent(db, { submissionId: s.id, accountId: s.account_id, actorKind: 'staff', actorId: actor.id, type: 'facility_linked', message: `Linked to the ${facility.name} workspace` });
    activity(db, facility, who, 'history_linked', `Submission ${s.public_id} linked`);
    return;
  }
  const jobId = Number(body.job_id);
  const job = jobId ? db.prepare('SELECT t.name AS team_name FROM cmd_jobs j LEFT JOIN teams t ON t.id = j.team_id WHERE j.id = ?').get(jobId) : null;
  if (!job) fail('Job not found', 404);
  const eventId = body.event_id ? eventRow(db, facility, body.event_id).id : null;
  try {
    db.prepare('INSERT INTO facility_history_links (facility_id, job_id, event_id, note, linked_by, team_name) VALUES (?, ?, ?, ?, ?, ?)').run(facility.id, jobId, eventId, str(body.note, 300), actor.id, job.team_name || '');
  } catch { fail('That job is already linked.', 409); }
  activity(db, facility, who, 'history_linked', `Command job #${jobId} linked`);
}

export function unlinkHistory(db, facility, kind, id, actor) {
  if (kind === 'job') {
    if (!db.prepare('DELETE FROM facility_history_links WHERE id = ? AND facility_id = ?').run(Number(id), facility.id).changes) fail('Link not found', 404);
  } else {
    const s = db.prepare('SELECT * FROM intake_submissions WHERE id = ? AND facility_id = ?').get(Number(id), facility.id);
    if (!s) fail('Link not found', 404);
    if (db.prepare('SELECT 1 FROM facility_games WHERE submission_id = ?').get(s.id)) fail('This is one of the facility’s own games, not a linked record.', 409);
    db.prepare('UPDATE intake_submissions SET facility_id = NULL WHERE id = ?').run(s.id);
  }
  activity(db, facility, { kind: 'internal', ...actor }, 'history_unlinked', `${kind === 'job' ? 'Job' : 'Submission'} link removed`);
}

export function facilitiesList(db) {
  return db.prepare(
    `SELECT f.*, o.name AS organization_name,
            (SELECT COUNT(*) FROM facility_teams WHERE facility_id = f.id AND status = 'active') AS teams,
            (SELECT COUNT(*) FROM facility_users WHERE facility_id = f.id) AS users,
            (SELECT COUNT(*) FROM facility_events WHERE facility_id = f.id AND status = 'active') AS events,
            (SELECT COUNT(*) FROM facility_games g JOIN intake_submissions s ON s.id = g.submission_id WHERE g.facility_id = f.id AND ${DISCARDED}) AS games,
            (SELECT COUNT(*) FROM facility_games g JOIN intake_submissions s ON s.id = g.submission_id WHERE g.facility_id = f.id AND s.status NOT IN ('draft', 'closed', 'declined')) AS open_games,
            (SELECT MAX(created_at) FROM facility_activity WHERE facility_id = f.id) AS last_activity
       FROM facilities f JOIN organizations o ON o.id = f.organization_id ORDER BY f.status = 'archived', f.name`
  ).all();
}

export function facilityOverview(db, facility) {
  return {
    facility: { ...facility, organization_name: db.prepare('SELECT name FROM organizations WHERE id = ?').get(facility.organization_id)?.name },
    users: usersView(db, facility.id, { withLinks: true }),
    teams: teamsView(db, facility.id),
    events: eventsView(db, facility.id),
    games: gameRows(db, facility.id, { internal: true }),
    history: historyView(db, facility.id),
    activity: db.prepare('SELECT * FROM facility_activity WHERE facility_id = ? ORDER BY id DESC LIMIT 60').all(facility.id),
    packages: Object.entries(INTAKE_PACKAGES).filter(([, p]) => p.command_package).map(([key, p]) => ({ key, label: p.label })),
    billing: Object.entries(BILLING).map(([key, label]) => ({ key, label })),
  };
}

export { isoDate };
