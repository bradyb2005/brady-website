const { chromium } = require('playwright');
const path = require('path'), fs = require('fs');
const SITE = path.resolve(__dirname, '../../..'), NM = path.join(__dirname, 'node_modules');
const OUT = path.join(__dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });
const OWNER = 'tzH8f0VRROT8mLOpDKfaMRP8dkN2';
// Which test database to use (run.sh gives each parallel run its own)
const FS_PORT = process.env.FS_PORT || '8080', AUTH_PORT = process.env.AUTH_PORT || '9099';
const AUTH = `http://127.0.0.1:${AUTH_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function mkUser(localId, email) {
  const r = await fetch(`${AUTH}/identitytoolkit.googleapis.com/v1/projects/demo-voice/accounts`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner' },
    body: JSON.stringify({ localId, email, password: 'password1', emailVerified: true, displayName: email.split('@')[0] }) });
  if (!r.ok) throw new Error(await r.text());
}
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg' };
async function page(browser, opts = {}) {
  const ctx = await browser.newContext(opts);
  await ctx.route('**/*', (route) => {
    const u = new URL(route.request().url());
    if (u.host === 'www.gstatic.com') return route.fulfill({ path: path.join(NM, 'firebase', path.basename(u.pathname)), contentType: 'text/javascript' });
    if (u.host === 'cdn.jsdelivr.net') return route.fulfill({ path: path.join(NM, 'qrcode-generator/qrcode.js'), contentType: 'text/javascript' });
    if (u.host === 'site.test') {
      let f = path.join(SITE, u.pathname.replace(/^\/brady-website/, ''));
      if (f.endsWith('/')) f += 'index.html';
      return route.fulfill({ path: f, contentType: types[path.extname(f)] || 'application/octet-stream' });
    }
    return route.continue();
  });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => console.log('PAGEERROR', e.message));
  p.on('console', (m) => { if (m.type() === 'error' && !/PERMISSION_DENIED|evaluation error/.test(m.text())) console.log('CONSOLE', m.text().slice(0, 200)); });
  return p;
}
const URL0 = `http://127.0.0.1:5055/brady-website/projects/the-voice/?emulator&fsPort=${FS_PORT}&authPort=${AUTH_PORT}`;
async function signIn(p, email, extra = '') {
  await p.goto(URL0 + extra);
  await p.waitForFunction(() => window.voiceTestSignIn);
  await p.evaluate((e) => window.voiceTestSignIn(e, 'password1'), email);
  // Carry on once the page shows they're signed in (a role's section, or the big screen), not after a fixed wait
  await p.waitForFunction(() => [...document.querySelectorAll('body section[id]')].some((s) => !s.hidden && s.id !== 'welcome')
    || (document.querySelector('#screen .screen-inner') && !document.querySelector('#screenSignIn')), null, { timeout: 5000 }).catch(() => {});
  await sleep(250);
}
const check = (cond, msg) => { console.log(cond ? 'PASS' : 'FAIL', msg); if (!cond) process.exitCode = 1; };
// Judge walk-on clips: picked in the Judges tab, trimmed in the browser, played on the big screen as each judge appears
function toneWav(seconds, rate = 44100) { // a made-up 12-second song
  const n = seconds * rate, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 8000), 44 + i * 2);
  return b;
}
(async () => {
  await mkUser(OWNER, 'host@example.com');
  const browser = await chromium.launch({ args: ['--no-proxy-server', '--autoplay-policy=no-user-gesture-required'] });
  const host = await page(browser, { viewport: { width: 1400, height: 900 } });
  host.on('dialog', (d) => d.accept());
  await signIn(host, 'host@example.com');
  await host.click('button[data-tab=setup]'); await sleep(300);
  await host.click('#loadTest');
  await host.waitForFunction(() => /Test data loaded|Couldn't load/.test(document.body.textContent), null, { timeout: 30000 }); await sleep(800); // done loading, not a fixed wait
  await host.click('button[data-tab=judges]'); await sleep(500);
  const first = await host.$eval('#tab-judges [data-walkon]', (b) => b.dataset.walkon);
  check(/\+ Walk-on/.test(await host.textContent(`#tab-judges [data-walkon="${first}"]`)), 'each judge has a + Walk-on button');
  const [chooser] = await Promise.all([host.waitForEvent('filechooser'), host.click(`#tab-judges [data-walkon="${first}"]`)]);
  await chooser.setFiles({ name: 'entrance.wav', mimeType: 'audio/wav', buffer: toneWav(12) });
  await host.waitForSelector('.walkon-box'); await sleep(300);
  check((await host.textContent('.walkon-box')).includes('0:12.0'), 'the editor shows the song length');
  check(await host.inputValue('.walkon-box [data-w=len]') === '5', 'the clip is 5 seconds unless changed');
  await host.$eval('.walkon-box [data-w=start]', (r) => { r.value = '3'; r.dispatchEvent(new Event('input')); });
  check((await host.textContent('.walkon-box [data-w=startTxt]')) === '0:03.0', 'the start point can be moved');
  await host.screenshot({ path: `${OUT}/wo-01-editor.png` });
  await host.click('.walkon-box [data-w=save]'); await sleep(1500);
  check(!(await host.$('.walkon-box')), 'the editor closes after saving');
  check(/Walk-on clip saved/.test(await host.textContent('#tab-judges')), `it says the clip saved`);
  check(!!(await host.$(`#tab-judges [data-walkon-play="${first}"]`)), 'a play button appears for that judge');
  await host.screenshot({ path: `${OUT}/wo-02-judges.png` });

  // The big screen plays it when that judge is revealed, and nothing for a judge without one
  const screen = await page(browser, { viewport: { width: 1600, height: 900 } });
  await screen.addInitScript(() => {
    window.__played = [];
    const orig = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { window.__played.push({ src: this.src, t: Date.now() }); return orig.call(this); };
  });
  await signIn(screen, 'host@example.com', '&screen'); await sleep(2000);
  await screen.click('#soundNote').catch(() => {}); await sleep(500);
  await host.click('button[data-tab=live]'); await sleep(300);
  await host.click('button[data-act=mode-show]'); await sleep(1200);
  await host.click('button[data-act=judges]'); await sleep(1500);
  const n0 = (await screen.evaluate(() => window.__played.filter((p) => p.src.startsWith('data:audio/wav')).length));
  check(n0 === 0, 'nothing plays on the intro slide');
  await host.click('button[data-act=judges-next]'); await sleep(1500);
  const after1 = await screen.evaluate(() => window.__played.filter((p) => p.src.startsWith('data:audio/wav')));
  check(after1.length === 1, `the first judge's walk-on plays as they appear (${after1.length})`);
  const secs = await screen.evaluate((src) => new Promise((r) => { const a = new Audio(); a.onloadedmetadata = () => r(a.duration); a.onerror = () => r(-1); a.src = src; }), after1[0]?.src || '');
  check(Math.abs(secs - 5) < 0.1, `the clip is 5 seconds long (${secs.toFixed?.(2)})`);
  await host.click('button[data-act=judges-next]'); await sleep(1500);
  const after2 = await screen.evaluate(() => window.__played.filter((p) => p.src.startsWith('data:audio/wav')).length);
  check(after2 === 1, 'a judge without a clip plays nothing');
  // Remove it
  await host.click('button[data-tab=judges]'); await sleep(300);
  await host.click(`#tab-judges [data-walkon-del="${first}"]`); await sleep(1200);
  check(!(await host.$(`#tab-judges [data-walkon-play="${first}"]`)), 'the clip can be removed');
  await browser.close();
})().catch((e) => { console.log('FAIL', e.message); process.exitCode = 1; });
