// Claim links for a facility's players: once a player is matched to a profile
// and has released results, our staff email their parent the link that opens
// it. Nothing is sent on its own; a person reads the list and presses send.
// Rules and the email's wording: facilityLogic.js. The link itself and the
// login it makes: playerAccess.js. docs/COMMAND_OPS.md §3.26.
import { CLAIM_STATES, SENDABLE, claimState, claimEmail, teamLabel } from './facilityLogic.js';
import { TEAM_NAME, TEAM_AGE } from './facilityShared.js';
import { activity } from './facilityService.js';
import { INVITE_DAYS, playerLogin, newInvite } from './playerAccess.js';
import { normalizeEmail } from './intakeLogic.js';
import { sendEmail, emailConfigured, publicUrl } from './notifications.js';

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const MAX_PER_SEND = 150;
// The provider allows 10 requests a second for the whole account.
const PAUSE_MS = 120;

// One row per player: somebody on two teams is listed once. Players not yet
// matched to a profile can't be told apart, so those stay one row per team.
export function claimRows(db, facility) {
  const rows = db.prepare(
    `SELECT r.id, r.player_id, r.first_name, r.last_name, r.parent_email, r.team_id, ft.status AS team_status, ${TEAM_NAME} AS name, ${TEAM_AGE} AS age_group
       FROM facility_roster r JOIN facility_teams ft ON ft.facility_id = r.facility_id AND ft.team_id = r.team_id JOIN teams t ON t.id = r.team_id
      WHERE r.facility_id = ? AND r.status = 'active' ORDER BY r.last_name, r.first_name, r.id`
  ).all(facility.id);
  const invites = db.prepare(
    "SELECT i.*, (i.expires_at <= datetime('now')) AS expired, a.name AS sent_by FROM invites i LEFT JOIN admins a ON a.id = i.emailed_by WHERE i.player_id = ?"
  );
  // Published values reach a profile only through a release (or an admin).
  const results = db.prepare(
    'SELECT COUNT(DISTINCT g.id) AS games, MAX(g.game_date) AS last_game FROM games g JOIN stat_entries s ON s.game_id = g.id WHERE g.player_id = ?'
  );
  const byPlayer = new Map();
  for (const r of rows) {
    const key = r.player_id ? `p${r.player_id}` : `r${r.id}`;
    if (!byPlayer.has(key)) byPlayer.set(key, []);
    byPlayer.get(key).push(r);
  }
  return [...byPlayer].map(([key, mine]) => {
    const { player_id, first_name, last_name, id } = mine[0];
    const emails = [...new Set(mine.map(r => r.parent_email).filter(Boolean))];
    const claimed = player_id ? playerLogin(db, player_id) : null;
    const invite = player_id ? invites.get(player_id) : null;
    const found = player_id ? results.get(player_id) : { games: 0, last_game: null };
    const state = claimState({ player_id, claimed, emails, results: found.games, invite });
    const emailed = !!invite && emails.length === 1 && invite.email === emails[0] && !!invite.email_status;
    return {
      key, player_id, roster_id: id, first_name, last_name,
      teams: mine.map(r => ({ id: r.team_id, name: teamLabel(r), archived: r.team_status === 'archived' })),
      email: emails.length === 1 ? emails[0] : '', emails,
      state, state_label: CLAIM_STATES[state], games: found.games, last_game: found.last_game,
      sent: emailed ? { at: invite.emailed_at, by: invite.sent_by || '', error: invite.email_error, expires_at: invite.expires_at } : null,
      claimed: claimed ? { email: claimed.email, at: claimed.created_at } : null,
    };
  });
}

export const claimsReady = (db, facility) => claimRows(db, facility).filter(r => SENDABLE.includes(r.state)).length;

export function claimLinksView(db, facility) {
  return { players: claimRows(db, facility), email_ready: emailConfigured() };
}

// Why this player can't be emailed at the address the sender was looking at.
function refusal(row, email, resend) {
  if (!row) return 'no longer on a roster';
  if (row.state === 'claimed') return 'already claimed';
  if (row.email !== email) return 'the address changed';
  if (row.state === 'sent') return resend ? '' : 'already sent';
  return SENDABLE.includes(row.state) ? '' : CLAIM_STATES[row.state].toLowerCase();
}

let sending = false;

// body.recipients is what the sender had on screen, [{ player_id, email }]. Each
// is checked again just before its email goes, so an address changed
// meanwhile is skipped, not sent to. Parents get one email for all their
// players here.
export async function sendClaimLinks(db, facility, body, actor) {
  const wanted = Array.isArray(body.recipients) ? body.recipients : [];
  if (!wanted.length) fail('Choose at least one player.');
  if (wanted.length > MAX_PER_SEND) fail(`Send up to ${MAX_PER_SEND} at a time.`);
  if (!emailConfigured()) fail('Email isn’t set up on this server, so nothing was sent.', 503);
  if (sending) fail('Claim links are already being sent. Give it a minute.', 409);
  sending = true;
  const out = { sent: 0, emails: 0, failed: [], skipped: [] };
  try {
    const families = new Map();
    for (const w of wanted) {
      const email = normalizeEmail(w?.email);
      if (!families.has(email)) families.set(email, new Set());
      families.get(email).add(Number(w?.player_id));
    }
    for (const [email, ids] of families) {
      const now = new Map(claimRows(db, facility).map(r => [r.player_id, r]));
      const players = [];
      for (const id of ids) {
        const row = now.get(id);
        const why = refusal(row, email, body.resend === true);
        if (why) out.skipped.push({ player_id: id, name: row ? `${row.first_name} ${row.last_name}` : `Player #${id}`, reason: why });
        else players.push({ ...row, token: linkFor(db, id, email) });
      }
      if (!players.length) continue;
      if (out.emails || out.failed.length) await new Promise(done => setTimeout(done, PAUSE_MS));
      const mail = claimEmail({ facility: facility.name, players: players.map(p => ({ first_name: p.first_name, url: publicUrl(`/claim/${p.token}`) })) });
      const r = await sendEmail({ to: email, replyTo: process.env.DM_CONTACT_TO || 'info@diamondmetrics.ai', ...mail });
      for (const p of players) {
        db.prepare("UPDATE invites SET email_status = ?, email_error = ?, emailed_at = datetime('now'), emailed_by = ? WHERE token = ?")
          .run(r.ok ? 'sent' : 'failed', r.ok ? '' : String(r.error || `HTTP ${r.status}`).slice(0, 300), actor.id, p.token);
      }
      if (r.ok) { out.emails++; out.sent += players.length; } else out.failed.push(...players.map(p => `${p.first_name} ${p.last_name}`));
    }
  } finally {
    sending = false;
    if (out.sent) activity(db, facility, actor, 'claim_links_sent', `Claim links emailed for ${out.sent} player${out.sent === 1 ? '' : 's'}`);
  }
  return out;
}

// A link that still works and went to this address (or was made to copy by
// hand) is kept and extended, so an earlier email doesn't go dead. Anything
// else is replaced.
function linkFor(db, playerId, email) {
  const cur = db.prepare("SELECT token FROM invites WHERE player_id = ? AND email IN ('', ?) AND claimed_at IS NULL AND expires_at > datetime('now')").get(playerId, email);
  if (!cur) return newInvite(db, playerId, { email });
  db.prepare(`UPDATE invites SET email = ?, expires_at = datetime('now', '+${INVITE_DAYS} days') WHERE token = ?`).run(email, cur.token);
  return cur.token;
}
