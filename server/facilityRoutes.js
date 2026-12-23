// The facility portal API (/facility/{slug} in the site). Every route checks
// the caller against the facility's user list on each request, so removing a
// user takes effect at once; anyone who is not on it gets a 404.
//
//   GET    /api/facility/:slug                          the workspace home
//   POST   /api/facility/:slug/teams                    add a team (facility admins)
//   PUT    /api/facility/:slug/teams/:teamId            rename, age division, archive or restore (facility admins)
//   GET    /api/facility/:slug/teams/:teamId            one team's roster
//   POST   /api/facility/:slug/teams/:teamId/roster     add players (one, many, or a pasted list)
//   PUT    /api/facility/:slug/roster/:id · DELETE · POST …/restore
//   POST   /api/facility/:slug/events · PUT …/events/:id
//   GET    /api/facility/:slug/games · POST (start a game)
//   GET    /api/facility/:slug/games/:id · PUT (details + lineups)
//   GET    …/games/:id/terms · POST …/rights · POST …/files · POST …/submit · …/discard · …/reply
//   POST   /api/facility/:slug/files/:fileId/parts/presign · parts/:n · complete · pause · DELETE
//   POST   /api/facility/:slug/users · PUT|DELETE …/users/:id · POST …/users/:id/reissue
import express from 'express';
import { bearerToken } from './principals.js';
import { parseRosterPaste } from './facilityLogic.js';
import {
  facilityBySlug, portalViewer, workspaceView, teamsView, createFacilityTeam, updateFacilityTeam, rosterView, addRosterPlayers, updateRosterPlayer, removeRosterPlayer, restoreRosterPlayer,
  createEvent, updateEvent, gameRows, createGame, loadGame, saveGame, gameView, gameTerms, submitGame, discardGame, facilityFile, gameSubmission,
  addFacilityUser, updateFacilityUser, removeFacilityUser, reissueAccess, usersView, activity, teamIdSet,
} from './facilityService.js';
import {
  acceptRights, registerFile, presignFilePart, appendFilePart, completeFile, pauseFile, removeFile, customerFileView, customerReply,
} from './intakeService.js';
import { makeLimiter, rateLimit, clientIp } from './rateLimit.js';

const respond = fn => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    const body = { error: err.status ? err.message : `Something went wrong — please try again. (${err.message})` };
    if (err.code) body.code = err.code;
    if (err.missing) body.missing = err.missing;
    res.status(err.status || 500).json(body);
  }
};
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

export function mountFacilityRoutes(app, { db, principals }) {
  const writes = makeLimiter({ limit: 1200, windowMs: 60 * 60 * 1000 });
  const limited = rateLimit([{ limiter: writes, key: req => `facility:${req.viewer?.kind}:${req.viewer?.id}`, message: 'Too many requests.' }]);

  // Resolve the workspace and the caller once per request.
  const portal = (req, res, next) => {
    try {
      req.facility = facilityBySlug(db, req.params.slug);
      req.viewer = portalViewer(db, principals, bearerToken(req), req.facility);
      next();
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    }
  };
  const uploader = req => {
    if (req.viewer.kind !== 'facility' || !req.viewer.can_upload) fail('Uploads come from the facility’s own users.', 403);
  };
  const manager = req => {
    if (!req.viewer.can_manage_users) fail('Only a facility admin can manage who has access.', 403);
  };
  const editor = req => {
    if (req.facility.status !== 'active') fail('This workspace is paused — nothing can be changed right now.', 409);
    if (!req.viewer.can_edit) fail('Your role can view this workspace but not change it.', 403);
  };
  const teamManager = req => {
    editor(req);
    if (!req.viewer.can_manage_teams) fail('Only a facility admin can add or change teams.', 403);
  };
  const game = req => loadGame(db, req.facility, req.params.id);
  const file = req => facilityFile(db, req.facility, req.params.fileId);

  app.get('/api/facility/:slug', portal, respond((req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(workspaceView(db, req.facility, req.viewer));
  }));

  // ── Teams and rosters ──────────────────────────────────────────────────
  app.post('/api/facility/:slug/teams', portal, limited, respond((req, res) => {
    teamManager(req);
    res.status(201).json({ team: createFacilityTeam(db, req.facility, { name: req.body?.name, age_group: req.body?.age_group }, req.viewer) });
  }));

  app.put('/api/facility/:slug/teams/:teamId', portal, limited, respond((req, res) => {
    teamManager(req);
    res.json({ team: updateFacilityTeam(db, req.facility, req.params.teamId, req.body || {}, req.viewer) });
  }));

  // ── Rosters ────────────────────────────────────────────────────────────
  app.get('/api/facility/:slug/teams/:teamId', portal, respond((req, res) => {
    const team = teamsView(db, req.facility.id).find(t => String(t.id) === String(req.params.teamId));
    if (!team) fail('Team not found', 404);
    const all = rosterView(db, req.facility.id, team.id, { includeRemoved: true, emails: req.viewer.can_see_emails });
    res.set('Cache-Control', 'no-store');
    res.json({ team, roster: all.filter(r => r.status === 'active'), removed: all.filter(r => r.status === 'removed') });
  }));

  app.post('/api/facility/:slug/roster/parse', portal, respond((req, res) => {
    res.json(parseRosterPaste(req.body?.text));
  }));

  app.post('/api/facility/:slug/teams/:teamId/roster', portal, limited, respond((req, res) => {
    editor(req);
    const list = Array.isArray(req.body?.players) ? req.body.players : [req.body || {}];
    const r = addRosterPlayers(db, req.facility, Number(req.params.teamId), list, req.viewer);
    res.status(201).json({ ...r, roster: rosterView(db, req.facility.id, Number(req.params.teamId), { emails: req.viewer.can_see_emails }) });
  }));

  app.put('/api/facility/:slug/roster/:id', portal, limited, respond((req, res) => {
    editor(req);
    const r = updateRosterPlayer(db, req.facility, req.params.id, req.body || {}, req.viewer);
    res.json({ roster: rosterView(db, req.facility.id, r.team_id, { emails: req.viewer.can_see_emails }) });
  }));

  app.delete('/api/facility/:slug/roster/:id', portal, respond((req, res) => {
    editor(req);
    removeRosterPlayer(db, req.facility, req.params.id, req.viewer);
    res.json({ ok: true });
  }));

  app.post('/api/facility/:slug/roster/:id/restore', portal, respond((req, res) => {
    editor(req);
    restoreRosterPlayer(db, req.facility, req.params.id, req.viewer);
    res.json({ ok: true });
  }));

  // ── Events ─────────────────────────────────────────────────────────────
  app.post('/api/facility/:slug/events', portal, limited, respond((req, res) => {
    editor(req);
    res.status(201).json({ event: createEvent(db, req.facility, req.body || {}, req.viewer) });
  }));

  app.put('/api/facility/:slug/events/:id', portal, limited, respond((req, res) => {
    editor(req);
    res.json({ event: updateEvent(db, req.facility, req.params.id, req.body || {}, req.viewer) });
  }));

  // ── Games ──────────────────────────────────────────────────────────────
  app.get('/api/facility/:slug/games', portal, respond((req, res) => {
    res.json({ games: gameRows(db, req.facility.id, { event: req.query.event, team: req.query.team, status: req.query.status }) });
  }));

  app.post('/api/facility/:slug/games', portal, limited, respond((req, res) => {
    const g = createGame(db, req.facility, req.viewer, req.body || {});
    res.status(201).json(gameView(db, req.facility, g, req.viewer));
  }));

  app.get('/api/facility/:slug/games/:id', portal, respond((req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(gameView(db, req.facility, game(req), req.viewer));
  }));

  app.put('/api/facility/:slug/games/:id', portal, limited, respond((req, res) => {
    const g = saveGame(db, req.facility, game(req), req.viewer, req.body || {});
    res.json(gameView(db, req.facility, g, req.viewer));
  }));

  app.get('/api/facility/:slug/games/:id/terms', portal, respond((req, res) => {
    game(req);
    res.json(gameTerms(req.facility));
  }));

  app.post('/api/facility/:slug/games/:id/rights', portal, limited, respond((req, res) => {
    uploader(req);
    const g = game(req);
    acceptRights(db, gameSubmission(db, g), req.viewer.account, req.body || {}, { ip: clientIp(req), userAgent: req.headers['user-agent'] });
    activity(db, req.facility, req.viewer, 'terms_accepted', 'Footage terms accepted', g.id);
    res.status(201).json(gameView(db, req.facility, g, req.viewer));
  }));

  app.post('/api/facility/:slug/games/:id/files', portal, limited, respond(async (req, res) => {
    uploader(req);
    const r = await registerFile(db, gameSubmission(db, game(req)), req.viewer.account, req.body || {});
    res.status(r.duplicate ? 200 : 201).json({ ...r, file: r.file ? customerFileView(r.file) : null });
  }));

  app.post('/api/facility/:slug/files/:fileId/parts/presign', portal, respond(async (req, res) => {
    uploader(req);
    res.json({ url: await presignFilePart(db, file(req), req.body || {}) });
  }));

  app.post('/api/facility/:slug/files/:fileId/parts/:partNumber', portal, express.raw({ type: '*/*', limit: '64mb' }), respond((req, res) => {
    uploader(req);
    appendFilePart(db, file(req), req.params.partNumber, req.body);
    res.json({ ok: true, received: req.body.length });
  }));

  app.post('/api/facility/:slug/files/:fileId/complete', portal, respond(async (req, res) => {
    uploader(req);
    res.json({ file: customerFileView(await completeFile(db, file(req), req.body || {})) });
  }));

  app.post('/api/facility/:slug/files/:fileId/pause', portal, respond((req, res) => {
    uploader(req);
    res.json({ file: customerFileView(pauseFile(db, file(req))) });
  }));

  app.delete('/api/facility/:slug/files/:fileId', portal, respond(async (req, res) => {
    uploader(req);
    const f = file(req);
    const sub = db.prepare('SELECT * FROM intake_submissions WHERE id = ?').get(f.submission_id);
    await removeFile(db, sub, f, req.viewer.account);
    res.json({ ok: true });
  }));

  app.post('/api/facility/:slug/games/:id/submit', portal, respond((req, res) => {
    const g = game(req);
    submitGame(db, req.facility, g, req.viewer);
    res.json(gameView(db, req.facility, g, req.viewer));
  }));

  app.post('/api/facility/:slug/games/:id/discard', portal, respond(async (req, res) => {
    await discardGame(db, req.facility, game(req), req.viewer);
    res.json({ ok: true });
  }));

  app.post('/api/facility/:slug/games/:id/reply', portal, limited, respond((req, res) => {
    uploader(req);
    const g = game(req);
    customerReply(db, gameSubmission(db, g), req.viewer.account, req.body?.message);
    activity(db, req.facility, req.viewer, 'message_sent', 'Message sent to Diamond Metrics', g.id);
    res.status(201).json(gameView(db, req.facility, g, req.viewer));
  }));

  // ── People ─────────────────────────────────────────────────────────────
  app.post('/api/facility/:slug/users', portal, limited, respond((req, res) => {
    manager(req);
    const r = addFacilityUser(db, req.facility, req.body || {}, req.viewer);
    res.status(201).json({ ...r, users: usersView(db, req.facility.id, { withLinks: true }) });
  }));

  app.put('/api/facility/:slug/users/:id', portal, respond((req, res) => {
    manager(req);
    updateFacilityUser(db, req.facility, req.params.id, req.body || {}, req.viewer);
    res.json({ users: usersView(db, req.facility.id, { withLinks: true }) });
  }));

  app.delete('/api/facility/:slug/users/:id', portal, respond((req, res) => {
    manager(req);
    removeFacilityUser(db, req.facility, req.params.id, req.viewer);
    res.json({ users: usersView(db, req.facility.id, { withLinks: true }) });
  }));

  app.post('/api/facility/:slug/users/:id/reissue', portal, respond((req, res) => {
    manager(req);
    const r = reissueAccess(db, req.facility, req.params.id, req.viewer);
    res.json({ ...r, users: usersView(db, req.facility.id, { withLinks: true }) });
  }));

  // Used by the staff portal's home: the workspaces this login can open.
  app.get('/api/facility-memberships', (req, res) => {
    const staff = principals.staffFromToken(bearerToken(req));
    if (!staff) return res.status(401).json({ error: 'Not authenticated' });
    res.json({
      facilities: db.prepare(
        `SELECT f.id, f.slug, f.name, fu.role FROM facility_users fu JOIN facilities f ON f.id = fu.facility_id
          WHERE fu.email = ? AND f.status != 'archived' ORDER BY f.name`
      ).all(staff.email),
    });
  });

  return { teamIdSet };
}
