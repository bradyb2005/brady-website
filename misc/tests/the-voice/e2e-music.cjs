const { chromium } = require('playwright');
const path = require('path'), fs = require('fs');
const SITE = path.resolve(__dirname, '../../..'), NM = path.join(__dirname, 'node_modules');
const OUT = path.join(__dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });
const OWNER = 'tzH8f0VRROT8mLOpDKfaMRP8dkN2';
const AUTH = 'http://127.0.0.1:9099';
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
const URL0 = 'http://127.0.0.1:5055/brady-website/projects/the-voice/?emulator';
async function signIn(p, email, extra = '') {
  await p.goto(URL0 + extra);
  await p.waitForFunction(() => window.voiceTestSignIn);
  await p.evaluate((e) => window.voiceTestSignIn(e, 'password1'), email);
  await sleep(800);
}
const check = (cond, msg) => { console.log(cond ? 'PASS' : 'FAIL', msg); if (!cond) process.exitCode = 1; };
// Music: the now-playing helper (run here with pretend music), the screen's card, and the host's fade buttons.
const { spawn } = require('child_process');
(async () => {
  await mkUser(OWNER, 'host@example.com');
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const host = await page(browser, { viewport: { width: 1280, height: 900 } });
  await signIn(host, 'host@example.com');
  await host.click('button[data-tab=setup]'); await sleep(300);
  await host.click('button[data-add=performers]');
  await host.fill('input[data-k=performers][data-i="0"][data-f=name]', 'Kalani & Rhys');
  await host.fill('input[data-k=performers][data-i="0"][data-f=song]', 'Lucky');
  await host.fill('input[data-k=performers][data-i="0"][data-f=artist]', 'Jason Mraz & Colbie Caillat');
  await host.fill('input[data-k=performers][data-i="0"][data-f=hometown]', 'Honolulu, USA');
  for (let i = 0; i < 4; i++) {
    await host.fill(`input[data-k=judges][data-i="${i}"][data-f=name]`, ['Maya', 'Theo', 'Sam', 'Riley'][i]);
    await host.fill(`input[data-k=judges][data-i="${i}"][data-f=email]`, `judge${i + 1}@example.com`);
  }
  await host.click('#saveSetup'); await sleep(800);
  await host.click('button[data-tab=audience]'); await sleep(300);
  await host.check('#joinToggle'); await sleep(500);
  const screen = await page(browser, { viewport: { width: 1600, height: 900 } });
  await signIn(screen, 'host@example.com', '&screen'); await sleep(2500);
  await screen.click('#soundNote').catch(() => {});

  // No helper yet: nothing shows
  check(!(await screen.$('#nowPlaying.on')), 'no card while the helper is not running');
  await host.click('button[data-tab=setup]'); await sleep(500);
  check(/helper isn't running/.test(await host.textContent('#tab-setup')), "setup says the helper isn't running");
  check((await host.textContent('pre.cmd')).includes('tools/now-playing.py'), 'setup shows the command to start the helper');

  const helper = spawn('python3', [path.join(SITE, 'projects/the-voice/tools/now-playing.py'), '--fake'], { stdio: 'ignore' });
  try {
    await sleep(3500);
    check(!!(await screen.$('#nowPlaying.on')), 'card shows while a song is playing');
    check((await screen.textContent('#nowPlaying')).includes('Mr. Brightside') && (await screen.textContent('#nowPlaying')).includes('The Killers'), 'card shows the title and artist');
    check(await screen.$eval('#nowPlaying img', (i) => i.complete && i.naturalWidth > 0).catch(() => false), 'card shows the cover art');
    await sleep(1200); await screen.screenshot({ path: `${OUT}/m-01-title-page.png` });
    await host.click('button[data-tab=live]'); await sleep(300);
    await host.click('button[data-act=start]'); await sleep(2500);
    check(!(await screen.$('#nowPlaying.on')), 'card hides while a singer is performing');
    await host.click('button[data-act=open]'); await sleep(2500);
    check(!(await screen.$('#nowPlaying.on')), 'card stays hidden during voting too');
    await screen.screenshot({ path: `${OUT}/m-02-slide.png` });
    await host.click('button[data-act=close]'); await sleep(800);
    await host.click('button[data-act=preshow]'); await sleep(2500);
    check(!!(await screen.$('#nowPlaying.on')), 'card comes back once the stage is cleared');
    check((await host.textContent('#liveNow')).includes('Mr. Brightside'), 'host panel shows what is playing');
    await host.screenshot({ path: `${OUT}/m-03-host.png` });
    await host.click('button[data-act=music-out]'); await sleep(1800);
    check(!!(await screen.$('#nowPlaying.fading')), 'card fades out along with the music');
    check((await host.textContent('#liveNow')).includes('Fading out'), 'host sees it fading');
    await host.screenshot({ path: `${OUT}/m-04-host-fading.png` });
    await sleep(5500);
    const log = await (await fetch('http://127.0.0.1:47613/log')).json();
    check(log.length === 1 && log[0][0] === 'out' && log[0][1] === 3, `screen asked the helper to fade out over 3 seconds (${JSON.stringify(log)})`);
    check(!(await screen.$('#nowPlaying.on')), 'card is gone once the music is paused');
    check(!!(await host.$('button[data-act=music-in]')), 'host can fade the music back in');
    await host.click('button[data-act=music-in]'); await sleep(7500);
    check(!!(await screen.$('#nowPlaying.on')), 'card comes back when the music plays again');
    await host.click('button[data-tab=setup]'); await sleep(500);
    check(/connected/.test(await host.textContent('.music-status')), 'setup shows the helper is connected');
    const blocked = await fetch('http://127.0.0.1:47613/fade-out', { method: 'POST', headers: { Origin: 'https://evil.example' }, body: '{}' });
    check(blocked.status === 403, 'other websites cannot control the music');
  } finally { helper.kill(); }
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
