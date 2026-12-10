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
// Smooth phase changes: each new phase fades/glides in, small updates don't animate.
// Frames from the middle of each transition are saved as shots/t-*.png to look at.
(async () => {
  await mkUser(OWNER, 'host@example.com');
  await mkUser('fan-t1', 'fan@example.com');
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const host = await page(browser, { viewport: { width: 1280, height: 900 } });
  await signIn(host, 'host@example.com');
  await host.click('button[data-tab=setup]'); await sleep(300);
  for (const [i, n, song] of [[0, 'Billy Bob', 'Tequila'], [1, 'Jordan Lee', 'Valerie']]) {
    await host.click('button[data-add=performers]');
    await host.fill(`input[data-k=performers][data-i="${i}"][data-f=name]`, n);
    await host.fill(`input[data-k=performers][data-i="${i}"][data-f=song]`, song);
  }
  for (let i = 0; i < 4; i++) {
    await host.fill(`input[data-k=judges][data-i="${i}"][data-f=name]`, ['Maya', 'Theo', 'Sam', 'Riley'][i]);
    await host.fill(`input[data-k=judges][data-i="${i}"][data-f=email]`, `judge${i + 1}@example.com`);
  }
  await host.click('#saveSetup'); await sleep(800);
  await host.click('button[data-tab=audience]'); await sleep(500);
  await host.check('#joinToggle'); await sleep(800);
  await host.click('button[data-tab=live]'); await sleep(400);

  const screen = await page(browser, { viewport: { width: 1600, height: 900 } });
  // Count the transitions the page starts
  await screen.addInitScript(() => {
    window.__vt = [];
    const orig = document.startViewTransition?.bind(document);
    if (orig) document.startViewTransition = (cb) => { window.__vt.push(document.documentElement.className); return orig(cb); };
  });
  await signIn(screen, 'host@example.com', '&screen'); await sleep(2000);
  await screen.click('#soundNote').catch(() => {}); await sleep(500);
  check(await screen.evaluate(() => typeof document.startViewTransition === 'function'), 'browser supports smooth transitions');
  const vt = () => screen.evaluate(() => window.__vt.slice());
  const step = async (label, act) => {
    const before = (await vt()).length;
    await act();
    for (const ms of [120, 380]) { await sleep(ms === 120 ? 120 : 260); await screen.screenshot({ path: `${OUT}/t-${label}-${ms}.png` }); }
    await sleep(1400);
    const after = await vt();
    return after.slice(before);
  };
  let t = await step('1-start', () => host.click('button[data-act=start]'));
  check(t.length === 1 && t[0].includes('vt-swap'), `first singer fades in (${t})`);
  t = await step('2-vote', () => host.click('button[data-act=open]'));
  check(t.length === 1 && t[0].includes('vt-phase'), `voting opening is a same-singer glide (${t})`);
  t = await step('3-close', () => host.click('button[data-act=close]'));
  check(t.length === 1, 'closing voting animates');
  t = await step('5-break', () => host.click('button[data-act=intermission]'));
  check(t.length === 1 && t[0].includes('vt-swap'), 'intermission fades in');
  // A small change (someone checking in) must not animate
  const fan = await page(browser, { viewport: { width: 390, height: 844 } });
  const before = (await vt()).length;
  await host.uncheck('#joinToggle').catch(() => {}); await sleep(300);
  await host.click('button[data-tab=audience]').catch(() => {}); await sleep(300);
  await host.check('#joinToggle').catch(() => {}); await sleep(1500);
  check((await vt()).length === before, 'small updates on the same screen do not animate');
  await host.click('button[data-tab=live]'); await sleep(300);
  t = await step('6-end-break', () => host.click('button[data-act=preshow]'));
  check(t.length === 1 && t[0].includes('vt-swap'), 'ending the intermission fades back to the title page');
  host.on('dialog', (d) => d.accept());
  t = await step('7-finale', () => host.click('button[data-act=finale]'));
  check(t.length === 1 && t[0].includes('vt-snap'), 'the finale snaps in');
  t = await step('8-finale-next', () => host.click('button[data-act=fin-next]'));
  check(t.length === 1 && t[0].includes('vt-snap'), 'each finale slide snaps to the next');
  t = await step('9-finale-reveal', () => host.click('button[data-act=fin-next]'));
  check(t.length === 0, 'a reveal on the same slide pops in without redrawing the slide');
  check(await screen.evaluate(() => !document.documentElement.className.includes('vt-')), 'transition classes are cleaned up');
  await fan.close();
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
