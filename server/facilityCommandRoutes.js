// Command → Facilities: set up a facility workspace, its users, team links and
// roster identities, events and known history. Any internal role can look;
// admin and fulfillment make changes. A new facility is configuration here,
// never code.
//
//   GET|POST /api/command/facilities · GET|PUT /api/command/facilities/:id
//   POST /api/command/facilities/:id/users · PUT|DELETE /api/command/facility-users/:id · POST …/reissue
//   POST /api/command/facilities/:id/teams · DELETE /api/command/facilities/:id/teams/:teamId
//   GET|POST /api/command/facilities/:id/teams/:teamId/roster · PUT /api/command/facility-roster/:id
//   POST /api/command/facility-roster/:id/identity
//   GET|POST /api/command/facilities/:id/claim-links   parents' emails, and sending them the link to a profile
//   PUT  /api/command/facility-events/:id            link the canonical tournament record
//   POST /api/command/facilities/:id/history · DELETE /api/command/facilities/:id/history/:kind/:linkId
import {
  loadFacility, facilitiesList, facilityOverview, createFacility, updateFacility, addFacilityUser, updateFacilityUser, removeFacilityUser,
  reissueAccess, linkTeam, createFacilityTeam, unlinkTeam, rosterForStaff, addRosterPlayers, updateRosterPlayer, removeRosterPlayer,
  restoreRosterPlayer, confirmRosterIdentity, linkEventTournament, linkHistory, unlinkHistory, usersView,
} from './facilityService.js';
import { claimLinksView, claimsReady, sendClaimLinks } from './facilityClaimLinks.js';

const respond = fn => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.status ? err.message : `Facility action failed: ${err.message}` });
  }
};
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

export function mountFacilityCommandRoutes(app, { db, requireInternal, requireInternalRole }) {
  const canManage = requireInternalRole('admin', 'fulfillment');
  // Everything that writes is canManage, the roles that may see parents' emails.
  const actor = req => ({ kind: 'internal', ...req.internal, can_see_emails: true });
  const facility = req => loadFacility(db, req.params.id);
  const userRow = req => {
    const u = db.prepare('SELECT * FROM facility_users WHERE id = ?').get(Number(req.params.userId));
    if (!u) fail('User not found', 404);
    return { u, f: loadFacility(db, u.facility_id) };
  };
  const rosterRowFacility = req => {
    const r = db.prepare('SELECT facility_id FROM facility_roster WHERE id = ?').get(Number(req.params.rosterId));
    if (!r) fail('Player not found', 404);
    return loadFacility(db, r.facility_id);
  };
  const overview = (req, f) => ({
    ...facilityOverview(db, f),
    can_manage: ['admin', 'fulfillment'].includes(req.internal.role),
    claims_ready: claimsReady(db, f),
    tournaments: db.prepare('SELECT id, name, start_date, end_date FROM tournaments WHERE archived = 0 ORDER BY start_date DESC').all(),
    all_teams: db.prepare(
      `SELECT t.id, t.name, t.age_group, t.level, o.name AS organization_name FROM teams t JOIN organizations o ON o.id = t.organization_id
        WHERE t.active = 1 ORDER BY t.name`
    ).all(),
  });

  app.get('/api/command/facilities', requireInternal, respond((req, res) => {
    res.json({
      facilities: facilitiesList(db),
      can_manage: ['admin', 'fulfillment'].includes(req.internal.role),
      organizations: db.prepare(
        'SELECT o.id, o.name FROM organizations o WHERE o.archived = 0 AND NOT EXISTS (SELECT 1 FROM facilities f WHERE f.organization_id = o.id) ORDER BY o.name'
      ).all(),
    });
  }));

  app.post('/api/command/facilities', canManage, respond((req, res) => {
    const f = createFacility(db, req.body || {}, req.internal);
    res.status(201).json({ facility: f });
  }));

  app.get('/api/command/facilities/:id', requireInternal, respond((req, res) => {
    res.json(overview(req, facility(req)));
  }));

  app.put('/api/command/facilities/:id', canManage, respond((req, res) => {
    const f = updateFacility(db, facility(req), req.body || {}, req.internal);
    res.json(overview(req, f));
  }));

  // ── People ─────────────────────────────────────────────────────────────
  app.post('/api/command/facilities/:id/users', canManage, respond((req, res) => {
    const f = facility(req);
    const r = addFacilityUser(db, f, req.body || {}, actor(req));
    res.status(201).json({ ...r, users: usersView(db, f.id, { withLinks: true }) });
  }));

  app.put('/api/command/facility-users/:userId', canManage, respond((req, res) => {
    const { u, f } = userRow(req);
    updateFacilityUser(db, f, u.id, req.body || {}, actor(req));
    res.json({ users: usersView(db, f.id, { withLinks: true }) });
  }));

  app.delete('/api/command/facility-users/:userId', canManage, respond((req, res) => {
    const { u, f } = userRow(req);
    removeFacilityUser(db, f, u.id, actor(req));
    res.json({ users: usersView(db, f.id, { withLinks: true }) });
  }));

  app.post('/api/command/facility-users/:userId/reissue', canManage, respond((req, res) => {
    const { u, f } = userRow(req);
    const r = reissueAccess(db, f, u.id, actor(req));
    res.json({ ...r, users: usersView(db, f.id, { withLinks: true }) });
  }));

  // ── Teams and roster identity ──────────────────────────────────────────
  app.post('/api/command/facilities/:id/teams', canManage, respond((req, res) => {
    const f = facility(req);
    const b = req.body || {};
    const r = b.team_id ? linkTeam(db, f, b.team_id, req.internal) : { team_id: createFacilityTeam(db, f, b.new_team || {}, req.internal).id, copied: 0 };
    res.status(201).json({ ...r, ...overview(req, f) });
  }));

  app.delete('/api/command/facilities/:id/teams/:teamId', canManage, respond((req, res) => {
    const f = facility(req);
    unlinkTeam(db, f, req.params.teamId, req.internal);
    res.json(overview(req, f));
  }));

  app.get('/api/command/facilities/:id/teams/:teamId/roster', requireInternal, respond((req, res) => {
    res.json({ roster: rosterForStaff(db, facility(req), req.params.teamId) });
  }));

  app.post('/api/command/facilities/:id/teams/:teamId/roster', canManage, respond((req, res) => {
    const f = facility(req);
    const list = Array.isArray(req.body?.players) ? req.body.players : [req.body || {}];
    const r = addRosterPlayers(db, f, Number(req.params.teamId), list, actor(req));
    res.status(201).json({ ...r, roster: rosterForStaff(db, f, req.params.teamId) });
  }));

  app.put('/api/command/facility-roster/:rosterId', canManage, respond((req, res) => {
    const f = rosterRowFacility(req);
    const b = req.body || {};
    let r;
    if (b.status === 'removed') { removeRosterPlayer(db, f, req.params.rosterId, actor(req)); r = db.prepare('SELECT * FROM facility_roster WHERE id = ?').get(Number(req.params.rosterId)); }
    else if (b.status === 'active') { restoreRosterPlayer(db, f, req.params.rosterId, actor(req)); r = db.prepare('SELECT * FROM facility_roster WHERE id = ?').get(Number(req.params.rosterId)); }
    else r = updateRosterPlayer(db, f, req.params.rosterId, b, actor(req));
    res.json({ roster: rosterForStaff(db, f, r.team_id) });
  }));

  app.post('/api/command/facility-roster/:rosterId/identity', canManage, respond((req, res) => {
    const f = rosterRowFacility(req);
    const r = confirmRosterIdentity(db, f, req.params.rosterId, req.body || {}, req.internal);
    res.json({ roster: rosterForStaff(db, f, r.team_id) });
  }));

  // ── Claim links ────────────────────────────────────────────────────────
  app.get('/api/command/facilities/:id/claim-links', canManage, respond((req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(claimLinksView(db, facility(req)));
  }));

  app.post('/api/command/facilities/:id/claim-links', canManage, respond(async (req, res) => {
    const f = facility(req);
    const r = await sendClaimLinks(db, f, req.body || {}, actor(req));
    res.json({ ...r, ...claimLinksView(db, f) });
  }));

  // ── Events and history ─────────────────────────────────────────────────
  app.put('/api/command/facility-events/:eventId', canManage, respond((req, res) => {
    const e = db.prepare('SELECT facility_id FROM facility_events WHERE id = ?').get(Number(req.params.eventId));
    if (!e) fail('Event not found', 404);
    const f = loadFacility(db, e.facility_id);
    linkEventTournament(db, f, req.params.eventId, req.body?.tournament_id, req.internal);
    res.json(overview(req, f));
  }));

  app.post('/api/command/facilities/:id/history', canManage, respond((req, res) => {
    const f = facility(req);
    linkHistory(db, f, req.body || {}, req.internal);
    res.status(201).json(overview(req, f));
  }));

  app.delete('/api/command/facilities/:id/history/:kind/:linkId', canManage, respond((req, res) => {
    const f = facility(req);
    unlinkHistory(db, f, req.params.kind, req.params.linkId, req.internal);
    res.json(overview(req, f));
  }));
}
