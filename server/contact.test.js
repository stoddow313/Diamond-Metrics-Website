// POST /api/public/contact: the marketing site's inquiry forms (index.html,
// /book-a-demo) post here through Vercel's /api proxy, and the route emails
// the inquiry through Resend with the visitor as Reply-To. Resend is stubbed:
// these tests check what the route sends it and how the route answers.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import express from 'express';

process.env.DM_LOG_SILENT = '1';
const { mountContactRoutes } = await import('./contactRoutes.js');
const { readContactInquiry, contactEmailText } = await import('./contactLogic.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const realFetch = globalThis.fetch;
let sent = [];
let provider = () => new Response('{"id":"email_test"}', { status: 200 });
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith('https://api.resend.com/')) return realFetch(url, init);
  sent.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
  return provider();
};

const servers = [];
async function startApp() {
  const app = express();
  app.use(express.json());
  mountContactRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (body, headers = {}) => {
    const res = await realFetch(`${base}/api/public/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
}
const post = await startApp();
after(() => {
  globalThis.fetch = realFetch;
  for (const server of servers) server.close();
});

const INQUIRY = {
  Name: 'Pat Coach',
  Email: 'Pat.Coach@Example.com',
  Organization: 'Canyon Athletics',
  Role: 'Director',
  Topic: 'Tournament analytics',
  Message: 'We run 40 teams in June.\nCan you film all fields?',
  Page: '/book-a-demo',
};

beforeEach(() => {
  process.env.DM_RATE_LIMITS = '0';
  process.env.RESEND_API_KEY = 're_test_contact';
  process.env.DM_EMAIL_FROM = 'Diamond Metrics <hello@example.test>';
  delete process.env.DM_CONTACT_TO;
  sent = [];
  provider = () => new Response('{"id":"email_test"}', { status: 200 });
});

test('an inquiry is emailed to info@diamondmetrics.ai with the visitor as Reply-To', async () => {
  const res = await post(INQUIRY);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  assert.equal(sent.length, 1);
  const [{ url, headers, body }] = sent;
  assert.equal(url, 'https://api.resend.com/emails');
  assert.equal(headers.Authorization, 'Bearer re_test_contact');
  assert.equal(body.from, 'Diamond Metrics <hello@example.test>');
  assert.deepEqual(body.to, ['info@diamondmetrics.ai']);
  assert.equal(body.reply_to, 'pat.coach@example.com');
  assert.equal(body.subject, 'Website inquiry: Tournament analytics');
  for (const line of [
    'Name: Pat Coach', 'Email: pat.coach@example.com', 'Organization: Canyon Athletics',
    'Role: Director', 'Topic: Tournament analytics', 'Page: /book-a-demo',
  ]) assert.ok(body.text.includes(line), `email text has "${line}"`);
  // The message keeps its line breaks.
  assert.ok(body.text.endsWith('Message:\nWe run 40 teams in June.\nCan you film all fields?'));
});

test('DM_CONTACT_TO chooses the recipient', async () => {
  process.env.DM_CONTACT_TO = 'sales@example.test';
  assert.equal((await post(INQUIRY)).status, 200);
  assert.deepEqual(sent[0].body.to, ['sales@example.test']);
});

test('no topic gives a plain subject, and a topic cannot break the subject line', async () => {
  const { Topic, ...noTopic } = INQUIRY;
  assert.equal((await post(noTopic)).status, 200);
  assert.equal(sent[0].body.subject, 'Website inquiry');
  assert.ok(sent[0].body.text.includes('Topic: Not provided'));
  assert.equal((await post({ ...INQUIRY, Topic: 'Pricing\r\nBcc: someone@example.test', Name: 'Pat\nCoach' })).status, 200);
  assert.ok(!/[\r\n]/.test(sent[1].body.subject));
  assert.ok(sent[1].body.text.startsWith('Name: Pat Coach\n'), 'single-line fields drop line breaks');
});

test('a missing or invalid name or email is 400 and sends nothing', async () => {
  const cases = [
    [{ ...INQUIRY, Name: undefined }, 'Enter your name.'],
    [{ ...INQUIRY, Name: '   ' }, 'Enter your name.'],
    [{ ...INQUIRY, Email: undefined }, 'Enter a valid email address.'],
    [{ ...INQUIRY, Email: 'not-an-email' }, 'Enter a valid email address.'],
    [{ ...INQUIRY, Email: 'pat@example' }, 'Enter a valid email address.'],
    [{}, 'Enter your name.'],
  ];
  for (const [body, error] of cases) {
    const res = await post(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.deepEqual(res.body, { error });
  }
  assert.equal(sent.length, 0);
});

test('missing mail settings are 503 and nothing reaches Resend', async () => {
  for (const key of ['RESEND_API_KEY', 'DM_EMAIL_FROM']) {
    const saved = process.env[key];
    delete process.env[key];
    const res = await post(INQUIRY);
    assert.equal(res.status, 503, `without ${key}`);
    assert.match(res.body.error, /info@diamondmetrics\.ai/);
    process.env[key] = saved;
  }
  assert.equal(sent.length, 0);
});

test('a Resend rejection or network failure is 503', async () => {
  provider = () => new Response('{"statusCode":403,"message":"The domain is not verified."}', { status: 403 });
  assert.equal((await post(INQUIRY)).status, 503);
  provider = () => { throw new TypeError('fetch failed'); };
  assert.equal((await post(INQUIRY)).status, 503);
  assert.equal(sent.length, 2, 'both attempts reached the provider');
});

// Will's site builds the JSON from each <label>'s text (public/assets/dm.js
// collect()), so renaming a label silently drops that field, and renaming
// Name or Email turns every inquiry into a 400. Every label on the live forms
// must land in the email.
test('every label on the website forms reaches the email', () => {
  const forms = ['index.html', 'public/book-a-demo/index.html'].flatMap(file => {
    const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
    return [...html.matchAll(/<form[\s\S]*?<\/form>/g)].map(m => ({ file, html: m[0] }));
  });
  assert.ok(forms.length >= 2, 'found the homepage and book-a-demo forms');
  for (const { file, html } of forms) {
    const fields = [...html.matchAll(/<label[^>]*>([^<]*)<(input|select|textarea)\b([^>]*)>/g)]
      .map(([, label, , attrs]) => ({ label: label.trim(), email: /type="email"/.test(attrs) }));
    assert.ok(fields.length >= 3, `${file} has labelled fields`);
    const body = { Page: '/', Topic: 'General question' };
    fields.forEach(({ label, email }, i) => { body[label] = email ? `visitor${i}@example.test` : `value-${i}`; });
    const parsed = readContactInquiry(body);
    assert.ok(!parsed.error, `${file}: ${parsed.error} (labels: ${fields.map(f => f.label).join(', ')})`);
    const text = contactEmailText(parsed.value);
    for (const [label, value] of Object.entries(body)) {
      assert.ok(text.includes(value), `${file}: the "${label}" field reaches the email`);
    }
  }
});

test('rate limits: 5 an hour per email, 10 per 10 minutes per visitor IP behind the proxy', async () => {
  process.env.DM_RATE_LIMITS = '1';
  const limited = await startApp();
  for (let i = 0; i < 5; i++) assert.equal((await limited(INQUIRY, { 'X-Forwarded-For': `198.51.100.${i}` })).status, 200);
  const sixth = await limited(INQUIRY, { 'X-Forwarded-For': '198.51.100.9' });
  assert.equal(sixth.status, 429);
  assert.match(sixth.body.error, /this email address/);

  const visitor = { 'X-Forwarded-For': '203.0.113.7, 76.76.21.21' };
  for (let i = 0; i < 10; i++) {
    assert.equal((await limited({ ...INQUIRY, Email: `fan${i}@example.test` }, visitor)).status, 200);
  }
  assert.equal((await limited({ ...INQUIRY, Email: 'fan10@example.test' }, visitor)).status, 429);
  // A different visitor arriving through the same Vercel edge is not blocked.
  const other = await limited({ ...INQUIRY, Email: 'fan11@example.test' }, { 'X-Forwarded-For': '203.0.113.8, 76.76.21.21' });
  assert.equal(other.status, 200);
  assert.equal(sent.length, 16);
});
