// Staff access by email (coach/director dashboards, event booth logins): an
// assignment row keyed by email, and an invite link when that email has no
// staff account yet. Shared by index.js (teams, tournaments) and
// eventRoutes.js (events).
import { randomBytes } from 'node:crypto';
import { hashPassword, verifyPassword } from './db.js';

// Existing account → no invite needed, the assignment alone grants access.
export function upsertStaffInvite(db, email) {
  if (db.prepare('SELECT 1 FROM staff_users WHERE email = ?').get(email)) return null;
  const existing = db.prepare(
    `SELECT token FROM staff_invites WHERE email = ? AND claimed_at IS NULL AND expires_at > datetime('now')`
  ).get(email);
  if (existing) return existing.token;
  const token = randomBytes(16).toString('hex');
  db.prepare(`INSERT INTO staff_invites (token, email, expires_at) VALUES (?, ?, datetime('now', '+30 days'))`).run(token, email);
  return token;
}

// table / col are module constants at every call site, never request input.
export function accessList(db, table, col, id) {
  return db.prepare(
    `SELECT au.*, su.name AS claimed_name,
            CASE WHEN su.id IS NULL THEN 0 ELSE 1 END AS claimed,
            (SELECT token FROM staff_invites si WHERE si.email = au.email AND si.claimed_at IS NULL AND si.expires_at > datetime('now')) AS invite_token
     FROM ${table} au LEFT JOIN staff_users su ON su.email = au.email
     WHERE au.${col} = ? ORDER BY au.email`
  ).all(id);
}

// Public: look at and claim a staff invite (coach, director, booth or facility
// login). A reset invite sets a new password on the existing login.
export function mountStaffInviteRoutes(app, { db, principals }) {
  app.get('/api/staff-invites/:token', (req, res) => {
    const invite = db.prepare('SELECT * FROM staff_invites WHERE token = ?').get(req.params.token);
    if (!invite) return res.status(404).json({ error: 'Invite not found' });
    const teams = db.prepare('SELECT t.name FROM team_users tu JOIN teams t ON t.id = tu.team_id WHERE tu.email = ?').all(invite.email).map(r => r.name);
    const tournaments = db.prepare('SELECT tr.name FROM tournament_users tu JOIN tournaments tr ON tr.id = tu.tournament_id WHERE tu.email = ?').all(invite.email).map(r => r.name);
    const events = db.prepare('SELECT e.name FROM event_users eu JOIN signup_events e ON e.id = eu.event_id WHERE eu.email = ?').all(invite.email).map(r => r.name);
    const facilities = db.prepare("SELECT f.name, f.slug FROM facility_users fu JOIN facilities f ON f.id = fu.facility_id WHERE fu.email = ? AND f.status != 'archived'").all(invite.email);
    res.json({
      email: invite.email,
      claimed: !!invite.claimed_at,
      expired: db.prepare(`SELECT 1 FROM staff_invites WHERE token = ? AND expires_at <= datetime('now')`).get(req.params.token) != null,
      reset: !!invite.reset,
      name: invite.reset ? db.prepare('SELECT name FROM staff_users WHERE email = ?').get(invite.email)?.name || '' : '',
      teams, tournaments, events, facilities,
    });
  });

  app.post('/api/staff-invites/:token/claim', (req, res) => {
    const invite = db.prepare(`SELECT * FROM staff_invites WHERE token = ? AND expires_at > datetime('now')`).get(req.params.token);
    if (!invite) return res.status(404).json({ error: 'This invite link is invalid or has expired' });
    if (invite.claimed_at) return res.status(409).json({ error: 'This invite has already been claimed' });

    const name = String((req.body || {}).name || '').trim();
    const password = String((req.body || {}).password || '');
    if (!name) return res.status(400).json({ error: 'Name is required' });
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    // Sign-in tries player logins first: the same password on both would
    // always open the player profile, never this.
    const parent = db.prepare('SELECT password_hash FROM player_users WHERE email = ?').get(invite.email);
    if (parent && verifyPassword(password, parent.password_hash)) {
      return res.status(409).json({ error: 'That is the password for your player profile login. Choose a different one here, so each password opens the right place.' });
    }
    // A reset link (issued from a facility's people list): a new password for
    // the existing login, and every session it had ends.
    if (invite.reset) {
      const su = db.prepare('SELECT * FROM staff_users WHERE email = ?').get(invite.email);
      if (!su) return res.status(404).json({ error: 'This reset link is no longer valid' });
      db.prepare('UPDATE staff_users SET name = ?, password_hash = ? WHERE id = ?').run(name, hashPassword(password), su.id);
      db.prepare('DELETE FROM staff_sessions WHERE staff_user_id = ?').run(su.id);
      db.prepare(`UPDATE staff_invites SET claimed_at = datetime('now') WHERE token = ?`).run(invite.token);
      const token = principals.createStaffSession(su.id);
      return res.json({ token, admin: { email: su.email, name, role: 'staff' } });
    }
    if (db.prepare('SELECT 1 FROM staff_users WHERE email = ?').get(invite.email)) {
      return res.status(409).json({ error: 'An account with this email already exists — sign in instead' });
    }

    const info = db.prepare('INSERT INTO staff_users (email, name, password_hash) VALUES (?, ?, ?)')
      .run(invite.email, name, hashPassword(password));
    db.prepare(`UPDATE staff_invites SET claimed_at = datetime('now') WHERE token = ?`).run(invite.token);
    const token = principals.createStaffSession(info.lastInsertRowid);
    res.status(201).json({ token, admin: { email: invite.email, name, role: 'staff' } });
  });
}
