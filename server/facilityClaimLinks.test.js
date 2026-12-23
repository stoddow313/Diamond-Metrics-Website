// Parents' emails on facility rosters, the claim links our staff send to them,
// and the logins those links make: siblings on one login, password reset, and
// who may see or change an address.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const TEST_DB = `/tmp/dm-claim-links-${process.pid}.db`;
process.env.DM_DB_PATH = TEST_DB;
process.env.DM_STORAGE = 'local';
process.env.DM_MEDIA_DIR = `/tmp/dm-claim-links-${process.pid}-store`;
process.env.DM_LOG_SILENT = '1';
process.env.DM_RATE_LIMITS = '0';
process.env.DM_PUBLIC_BASE_URL = 'https://site.test';
process.env.RESEND_API_KEY = 're_test_claims';
process.env.DM_EMAIL_FROM = 'Diamond Metrics <noreply@test>';
delete process.env.DM_CONTACT_TO;

const { startIntakeApp } = await import('./intakeTestHarness.js');
const { parseRosterPaste, claimState } = await import('./facilityLogic.js');
const { deletePlayers } = await import('./playerDelete.js');

let h, db, call, staff, analyst, facility, twelve, ten, gail, coach;
const mail = [];            // what reached the provider
let provider = () => ({ status: 200, body: { id: 'x' } });
let duringSend = null;      // runs while one email is on its way
const realFetch = globalThis.fetch;

const roster = async (team, as) => (await call('GET', `/api/facility/gmb/teams/${team}`, { token: as.token })).body.roster;
const find = (rows, first) => rows.find(p => p.first_name === first);
const links = async () => (await call('GET', `/api/command/facilities/${facility.id}/claim-links`, { token: staff.token })).body.players;
const send = (recipients, extra = {}) => call('POST', `/api/command/facilities/${facility.id}/claim-links`, { token: staff.token, body: { recipients, ...extra } });
const linkIn = (m, n = 0) => [...m.text.matchAll(/\/claim\/([0-9a-f]+)/g)][n]?.[1];
const claim = (token, body) => call('POST', `/api/invites/${token}/claim`, { body });
const profileName = async token => { const r = await call('GET', '/api/auth/me', { token }); return r.body.admin?.name; };

async function login(email, role) {
  const r = await call('POST', `/api/command/facilities/${facility.id}/users`, { token: staff.token, body: { email, role } });
  const c = await call('POST', `/api/staff-invites/${r.body.token}/claim`, { body: { name: email.split('@')[0], password: 'facility-pass-1' } });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  return { token: c.body.token, email };
}
async function match(first, team = twelve) {
  const row = db.prepare("SELECT * FROM facility_roster WHERE first_name = ? AND team_id = ? AND status = 'active'").get(first, team);
  const r = await call('POST', `/api/command/facility-roster/${row.id}/identity`, { token: staff.token, body: { action: 'new_player', note: 'different player' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return db.prepare('SELECT player_id FROM facility_roster WHERE id = ?').get(row.id).player_id;
}
function release(playerId) {
  const g = db.prepare("INSERT INTO games (player_id, game_date, game_type) VALUES (?, '2026-12-19', 'game')").run(playerId).lastInsertRowid;
  db.prepare("INSERT INTO stat_entries (game_id, metric_key, value) VALUES (?, 'bs_h', 2)").run(g);
}

before(async () => {
  h = await startIntakeApp();
  ({ db, call } = h);
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://api.resend.com')) return realFetch(url, init);
    const m = JSON.parse(init.body);
    await duringSend?.(m);
    const r = provider(m);
    if (r.status === 200) mail.push(m);
    return new Response(JSON.stringify(r.body), { status: r.status });
  };
  staff = h.internal('fulfillment', 'Will Fulfillment');
  analyst = h.internal('analyst');
  const f = await call('POST', '/api/command/facilities', { token: staff.token, body: { name: 'GMB Baseball', slug: 'gmb' } });
  facility = f.body.facility;
  const team = async (name, age_group) => (await call('POST', `/api/command/facilities/${facility.id}/teams`, { token: staff.token, body: { new_team: { name, age_group } } })).body.team_id;
  twelve = await team('GMB 12U', '12U');
  ten = await team('GMB 10U', '10U');
  gail = await login('gail@gmb.test', 'admin');
  coach = await login('coach@gmb.test', 'member');
});

after(async () => {
  globalThis.fetch = realFetch;
  await h.close();
  db.close();
  fs.rmSync(process.env.DM_MEDIA_DIR, { recursive: true, force: true });
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) fs.rmSync(f, { force: true });
});

// ── Pure rules ───────────────────────────────────────────────────────────
test('a pasted roster reads the parent’s email wherever it sits and keeps the name clean', () => {
  const r = parseRosterPaste([
    '12 Sam Smith SS sam.mom@example.com', '4, Jordan Lee, C, Dad@Example.com', '7\tAlex Kim\tP\tkim@example.com',
    'Smith, Pat <pat+ball@example.co.uk> #9', 'Shay O\'Neil #3 OF "a@b.com"; c@d.com', 'Ty Walker 5', 'only@email.com',
  ].join('\n'));
  assert.deepEqual(r.players.map(p => [p.jersey, p.first_name, p.last_name, p.positions, p.parent_email]), [
    ['12', 'Sam', 'Smith', 'SS', 'sam.mom@example.com'], ['4', 'Jordan', 'Lee', 'C', 'dad@example.com'], ['7', 'Alex', 'Kim', 'P', 'kim@example.com'],
    ['9', 'Pat', 'Smith', '', 'pat+ball@example.co.uk'], ['3', 'Shay', "O'Neil", 'OF', 'a@b.com'], ['5', 'Ty', 'Walker', '', ''],
  ]);
  assert.deepEqual(r.skipped, ['only@email.com']);
  assert.deepEqual(r.extra_emails, ["Shay O'Neil"]);
});

test('a player is ready only with a profile, one address and released results', () => {
  const base = { player_id: 1, claimed: null, emails: ['a@b.co'], results: 1, invite: null };
  const st = over => claimState({ ...base, ...over });
  assert.equal(st({}), 'ready');
  assert.equal(st({ player_id: null }), 'unmatched');
  assert.equal(st({ emails: [] }), 'no_email');
  assert.equal(st({ emails: ['a@b.co', 'c@d.co'] }), 'conflict');
  assert.equal(st({ results: 0 }), 'waiting');
  assert.equal(st({ invite: { email: 'a@b.co', email_status: 'sent', expired: 0 } }), 'sent');
  assert.equal(st({ invite: { email: 'a@b.co', email_status: 'sent', expired: 1 } }), 'expired');
  assert.equal(st({ invite: { email: 'a@b.co', email_status: 'failed', expired: 0 } }), 'failed');
  assert.equal(st({ invite: { email: 'old@b.co', email_status: 'sent', expired: 0 } }), 'ready', 'sent to another address');
  assert.equal(st({ invite: { email: '', email_status: '', expired: 0 } }), 'ready', 'a link copied by hand');
  assert.equal(st({ claimed: { id: 1 }, emails: [] }), 'claimed');
});

// ── Entering emails ──────────────────────────────────────────────────────
test('a facility admin adds players with a parent email; members never see or change one', async () => {
  const add = await call('POST', `/api/facility/gmb/teams/${twelve}/roster`, { token: gail.token, body: { players: [
    { first_name: 'Sam', last_name: 'Smith', jersey: '12', parent_email: ' Pat@Family.com ' },
    { first_name: 'Alex', last_name: 'Smith', jersey: '7', parent_email: 'pat@family.com' },
    { first_name: 'Jordan', last_name: 'Lee', jersey: '4' },
    { first_name: 'Kai', last_name: 'Ortiz', jersey: '9', parent_email: 'ortiz@family.com' },
  ] } });
  assert.equal(add.status, 201, JSON.stringify(add.body));
  assert.equal(add.body.added, 4);
  assert.equal(find(await roster(twelve, gail), 'Sam').parent_email, 'pat@family.com', 'trimmed and lower-cased');

  const seen = await call('GET', `/api/facility/gmb/teams/${twelve}`, { token: coach.token });
  assert.ok(!JSON.stringify(seen.body).includes('family.com'), 'a member gets no address');
  assert.equal(find(seen.body.roster, 'Sam').has_parent_email, true);
  assert.equal(find(seen.body.roster, 'Jordan').has_parent_email, false);

  const jordan = find(seen.body.roster, 'Jordan').id;
  assert.equal((await call('PUT', `/api/facility/gmb/roster/${jordan}`, { token: coach.token, body: { parent_email: 'x@y.com' } })).status, 403);
  assert.equal((await call('PUT', `/api/facility/gmb/roster/${jordan}`, { token: coach.token, body: { positions: 'C' } })).status, 200, 'members still edit the rest');
  const paste = await call('POST', `/api/facility/gmb/teams/${twelve}/roster`, { token: coach.token, body: { players: [{ first_name: 'Bo', last_name: 'Day', parent_email: 'bo@family.com' }, { first_name: 'Jordan', last_name: 'Lee', parent_email: 'lee@family.com' }] } });
  assert.deepEqual([paste.body.added, paste.body.emails_ignored], [1, 2]);
  assert.ok(!JSON.stringify(paste.body).includes('family.com'));
  assert.equal(find(await roster(twelve, gail), 'Bo').parent_email, '');

  const bad = await call('PUT', `/api/facility/gmb/roster/${jordan}`, { token: gail.token, body: { parent_email: 'lee@family' } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /Jordan Lee/);
});

test('pasting the list again fills in missing emails and never overwrites one', async () => {
  const r = await call('POST', `/api/facility/gmb/teams/${twelve}/roster`, { token: gail.token, body: { players: [
    { first_name: 'Jordan', last_name: 'Lee', parent_email: 'lee@family.com' }, { first_name: 'Sam', last_name: 'Smith', parent_email: 'other@family.com' },
  ] } });
  assert.deepEqual([r.body.added, r.body.emails_added, r.body.emails_kept], [0, 1, ['Sam Smith']]);
  const now = await roster(twelve, gail);
  assert.equal(now.length, 5, 'nobody added twice');
  assert.equal(find(now, 'Jordan').parent_email, 'lee@family.com');
  assert.equal(find(now, 'Sam').parent_email, 'pat@family.com');
});

test('addresses stay out of the activity feed, game rosters and Command’s roster read', async () => {
  const home = await call('GET', '/api/facility/gmb', { token: gail.token });
  assert.ok(!JSON.stringify(home.body).includes('family.com'));
  assert.ok(home.body.activity.some(a => a.message === '1 parent email added to GMB 12U'));
  const made = await call('POST', '/api/facility/gmb/games', { token: gail.token, body: {} });
  const g = await call('PUT', `/api/facility/gmb/games/${made.body.game.id}`, { token: gail.token, body: { details: { home_team_id: twelve } } });
  assert.equal(g.body.sides.find(x => x.side === 'home').roster.length, 5, JSON.stringify(g.body));
  assert.ok(!JSON.stringify(g.body).includes('family.com'));
  const team = await call('GET', `/api/command/facilities/${facility.id}/teams/${twelve}/roster`, { token: analyst.token });
  assert.ok(!JSON.stringify(team.body).includes('family.com'));
  assert.equal((await call('GET', `/api/command/facilities/${facility.id}/claim-links`, { token: analyst.token })).status, 403);
});

// ── Sending ──────────────────────────────────────────────────────────────
const ids = {};
test('staff see who is ready; siblings share one email and nobody else’s address', async () => {
  for (const n of ['Sam', 'Alex', 'Jordan', 'Kai']) ids[n] = await match(n);
  assert.deepEqual(Object.fromEntries((await links()).map(p => [p.first_name, p.state])), { Sam: 'waiting', Alex: 'waiting', Jordan: 'waiting', Kai: 'waiting', Bo: 'unmatched' });
  for (const n of ['Sam', 'Alex', 'Jordan']) release(ids[n]);
  const rows = await links();
  assert.deepEqual(rows.filter(p => p.state === 'ready').map(p => p.first_name).sort(), ['Alex', 'Jordan', 'Sam']);
  assert.equal((await call('GET', `/api/command/facilities/${facility.id}`, { token: staff.token })).body.claims_ready, 3);

  const r = await send(rows.map(p => ({ player_id: p.player_id, email: p.email })));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.sent, r.body.emails, r.body.failed], [3, 2, []]);
  assert.deepEqual(r.body.skipped.map(s => s.reason).sort(), ['no longer on a roster', 'no results yet'], 'Bo has no profile, Kai no results');
  assert.equal(mail.length, 2);
  const family = mail.find(m => m.to[0] === 'pat@family.com');
  assert.match(family.subject, /^Diamond Metrics profiles for (Sam and Alex|Alex and Sam) are ready$/);
  assert.ok(linkIn(family, 0) && linkIn(family, 1) && linkIn(family, 0) !== linkIn(family, 1));
  assert.match(family.text, /https:\/\/site\.test\/claim\//);
  assert.equal(family.reply_to, 'info@diamondmetrics.ai');
  assert.ok(!family.text.includes('Smith') && !family.text.includes('Jordan'), 'first names, and only their own players');
  const sam = r.body.players.find(p => p.first_name === 'Sam');
  assert.equal(sam.state, 'sent');
  assert.equal(sam.sent.by, 'Will Fulfillment');
  assert.ok((await call('GET', '/api/facility/gmb', { token: coach.token })).body.activity.some(a => a.message === 'Claim links emailed for 3 players'));
});

test('pressing send twice emails nobody twice; a resend keeps the first link working', async () => {
  const before = mail.length;
  const again = await send([{ player_id: ids.Jordan, email: 'lee@family.com' }]);
  assert.deepEqual([again.body.sent, again.body.skipped[0].reason], [0, 'already sent']);
  assert.equal(mail.length, before);
  const first = linkIn(mail.find(m => m.to[0] === 'lee@family.com'));
  const resend = await send([{ player_id: ids.Jordan, email: 'lee@family.com' }], { resend: true });
  assert.equal(resend.body.sent, 1);
  assert.equal(linkIn(mail.at(-1)), first);

  // Two requests at once: the second waits its turn instead of doubling up.
  let release_; const held = new Promise(ok => { release_ = ok; });
  duringSend = () => held;
  const one = send([{ player_id: ids.Jordan, email: 'lee@family.com' }], { resend: true });
  while (!(await send([{ player_id: ids.Jordan, email: 'lee@family.com' }], { resend: true })).body.error) { /* until the first is on its way */ }
  duringSend = null; release_();
  assert.equal((await one).body.sent, 1);
});

test('correcting an address kills the link sent to the old one', async () => {
  const old = linkIn(mail.find(m => m.to[0] === 'lee@family.com'));
  assert.equal((await call('GET', `/api/invites/${old}`)).status, 200);
  const jordan = find(await roster(twelve, gail), 'Jordan').id;
  assert.equal((await call('PUT', `/api/facility/gmb/roster/${jordan}`, { token: gail.token, body: { parent_email: 'j.lee@family.com' } })).status, 200);
  assert.equal((await call('GET', `/api/invites/${old}`)).status, 404);
  assert.equal((await claim(old, { email: 'lee@family.com', password: 'stranger-pass' })).status, 404);
  const row = (await links()).find(p => p.first_name === 'Jordan');
  assert.deepEqual([row.state, row.email, row.sent], ['ready', 'j.lee@family.com', null]);
  // A sender still looking at the old address sends nothing.
  const stale = await send([{ player_id: ids.Jordan, email: 'lee@family.com' }]);
  assert.deepEqual([stale.body.sent, stale.body.skipped[0].reason], [0, 'the address changed']);
});

test('an address changed while links are going out is not emailed', async () => {
  release(ids.Kai);
  const kai = find(await roster(twelve, gail), 'Kai').id;
  let once = true;
  duringSend = async () => {
    if (!once) return;
    once = false;
    await call('PUT', `/api/facility/gmb/roster/${kai}`, { token: gail.token, body: { parent_email: 'new.ortiz@family.com' } });
  };
  const r = await send([{ player_id: ids.Jordan, email: 'j.lee@family.com' }, { player_id: ids.Kai, email: 'ortiz@family.com' }]);
  duringSend = null;
  assert.deepEqual([r.body.sent, r.body.skipped.map(s => s.reason)], [1, ['the address changed']]);
  assert.ok(!mail.some(m => m.to[0] === 'ortiz@family.com'));
});

test('a failed email says so, stays sendable, and no email set up sends nothing', async () => {
  provider = () => ({ status: 429, body: { name: 'daily_quota_exceeded' } });
  const kai = [{ player_id: ids.Kai, email: 'new.ortiz@family.com' }];
  const r = await send(kai);
  provider = () => ({ status: 200, body: {} });
  assert.deepEqual([r.body.sent, r.body.failed], [0, ['Kai Ortiz']]);
  const row = r.body.players.find(p => p.first_name === 'Kai');
  assert.equal(row.state, 'failed');
  assert.match(row.sent.error, /daily_quota_exceeded/);
  const key = process.env.RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  assert.equal((await send(kai)).status, 503);
  assert.equal((await links()).find(p => p.first_name === 'Kai').state, 'failed', 'nothing changed');
  process.env.RESEND_API_KEY = key;
  assert.equal((await send(kai)).body.sent, 1);
});

test('unlinking or re-matching a wrongly matched player ends the link that was sent', async () => {
  const token = linkIn(mail.find(m => m.to[0] === 'new.ortiz@family.com'));
  const row = db.prepare("SELECT id FROM facility_roster WHERE first_name = 'Kai'").get().id;
  await call('POST', `/api/command/facility-roster/${row}/identity`, { token: staff.token, body: { action: 'unlink' } });
  assert.equal((await call('GET', `/api/invites/${token}`)).status, 404);
  await call('POST', `/api/command/facility-roster/${row}/identity`, { token: staff.token, body: { action: 'link', player_id: ids.Kai } });
  // Straight to another profile, without unlinking first.
  assert.equal((await send([{ player_id: ids.Kai, email: 'new.ortiz@family.com' }])).body.sent, 1);
  const again = linkIn(mail.at(-1));
  assert.equal((await call('GET', `/api/invites/${again}`)).status, 200);
  const other = db.prepare("INSERT INTO players (slug, first_name, last_name, is_public) VALUES ('kai-other', 'Kai', 'Other', 0)").run().lastInsertRowid;
  await call('POST', `/api/command/facility-roster/${row}/identity`, { token: staff.token, body: { action: 'link', player_id: other } });
  assert.equal((await call('GET', `/api/invites/${again}`)).status, 404);
  await call('POST', `/api/command/facility-roster/${row}/identity`, { token: staff.token, body: { action: 'link', player_id: ids.Kai } });
});

test('one player on two teams is one row; two different addresses wait for a person', async () => {
  await call('POST', `/api/facility/gmb/teams/${ten}/roster`, { token: gail.token, body: { first_name: 'Kai', last_name: 'Ortiz', parent_email: 'dad@family.com' } });
  const second = db.prepare("SELECT id FROM facility_roster WHERE first_name = 'Kai' AND team_id = ?").get(ten).id;
  await call('POST', `/api/command/facility-roster/${second}/identity`, { token: staff.token, body: { action: 'link', player_id: ids.Kai } });
  const kais = (await links()).filter(p => p.first_name === 'Kai');
  assert.equal(kais.length, 1);
  assert.deepEqual([kais[0].state, kais[0].emails.length, kais[0].teams.length], ['conflict', 2, 2]);
  assert.equal((await send([{ player_id: ids.Kai, email: 'dad@family.com' }])).body.sent, 0);
  // Setting one sets it on both teams.
  await call('PUT', `/api/command/facility-roster/${second}`, { token: staff.token, body: { parent_email: 'dad@family.com' } });
  assert.equal(find(await roster(twelve, gail), 'Kai').parent_email, 'dad@family.com');
  assert.equal((await links()).find(p => p.first_name === 'Kai').state, 'ready');
});

// ── Claiming ─────────────────────────────────────────────────────────────
let pat;
test('a parent claims two players with one login and moves between them', async () => {
  const family = mail.find(m => m.to[0] === 'pat@family.com');
  const [one, two] = [linkIn(family, 0), linkIn(family, 1)];
  const [firstName, secondName] = [(await call('GET', `/api/invites/${one}`)).body.player.first_name, (await call('GET', `/api/invites/${two}`)).body.player.first_name];
  const a = await claim(one, { email: 'pat@family.com', password: 'pats-password' });
  assert.equal(a.status, 201, JSON.stringify(a.body));

  const wrong = await claim(two, { email: 'pat@family.com', password: 'something-else' });
  assert.deepEqual([wrong.status, wrong.body.code], [409, 'login_exists']);
  assert.ok(wrong.body.error.includes(secondName));
  const nobody = await claim(two, { email: 'nobody@family.com', password: 'pats-password', existing: true });
  assert.deepEqual([nobody.status, nobody.body.code], [404, 'no_login'], '"I have a login" never makes one');
  const b = await claim(two, { email: 'PAT@family.com', password: 'pats-password', existing: true });
  assert.equal(b.status, 201, JSON.stringify(b.body));
  assert.equal((await claim(two, { email: 'pat@family.com', password: 'pats-password' })).status, 409, 'used once');

  pat = b.body.token;
  assert.equal(await profileName(pat), `${secondName} Smith`, 'opens on the one just claimed');
  const signedIn = await call('POST', '/api/auth/login', { body: { email: 'pat@family.com', password: 'pats-password' } });
  assert.equal(signedIn.body.admin.name, `${firstName} Smith`);
  const sw = await call('POST', '/api/portal/player', { token: signedIn.body.token, body: { player_id: ids[secondName] } });
  assert.equal(sw.status, 200);
  assert.equal(await profileName(signedIn.body.token), `${secondName} Smith`);
  assert.equal((await call('POST', '/api/portal/player', { token: pat, body: { player_id: ids.Jordan } })).status, 404, 'only their own');
  assert.equal(await profileName(pat), `${secondName} Smith`);
  assert.deepEqual((await links()).filter(p => p.last_name === 'Smith').map(p => [p.state, p.claimed.email]), [['claimed', 'pat@family.com'], ['claimed', 'pat@family.com']]);
  // The footage-submission side of the same login covers both athletes.
  const me = await call('GET', '/api/customer/me', { token: pat });
  assert.deepEqual(me.body.athletes.map(x => x.first_name).sort(), ['Alex', 'Sam']);
});

test('a facility admin who is also a parent can’t lock themselves out with one password', async () => {
  const token = linkIn(mail.find(m => m.to[0] === 'j.lee@family.com'));
  const same = await claim(token, { email: gail.email, password: 'facility-pass-1' });
  assert.equal(same.status, 409);
  assert.match(same.body.error, /coach or facility login/);
  assert.equal((await claim(token, { email: gail.email, password: 'gails-family-pass' })).status, 201);
  assert.equal((await call('POST', '/api/auth/login', { body: { email: gail.email, password: 'facility-pass-1' } })).body.admin.role, 'staff');
  assert.equal((await call('POST', '/api/auth/login', { body: { email: gail.email, password: 'gails-family-pass' } })).body.admin.role, 'player');
  // And the other way round: a coach login made after the player one.
  const inv = await call('POST', `/api/command/facilities/${facility.id}/users`, { token: staff.token, body: { email: 'pat@family.com', role: 'member' } });
  assert.equal((await call('POST', `/api/staff-invites/${inv.body.token}/claim`, { body: { name: 'Pat', password: 'pats-password' } })).status, 409);
  assert.equal((await call('POST', `/api/staff-invites/${inv.body.token}/claim`, { body: { name: 'Pat', password: 'pats-coach-pass' } })).status, 201);
});

test('a forgotten player password resets by email, once, and signs everyone out', async () => {
  const before = mail.length;
  const none = await call('POST', '/api/auth/forgot-password', { body: { email: 'nobody@family.com' } });
  const some = await call('POST', '/api/auth/forgot-password', { body: { email: 'Pat@Family.com' } });
  assert.deepEqual(none.body, some.body, 'says nothing about which addresses have a login');
  assert.equal(mail.length, before + 1);
  const token = mail.at(-1).text.match(/token=([\w-]+)/)[1];
  assert.equal(db.prepare('SELECT COUNT(*) n FROM player_login_tokens WHERE token_hash = ?').get(token).n, 0, 'only a hash is stored');
  const reset = password => call('POST', '/api/auth/reset-password', { body: { token, password } });
  assert.equal((await reset('short')).status, 400);
  assert.match((await reset('pats-coach-pass')).body.error, /coach or facility login/);
  assert.equal((await reset('a-new-password')).status, 200);
  assert.match((await reset('another-password')).body.error, /already been used/);
  assert.equal((await call('GET', '/api/auth/me', { token: pat })).status, 401);
  assert.equal((await call('POST', '/api/auth/login', { body: { email: 'pat@family.com', password: 'pats-password' } })).status, 401);
  pat = (await call('POST', '/api/auth/login', { body: { email: 'pat@family.com', password: 'a-new-password' } })).body.token;
  assert.ok(pat);
  assert.equal((await call('POST', '/api/auth/reset-password', { body: { token: 'made-up', password: 'a-new-password' } })).status, 400);

  await call('POST', '/api/auth/forgot-password', { body: { email: 'pat@family.com' } });
  db.prepare("UPDATE player_login_tokens SET expires_at = datetime('now', '-1 minute') WHERE used_at IS NULL").run();
  const late = mail.at(-1).text.match(/token=([\w-]+)/)[1];
  assert.match((await call('POST', '/api/auth/reset-password', { body: { token: late, password: 'too-late-password' } })).body.error, /expired/);
});

test('deleting one sibling keeps the login for the other', () => {
  const user = db.prepare("SELECT * FROM player_users WHERE email = 'pat@family.com'").get();
  const other = [ids.Sam, ids.Alex].find(id => id !== user.player_id);
  // Off the roster records first: they point at the profile too.
  db.prepare('UPDATE facility_roster SET player_id = NULL, membership_id = NULL WHERE player_id = ?').run(user.player_id);
  db.prepare('DELETE FROM customer_athletes WHERE player_id = ?').run(user.player_id);
  assert.equal(deletePlayers(db, [user.player_id]), 1);
  assert.equal(db.prepare('SELECT player_id FROM player_users WHERE id = ?').get(user.id).player_id, other);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM player_sessions WHERE player_user_id = ?').get(user.id).n > 0, true, 'still signed in');
  db.prepare('UPDATE facility_roster SET player_id = NULL, membership_id = NULL WHERE player_id = ?').run(other);
  db.prepare('DELETE FROM customer_athletes WHERE player_id = ?').run(other);
  assert.equal(deletePlayers(db, [other]), 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM player_users WHERE id = ?').get(user.id).n, 0);
});

test('a link made by hand on the player page still works, and is the one that gets emailed', async () => {
  const admin = h.internal('admin');
  const made = await call('POST', `/api/players/${ids.Kai}/invite`, { token: admin.token });
  assert.equal(made.status, 201);
  assert.equal((await links()).find(p => p.first_name === 'Kai').state, 'ready');
  await send([{ player_id: ids.Kai, email: 'dad@family.com' }]);
  assert.equal(linkIn(mail.at(-1)), made.body.invite.token);
  const seen = await call('GET', `/api/players/${ids.Kai}/invite`, { token: admin.token });
  assert.equal(seen.body.invite.email, 'dad@family.com');
  assert.equal((await claim(made.body.invite.token, { email: 'dad@family.com', password: 'dads-password' })).status, 201);
  assert.equal((await call('POST', `/api/players/${ids.Kai}/invite`, { token: admin.token })).status, 409);
});
