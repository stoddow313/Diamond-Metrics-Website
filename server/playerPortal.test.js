// A parent's profile page with two players on one login, against the real
// server (the portal profile route lives in index.js).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import net from 'node:net';

const TEST_DB = `/tmp/dm-player-portal-${process.pid}.db`;
const MEDIA = `/tmp/dm-player-portal-${process.pid}-media`;
process.env.DM_DB_PATH = TEST_DB;
process.env.DM_LOG_SILENT = '1';

const { db } = await import('./db.js');
const { newInvite } = await import('./playerAccess.js');
let server, base, ann, ben, token;

const freePort = () => new Promise(resolve => { const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const call = async (method, path, body) => {
  const r = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

before(async () => {
  const add = (first, slug) => db.prepare("INSERT INTO players (slug, first_name, last_name, is_public) VALUES (?, ?, 'Ames', 0)").run(slug, first).lastInsertRowid;
  ann = add('Ann', 'ann-ames');
  ben = add('Ben', 'ben-ames');
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['server/index.js'], {
    env: { ...process.env, PORT: String(port), DM_STORAGE: 'local', DM_MEDIA_DIR: MEDIA, DM_BACKUPS: '0', DM_INLINE_WORKER: '0', DM_RATE_LIMITS: '0', DM_INTAKE_ENABLED: '0' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
});
after(() => {
  server?.kill();
  db.close();
  fs.rmSync(MEDIA, { recursive: true, force: true });
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) fs.rmSync(f, { force: true });
});

test('the profile names the player on screen and the others on the login, after a switch and after an edit', async () => {
  for (const id of [ann, ben]) {
    const r = await call('POST', `/api/invites/${newInvite(db, id)}/claim`, { email: 'ames@example.com', password: 'local-test-pass' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    token = r.body.token;
  }
  const onScreen = p => [p.body.player.first_name, p.body.player_id, p.body.players.map(x => x.first_name)];
  assert.deepEqual(onScreen(await call('GET', '/api/portal/profile')), ['Ben', ben, ['Ann', 'Ben']]);
  assert.equal((await call('POST', '/api/portal/player', { player_id: ann })).status, 200);
  assert.deepEqual(onScreen(await call('GET', '/api/portal/profile')), ['Ann', ann, ['Ann', 'Ben']]);
  const saved = await call('PUT', '/api/portal/profile', { first_name: 'Annie', last_name: 'Ames' });
  assert.deepEqual(onScreen(saved), ['Annie', ann, ['Annie', 'Ben']], 'an edit changes this player only');
  assert.equal(db.prepare('SELECT first_name FROM players WHERE id = ?').get(ben).first_name, 'Ben');
});

test('a password reset works with footage intake switched off, as in production', async () => {
  const r = await call('POST', '/api/auth/forgot-password', { email: 'ames@example.com' });
  assert.deepEqual([r.status, r.body.ok], [200, true]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM player_login_tokens').get().n, 1);
});
