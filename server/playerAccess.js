// Player-profile logins: the claim link that creates one, the athletes it
// covers, and its password reset. A login belongs to whoever claimed it —
// usually a parent, so one login can cover several athletes: claiming another
// link with the same email and password adds that athlete.
//
//   POST|GET /api/players/:id/invite     make or read a claim link by hand (admin)
//   GET      /api/invites/:token         what the claim page shows
//   POST     /api/invites/:token/claim   create the login, or add the athlete to one
//   POST     /api/portal/player          look at another athlete on this login
//
// Facility staff email these links in bulk: facilityClaimLinks.js.
import { createHash, randomBytes } from 'node:crypto';
import { hashPassword, verifyPassword } from './db.js';
import { normalizeEmail, isValidEmail } from './intakeLogic.js';
import { sendEmail, emailConfigured, publicUrl } from './notifications.js';
import { makeLimiter, rateLimit, clientIp } from './rateLimit.js';
import { ENV, log } from './observability.js';

export const INVITE_DAYS = 30;
const CLAIM_PASSWORD_MIN = 8;
const RESET_TTL_HOURS = 1;
const hashToken = token => createHash('sha256').update(String(token)).digest('hex');

// The login that covers an athlete, if somebody has claimed them.
export function playerLogin(db, playerId) {
  return db.prepare(
    'SELECT pu.id, pu.email, l.created_at FROM player_user_players l JOIN player_users pu ON pu.id = l.player_user_id WHERE l.player_id = ?'
  ).get(playerId) || null;
}

// Every athlete on a login, the one it opens on first.
export function loginPlayers(db, playerUserId) {
  return db.prepare(
    `SELECT p.id, p.first_name, p.last_name FROM player_user_players l JOIN players p ON p.id = l.player_id JOIN player_users pu ON pu.id = l.player_user_id
      WHERE l.player_user_id = ? ORDER BY p.id != pu.player_id, l.created_at, p.id`
  ).all(playerUserId);
}

// Sign-in tries player logins before coach and facility ones, so the same
// email and password on both would leave the second out of reach.
export function opensStaffLogin(db, email, password) {
  const staff = db.prepare('SELECT password_hash FROM staff_users WHERE email = ?').get(email);
  return !!staff && verifyPassword(password, staff.password_hash);
}
const STAFF_PASSWORD = 'That is the password for your coach or facility login. Choose a different one here, so each password opens the right place.';

// One live link per player: a new one replaces the last.
export function newInvite(db, playerId, { email = '' } = {}) {
  db.prepare('DELETE FROM invites WHERE player_id = ?').run(playerId);
  const token = randomBytes(16).toString('hex');
  db.prepare(`INSERT INTO invites (token, player_id, email, expires_at) VALUES (?, ?, ?, datetime('now', '+${INVITE_DAYS} days'))`).run(token, playerId, email);
  return token;
}

// The address a link went to is no longer the right one: end the link.
export function revokeInvite(db, playerId, email) {
  if (!playerId || !email) return false;
  return db.prepare('DELETE FROM invites WHERE player_id = ? AND email = ? AND claimed_at IS NULL').run(playerId, email).changes > 0;
}

// ── Password reset ───────────────────────────────────────────────────────
// Returns whether this address has a player login, never to the caller.
export async function sendPlayerReset(db, email) {
  const login = db.prepare('SELECT id, email FROM player_users WHERE email = ?').get(email);
  if (!login) return false;
  const token = randomBytes(32).toString('base64url');
  db.prepare(`INSERT INTO player_login_tokens (token_hash, player_user_id, expires_at) VALUES (?, ?, datetime('now', '+${RESET_TTL_HOURS} hours'))`)
    .run(hashToken(token), login.id);
  const url = publicUrl(`/account/reset?token=${token}`);
  if (!emailConfigured()) {
    if (ENV !== 'production') log('info', 'player_email_link', { kind: 'reset_password', email: login.email, url });
    return true;
  }
  const r = await sendEmail({
    to: login.email,
    subject: 'Reset your Diamond Metrics password',
    text: `Hi,\n\nUse this link to choose a new password for your player profile login:\n\n${url}\n\nThe link expires in 1 hour. If you didn't ask to reset your password, you can ignore this email.`,
  });
  if (!r.ok) log('error', 'player_reset_email_failed', { player_user_id: login.id, status: r.status || null });
  return true;
}

// null when the token is not one of ours; the caller tries customer accounts.
export function resetPlayerPassword(db, token, password) {
  const row = db.prepare(
    `SELECT t.*, pu.email, (t.expires_at <= datetime('now')) AS expired FROM player_login_tokens t JOIN player_users pu ON pu.id = t.player_user_id WHERE t.token_hash = ?`
  ).get(hashToken(token));
  if (!row) return null;
  if (row.used_at) return { error: 'This link has already been used. Request a new reset link.' };
  if (row.expired) return { error: 'This link has expired. Request a new reset link.' };
  if (opensStaffLogin(db, row.email, password)) return { error: STAFF_PASSWORD };
  db.transaction(() => {
    db.prepare("UPDATE player_login_tokens SET used_at = datetime('now') WHERE player_user_id = ? AND used_at IS NULL").run(row.player_user_id);
    db.prepare('UPDATE player_users SET password_hash = ? WHERE id = ?').run(hashPassword(password), row.player_user_id);
    // Every session ends — a reset is how you lock out whoever else had it.
    db.prepare('DELETE FROM player_sessions WHERE player_user_id = ?').run(row.player_user_id);
  })();
  return { ok: true };
}

export function mountPlayerAccessRoutes(app, { db, principals }) {
  const { requireAdmin, requirePlayer, createPlayerSession } = principals;
  const INVITE = 'SELECT token, expires_at, claimed_at, email, email_status, emailed_at FROM invites WHERE player_id = ?';

  // ── By hand, from a player's admin page ────────────────────────────────
  app.post('/api/players/:id/invite', requireAdmin, (req, res) => {
    const player = db.prepare('SELECT id FROM players WHERE id = ?').get(req.params.id);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    const account = playerLogin(db, player.id);
    if (account) return res.status(409).json({ error: `Account already claimed by ${account.email}` });
    newInvite(db, player.id);
    res.status(201).json({ invite: db.prepare(INVITE).get(player.id) });
  });

  app.get('/api/players/:id/invite', requireAdmin, (req, res) => {
    const player = db.prepare('SELECT id FROM players WHERE id = ?').get(req.params.id);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    const account = playerLogin(db, player.id);
    res.json({
      invite: db.prepare(`${INVITE} AND expires_at > datetime('now')`).get(player.id) || null,
      account: account && { email: account.email, created_at: account.created_at },
    });
  });

  // ── The claim page ─────────────────────────────────────────────────────
  app.get('/api/invites/:token', (req, res) => {
    const invite = db.prepare(
      `SELECT i.claimed_at, (i.expires_at <= datetime('now')) AS expired, p.first_name, p.last_name
         FROM invites i JOIN players p ON p.id = i.player_id WHERE i.token = ?`
    ).get(req.params.token);
    if (!invite) return res.status(404).json({ error: 'Invite not found' });
    res.json({
      player: { first_name: invite.first_name, last_name: invite.last_name },
      claimed: !!invite.claimed_at,
      expired: !!invite.expired,
    });
  });

  // An existing login's password is checked here, so guesses are limited the
  // way sign-in's are.
  const claimLimits = rateLimit([
    { limiter: makeLimiter({ limit: 60, windowMs: 15 * 60 * 1000 }), key: clientIp, message: 'Too many attempts from this network.' },
    { limiter: makeLimiter({ limit: 10, windowMs: 15 * 60 * 1000 }), key: req => normalizeEmail(req.body?.email) || null, message: 'Too many attempts for this email.' },
  ]);

  app.post('/api/invites/:token/claim', claimLimits, (req, res) => {
    const invite = db.prepare("SELECT * FROM invites WHERE token = ? AND expires_at > datetime('now')").get(req.params.token);
    if (!invite) return res.status(404).json({ error: 'This invite link is invalid or has expired' });
    if (invite.claimed_at) return res.status(409).json({ error: 'This invite has already been claimed' });

    const email = normalizeEmail(req.body?.email);
    const password = String(req.body?.password || '');
    const signingIn = req.body?.existing === true;   // "I already have a login"
    const player = db.prepare('SELECT id, first_name, last_name, slug FROM players WHERE id = ?').get(invite.player_id);
    if (!isValidEmail(email)) return res.status(400).json({ error: 'A valid email is required' });

    let login = db.prepare('SELECT * FROM player_users WHERE email = ?').get(email);
    if (login && !verifyPassword(password, login.password_hash)) {
      return res.status(409).json({
        error: signingIn ? 'That password doesn’t match this email’s login.' : `This email already has a player login. Enter its password to add ${player.first_name} to it.`,
        code: 'login_exists',
      });
    }
    if (!login) {
      if (signingIn) return res.status(404).json({ error: 'There’s no player login for that email yet. Create one instead.', code: 'no_login' });
      if (password.length < CLAIM_PASSWORD_MIN) return res.status(400).json({ error: `Password must be at least ${CLAIM_PASSWORD_MIN} characters` });
      if (db.prepare('SELECT 1 FROM admins WHERE email = ?').get(email)) return res.status(409).json({ error: 'An account with this email already exists' });
      if (opensStaffLogin(db, email, password)) return res.status(409).json({ error: STAFF_PASSWORD });
    }

    db.transaction(() => {
      if (!login) {
        const id = db.prepare('INSERT INTO player_users (player_id, email, password_hash) VALUES (?, ?, ?)').run(player.id, email, hashPassword(password)).lastInsertRowid;
        login = { id };
      }
      db.prepare('INSERT INTO player_user_players (player_id, player_user_id) VALUES (?, ?)').run(player.id, login.id);
      db.prepare("UPDATE invites SET claimed_at = datetime('now') WHERE token = ?").run(invite.token);
    })();
    res.status(201).json({
      token: createPlayerSession(login.id, player.id),
      admin: { email, name: `${player.first_name} ${player.last_name}`, role: 'player', slug: player.slug },
    });
  });

  // ── Siblings on one login ──────────────────────────────────────────────
  app.post('/api/portal/player', requirePlayer, (req, res) => {
    const player = loginPlayers(db, req.player.player_user_id).find(p => p.id === Number(req.body?.player_id));
    if (!player) return res.status(404).json({ error: 'Player not found' });
    db.prepare('UPDATE player_sessions SET player_id = ? WHERE token = ?').run(player.id, req.sessionToken);
    res.json({ player });
  });
}
