// Facility upload workspaces — pure rules (no database access here).
// Brief: "Facility Upload Workspace" (GMB pilot, December 2026); decisions in
// docs/COMMAND_TDR.md, operating notes in docs/COMMAND_OPS.md §3.26.
//
// A facility groups distinct team profiles, each with its own roster. Every
// game record takes a snapshot of who played for each side, the batting order,
// positions and pitchers, so later roster edits never rewrite an earlier game.
import { isoDate, normalizeName, normalizeEmail, isValidEmail } from './intakeLogic.js';

export const FACILITY_ROLES = { admin: 'Facility admin', member: 'Member' };
export const FACILITY_STATUSES = ['active', 'paused', 'archived'];
export const BILLING = { agreement: 'Billed through the facility agreement', per_game: 'Paid per game' };
export const SIDES = ['home', 'away'];
export const SIDE_LABEL = { home: 'Home', away: 'Away' };
export const POSITIONS = ['P', 'C', '1B', '2B', '3B', 'SS', 'LF', 'CF', 'RF', 'DH', 'EH', 'UT'];
// A roster may also say just "OF" or "IF"; a game lineup names the spot.
const ROSTER_POSITIONS = [...POSITIONS, 'OF', 'IF'];
const rosterPosition = t => (t === 'INF' ? 'IF' : t);
export const HANDS = ['R', 'L', 'S'];

const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const intOrNull = (v, min, max) => {
  if (v === '' || v == null) return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

// ── The portal address ───────────────────────────────────────────────────
const RESERVED = new Set(['new', 'admin', 'api', 'login', 'staff', 'command']);
export function slugFrom(value) {
  return String(value || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}
export function checkSlug(slug) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(slug)) fail('The portal address may use lowercase letters, numbers and dashes (up to 40).');
  if (RESERVED.has(slug)) fail('That portal address is reserved — choose another.');
  return slug;
}

export function readFacilityUser(body = {}) {
  const email = normalizeEmail(body.email);
  if (!isValidEmail(email)) fail('Enter a valid email address.');
  const role = FACILITY_ROLES[body.role] ? body.role : 'member';
  return { email, role };
}

// ── Teams ────────────────────────────────────────────────────────────────
export const TEAM_STATUSES = ['active', 'archived'];
// A team's name and age division ("12u" and "12 U" are the same division).
// Fields left out keep what `cur` has.
export function readTeam(raw = {}, cur = {}) {
  const name = str(raw.name ?? cur.name, 100).replace(/\s+/g, ' ');
  if (!name) fail('Name the team.');
  const age = str(raw.age_group ?? cur.age_group, 30).replace(/\s+/g, ' ');
  return { name, age_group: /^\d{1,2} ?u$/i.test(age) ? age.replace(' ', '').toUpperCase() : age };
}

// "Huskers · 12U", or just "GMB 12U" when the name already says it.
export const teamLabel = t => (t.age_group && !t.name.toLowerCase().includes(t.age_group.toLowerCase()) ? `${t.name} · ${t.age_group}` : t.name);

// ── Rosters ──────────────────────────────────────────────────────────────
export function readRosterPlayer(raw = {}) {
  const first = str(raw.first_name, 60);
  const last = str(raw.last_name, 60);
  if (!first || !last) fail('Each player needs a first and last name.');
  const thisYear = new Date().getUTCFullYear();
  const positions = String(raw.positions ?? '').toUpperCase().split(/[\s,/]+/).map(rosterPosition).filter(p => ROSTER_POSITIONS.includes(p));
  const email = normalizeEmail(raw.parent_email);
  if (email && (!isValidEmail(email) || email.length > 200)) fail(`Check the parent email for ${first} ${last}.`);
  return {
    first_name: first,
    last_name: last,
    jersey: str(raw.jersey, 4).replace(/^#/, ''),
    positions: [...new Set(positions)].join(', '),
    bats: HANDS.includes(String(raw.bats || '').toUpperCase()) ? String(raw.bats).toUpperCase() : '',
    throws: ['R', 'L'].includes(String(raw.throws || '').toUpperCase()) ? String(raw.throws).toUpperCase() : '',
    grad_year: intOrNull(raw.grad_year, thisYear - 6, thisYear + 14),
    parent_email: email,
  };
}

// A pasted list, one player a line: "12 Sam Smith SS", "Sam Smith, 12",
// "#4 Lee, Jordan", any of them with a parent's email. Lines it cannot read
// come back so the page can show them, as do players whose line had a second
// address (a player has one).
export function parseRosterPaste(text) {
  const players = [];
  const skipped = [];
  const extra_emails = [];
  for (const line of String(text || '').split(/\r?\n/).slice(0, 80)) {
    const raw = line.trim();
    if (!raw) continue;
    const positions = [];
    const emails = [];
    let named = raw.replace(/[^\s,;:<>()[\]"']+@[^\s,;:<>()[\]"']+/g, e => { emails.push(normalizeEmail(e)); return ' '; });
    if (emails.length) named = named.replace(/mailto:|[;<>()[\]"]/gi, ' ');   // what wrapped the address
    let rest = named.replace(/\t+/g, ' ').split(/\s+/).filter(tok => {
      const parts = tok.replace(/[,()]/g, '').toUpperCase().split('/').filter(Boolean);
      if (!parts.length || !parts.every(t => ROSTER_POSITIONS.includes(rosterPosition(t)))) return true;
      positions.push(...parts.map(rosterPosition));
      return false;
    }).join(' ').replace(/[,\s]+$/, '');
    let jersey = '';
    const lead = rest.match(/^#?(\d{1,3})[\s.,:-]+(.*)$/);
    const tail = rest.match(/^(.*?)[\s,]+#?(\d{1,3})$/);
    if (lead) { jersey = lead[1]; rest = lead[2]; } else if (tail) { jersey = tail[2]; rest = tail[1]; }
    rest = rest.replace(/[,\s]+$/, '');
    let first = '';
    let last = '';
    if (rest.includes(',')) { [last, first] = rest.split(',').map(s => s.trim()); }
    else { const parts = rest.split(/\s+/); first = parts[0] || ''; last = parts.slice(1).join(' '); }
    if (!first || !last || /\d/.test(first + last)) { skipped.push(raw); continue; }
    players.push({ first_name: first, last_name: last, jersey, positions: positions.join(', '), parent_email: emails[0] || '' });
    if (new Set(emails).size > 1) extra_emails.push(`${first} ${last}`);
  }
  return { players, skipped, extra_emails };
}

// ── Claim links ──────────────────────────────────────────────────────────
// Where one player stands on getting their profile to a parent. `emails` are
// the different addresses their roster rows carry; `invite` is their current
// link. Only SENDABLE states are emailed, "sent" again only when asked to.
export const CLAIM_STATES = {
  ready: 'Ready', failed: 'Didn’t send', expired: 'Link expired', sent: 'Sent', claimed: 'Claimed',
  waiting: 'No results yet', no_email: 'No email', conflict: 'Two emails', unmatched: 'Not matched',
};
export const SENDABLE = ['ready', 'failed', 'expired'];

export function claimState({ player_id, claimed, emails, results, invite }) {
  if (claimed) return 'claimed';
  if (!player_id) return 'unmatched';
  if (emails.length > 1) return 'conflict';
  if (!emails.length) return 'no_email';
  if (!results) return 'waiting';
  if (invite?.email !== emails[0] || !invite.email_status) return 'ready';
  if (invite.email_status === 'failed') return 'failed';
  return invite.expired ? 'expired' : 'sent';
}

// One email per parent, whatever the number of their players. First names
// only: a mistyped address should give away as little as possible.
export function claimEmail({ facility, players }) {
  const clean = v => String(v || '').replace(/\s+/g, ' ').trim();
  const club = clean(facility);
  const names = players.map(p => clean(p.first_name));
  const list = names.length < 2 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  const one = players.length === 1;
  return {
    subject: one ? `${list}’s Diamond Metrics profile is ready` : `Diamond Metrics profiles for ${list} are ready`,
    text: [
      'Hi,',
      `Diamond Metrics has finished analyzing ${list}’s game video, and the results are ready to see.`,
      one ? `Claim ${list}’s profile and choose a password:\n${players[0].url}`
        : `Claim each profile. Use the same email and password for all of them and they’ll share one login:\n\n${players.map((p, i) => `${names[i]}: ${p.url}`).join('\n')}`,
      `${one ? 'This link is' : 'These links are'} only for a parent or guardian, and work${one ? 's' : ''} for 30 days. Please don’t forward ${one ? 'it' : 'them'}.`,
      `${club} gave us this address so we could send this. If you’re not ${one ? `${list}’s` : 'their'} parent or guardian, please ignore this email, or reply and we’ll remove your address.`,
      'Diamond Metrics',
    ].join('\n\n'),
  };
}

// ── Events ───────────────────────────────────────────────────────────────
export function readEvent(body = {}, { teamIds }) {
  const name = str(body.name, 120);
  if (!name) fail('Name the event or tournament.');
  const start = body.start_date ? isoDate(body.start_date) : null;
  const end = body.end_date ? isoDate(body.end_date) : null;
  if (body.start_date && !start) fail('The start date is not a valid date.');
  if (body.end_date && !end) fail('The end date is not a valid date.');
  if (start && end && end < start) fail('The event ends before it starts.');
  const teams = [];
  for (const t of Array.isArray(body.teams) ? body.teams : []) {
    const id = Number(t?.team_id);
    if (!teamIds.has(id)) fail('Pick teams from this facility.');
    if (!teams.some(x => x.team_id === id)) teams.push({ team_id: id, division: str(t.division, 30) });
  }
  return { name, start_date: start, end_date: end || start, location: str(body.location, 120), teams };
}

// ── Games ────────────────────────────────────────────────────────────────
export function normalizeUrl(value) {
  const s = str(value, 600);
  if (!s) return '';
  let url;
  try { url = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`); } catch { fail('The GameChanger link is not a web address.'); }
  if (!['http:', 'https:'].includes(url.protocol)) fail('The GameChanger link must start with https://');
  return url.toString();
}

// The game's own details. A side is a facility team (team_id) or, for an
// opponent outside the facility, a name (label).
export function readGameDetails(raw = {}, { teamIds, eventIds }) {
  const side = key => {
    const id = Number(raw[`${key}_team_id`]);
    if (raw[`${key}_team_id`] && !teamIds.has(id)) fail('Pick teams from this facility, or type the other team’s name.');
    return { team_id: teamIds.has(id) ? id : null, label: teamIds.has(id) ? '' : str(raw[`${key}_label`], 100) };
  };
  const home = side('home');
  const away = side('away');
  if (home.team_id && home.team_id === away.team_id) fail('A team cannot play itself — pick two different teams.');
  const eventId = raw.event_id ? Number(raw.event_id) : null;
  if (eventId && !eventIds.has(eventId)) fail('Pick an event from this facility.');
  const date = raw.game_date ? isoDate(raw.game_date) : null;
  if (raw.game_date && !date) fail('The game date is not a valid date.');
  const time = str(raw.start_time, 5);
  return {
    event_id: eventId,
    game_date: date,
    start_time: /^\d{2}:\d{2}$/.test(time) ? time : '',
    division: str(raw.division, 30),
    field: str(raw.field, 40),
    game_number: str(raw.game_number, 20),
    location: str(raw.location, 120),
    home_team_id: home.team_id, home_label: home.label,
    away_team_id: away.team_id, away_label: away.label,
    home_score: intOrNull(raw.home_score, 0, 99),
    away_score: intOrNull(raw.away_score, 0, 99),
    coverage: raw.coverage === 'clips' ? 'clips' : 'full',
    gamechanger_url: normalizeUrl(raw.gamechanger_url),
    gamechanger_note: str(raw.gamechanger_note, 500),
    notes: str(raw.notes, 2000),
  };
}

// One side's lineup as the page sends it: players in batting order (those with
// batting:false played but did not bat) and pitchers in the order they threw.
// Roster players are referenced by id and copied from the roster row; guests
// carry their own name. Returns rows ready for facility_game_players.
export function readLineup(raw = {}, { side, teamId, roster }) {
  const players = Array.isArray(raw.players) ? raw.players.slice(0, 60) : [];
  const rows = [];
  const byIndex = new Map();   // position in raw.players → row, for pitchers named by index
  const seen = new Set();
  let order = 0;
  for (const [index, p] of players.entries()) {
    const rid = Number(p?.roster_id);
    let row;
    if (rid) {
      const r = roster.get(rid);
      // A side whose team just changed: the old team's players drop off.
      if (!r || r.team_id !== teamId) continue;
      if (seen.has(`r${rid}`)) continue;
      seen.add(`r${rid}`);
      row = { roster_id: rid, player_id: r.player_id || null, first_name: r.first_name, last_name: r.last_name, jersey: str(p.jersey ?? r.jersey, 4).replace(/^#/, '') || r.jersey, is_guest: 0 };
    } else {
      const first = str(p?.first_name, 60);
      const last = str(p?.last_name, 60);
      if (!first && !last) continue;
      const key = playerKey({ first_name: first, last_name: last });
      if (seen.has(key)) continue;
      seen.add(key);
      row = { roster_id: null, player_id: null, first_name: first, last_name: last, jersey: str(p.jersey, 4).replace(/^#/, ''), is_guest: 1 };
    }
    const position = POSITIONS.includes(String(p.position || '').toUpperCase()) ? String(p.position).toUpperCase() : '';
    rows.push({ ...row, side, team_id: teamId || null, position, batting_order: p.batting === false ? null : ++order, pitch_order: null, entered_inning: null, sort: rows.length, key: playerKey(row) });
    byIndex.set(index, rows.at(-1));
  }
  const pitchers = Array.isArray(raw.pitchers) ? raw.pitchers.slice(0, 15) : [];
  let pitchOrder = 0;
  // A pitcher is named by `player` (index into raw.players) or by `key`.
  for (const pt of pitchers) {
    const key = String(pt?.key || '');
    const row = Number.isInteger(pt?.player) ? byIndex.get(pt.player) : rows.find(r => r.key === key);
    if (!row || row.pitch_order) continue;
    row.pitch_order = ++pitchOrder;
    row.entered_inning = pitchOrder === 1 ? 1 : intOrNull(pt.entered_inning, 1, 20);
  }
  return rows;
}

// What must be in place before a game is submitted. Unknown pitching or a
// missing batting order never blocks the video; they are warnings.
export function gameReadiness({ game, players = [], files = [], rights = null, sides = {} }) {
  const missing = [];
  const need = (code, text) => missing.push({ code, text });
  if (!game.event_id) need('event', 'Choose the event or tournament.');
  if (!game.game_date) need('game_date', 'Add the game date.');
  for (const s of SIDES) {
    if (!game[`${s}_team_id`] && !game[`${s}_label`]) need(`${s}_team`, `Choose the ${SIDE_LABEL[s].toLowerCase()} team.`);
  }
  for (const s of SIDES) {
    if (game[`${s}_team_id`] && !players.some(p => p.side === s)) need(`${s}_players`, `Add who played for ${sides[s] || `the ${SIDE_LABEL[s].toLowerCase()} team`}.`);
  }
  if (!rights || rights.action !== 'grant') need('rights', 'Accept the footage terms.');
  const live = files.filter(f => !['deleted', 'archived'].includes(f.status));
  const videos = live.filter(f => f.kind === 'video');
  if (videos.length === 0) need('video', 'Upload at least one game video.');
  if (live.some(f => ['uploading', 'paused'].includes(f.status))) need('uploads', 'Wait for every upload to finish (or remove the unfinished one).');
  if (live.some(f => f.status === 'needs_customer_action')) need('file_action', 'Replace or remove the video we could not read.');
  return missing;
}

export function gameWarnings({ game, players = [], sides = {} }) {
  const out = [];
  for (const s of SIDES) {
    const mine = players.filter(p => p.side === s);
    if (!mine.length) continue;
    const name = sides[s] || SIDE_LABEL[s];
    if (!mine.some(p => p.batting_order)) out.push({ code: `${s}_no_order`, text: `No batting order for ${name}.` });
    if (!mine.some(p => p.pitch_order === 1)) out.push({ code: `${s}_no_pitcher`, text: `No starting pitcher for ${name}.` });
  }
  if (!game.gamechanger_url) out.push({ code: 'no_gamechanger', text: 'No GameChanger link.' });
  return out;
}

// How a lineup row is referred to (pitchers point at it): the roster row, or a
// guest's normalized name.
export const playerKey = p => (p.roster_id ? `r${p.roster_id}` : `g${normalizeName(`${p.first_name} ${p.last_name}`)}`);

// A side's team as the game shows it: what a submitted game was sent with, or
// the team as it is now while the game is a draft. `teams`: id → { name, age_group }.
export function sideTeam(game, side, teams) {
  const id = game[`${side}_team_id`];
  if (!id) return { name: game[`${side}_label`] || '', age_group: '' };
  if (game[`${side}_team_name`]) return { name: game[`${side}_team_name`], age_group: game[`${side}_team_age`] || '' };
  return { name: teams.get(id)?.name || 'Team', age_group: teams.get(id)?.age_group || '' };
}
