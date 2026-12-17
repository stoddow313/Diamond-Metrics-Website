// The local dev server routes pages the way vercel.json does in production.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadRewrites, rewriteFor } from '../scripts/devRewrites.js';

const rules = loadRewrites(fileURLToPath(new URL('../vercel.json', import.meta.url)));

test('app addresses open the React app; marketing addresses open their pages', () => {
  for (const p of ['/login', '/command', '/command/intake/12', '/facility/gmb', '/facility/gmb/games/3', '/staff', '/claim-staff/abc', '/events/gobbler'])
    assert.equal(rewriteFor(p, rules), '/app.html', p);
  assert.equal(rewriteFor('/', rules), '/index.html');
  assert.equal(rewriteFor('/how-it-works', rules), '/how-it-works/index.html');
  assert.equal(rewriteFor('/facilities/', rules), '/facilities/index.html');
  assert.equal(rewriteFor('/blog/how-to-record-baseball-game-video-analysis', rules), '/blog/how-to-record-baseball-game-video-analysis/index.html');
});

test('the API, the card station and proofs of concept are left alone', () => {
  for (const p of ['/api/auth/me', '/card-station/', '/card-station/app.js', '/_poc/demo'])
    assert.notEqual(rewriteFor(p, rules), '/app.html', p);
  assert.equal(rewriteFor('/api/auth/me', rules), null);
});
