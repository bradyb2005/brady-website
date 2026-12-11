// The Voice mail worker (misc/voice-mailer): only hosts can trigger it, and it emails the singer's own address
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const env = { FROM: 'The Voice <thevoice@example.com>', SITE_URL: 'https://site.test/voice/', ALLOWED_ORIGINS: 'https://bradyb2005.github.io', FIREBASE_PROJECT: 'demo', RESEND_API_KEY: 'k' };
const load = () => import(path.join(__dirname, '../misc/voice-mailer/src/index.js')).then((m) => m.default);
const req = (body, { origin = 'https://bradyb2005.github.io', token = 'tok', method = 'POST' } = {}) => new Request('https://mailer.test/', {
  method, headers: { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body) : undefined });

function fakeFetch({ host = 200, singer = { email: { stringValue: 'sam@example.com' }, first: { stringValue: 'Sam' } } } = {}) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    if (String(url).endsWith('/voice/hosts')) return new Response('{}', { status: host });
    if (String(url).includes('/voiceSingers/')) return singer ? new Response(JSON.stringify({ fields: singer })) : new Response('{}', { status: 403 });
    if (String(url).startsWith('https://api.resend.com/')) return new Response('{"id":"1"}');
    return new Response('', { status: 500 });
  };
  return calls;
}

test('a host change emails the singer, listing only what changed', async () => {
  const worker = await load(), calls = fakeFetch();
  const r = await worker.fetch(req({ pid: 'p1', fields: ['song', 'key', 'nonsense'] }), env);
  assert.equal(r.status, 200);
  const mail = calls.find((c) => c.url.startsWith('https://api.resend.com/'));
  const sent = JSON.parse(mail.opts.body);
  assert.deepEqual(sent.to, ['sam@example.com']);
  assert.match(sent.text, /Song, Key/);
  assert.doesNotMatch(sent.text, /nonsense/);
  assert.ok(calls.every((c) => c.url.startsWith('https://api.resend.com/') || c.opts.headers.Authorization === 'Bearer tok'), 'Firestore is read as the caller');
});
test('someone who is not a host cannot send anything', async () => {
  const worker = await load(), calls = fakeFetch({ host: 403 });
  const r = await worker.fetch(req({ pid: 'p1', fields: ['song'] }), env);
  assert.equal(r.status, 403);
  assert.ok(!calls.some((c) => c.url.startsWith('https://api.resend.com/')));
});
test('other websites cannot use it', async () => {
  const worker = await load(), calls = fakeFetch();
  const r = await worker.fetch(req({ pid: 'p1', fields: ['song'] }, { origin: 'https://evil.test' }), env);
  assert.equal(r.status, 403);
  assert.equal(calls.length, 0);
});
test('bad input is refused', async () => {
  const worker = await load(); fakeFetch();
  for (const body of [{ pid: '../x', fields: ['song'] }, { pid: 'p1', fields: [] }, { pid: 'p1', fields: ['x'] }]) {
    assert.equal((await worker.fetch(req(body), env)).status, 400);
  }
  assert.equal((await worker.fetch(req({ pid: 'p1', fields: ['song'] }, { token: '' }), env)).status, 400);
});
test('no email on file: nothing is sent', async () => {
  const worker = await load(), calls = fakeFetch({ singer: { first: { stringValue: 'Sam' } } });
  assert.equal((await worker.fetch(req({ pid: 'p1', fields: ['song'] }), env)).status, 422);
  assert.ok(!calls.some((c) => c.url.startsWith('https://api.resend.com/')));
});
test('a name with HTML in it is escaped in the email', async () => {
  const worker = await load(), calls = fakeFetch({ singer: { email: { stringValue: 'sam@example.com' }, first: { stringValue: '<b>x</b>' } } });
  await worker.fetch(req({ pid: 'p1', fields: ['song'] }), env);
  const sent = JSON.parse(calls.find((c) => c.url.startsWith('https://api.resend.com/')).opts.body);
  assert.doesNotMatch(sent.html, /<b>x<\/b>/);
});
