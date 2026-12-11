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

(async () => {
  await mkUser(OWNER, 'host@example.com');
  for (const n of [1, 2, 3]) await mkUser(`fan${n}`, `fan${n}@example.com`);
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
  const host = await page(browser, { viewport: { width: 1280, height: 900 } });
  await signIn(host, 'host@example.com', '&fast'); // fast: a new code every 12s, the old one works for 6s
  await host.click('button[data-tab=audience]'); await sleep(400);
  // Before check-in opens, the audience only sees a countdown to the show
  const early = await page(browser, phone);
  await signIn(early, 'fan3@example.com'); await sleep(1500);
  check(await early.isVisible('#waitRoom') && !(await early.isVisible('#join')), 'before check-in opens: no check-in form, just the waiting screen');
  check(/The show hasn't started yet|The show starts in|starting shortly/.test(await early.textContent('#waitRoom')), 'it says when the show starts');
  await host.check('#joinToggle'); await sleep(1500);
  check(await early.isVisible('#join') && !(await early.isVisible('#waitRoom')), 'once the host opens check-in, the form appears');
  await early.close();
  // big screen open too: both must not double-rotate
  const screen = await page(browser, { viewport: { width: 1600, height: 900 } });
  await signIn(screen, 'host@example.com', '&screen&fast'); await sleep(1000);
  const codeA = (await host.textContent('#audTop .code')).trim();
  check((await screen.textContent('#screen')).includes(codeA), `screen shows code ${codeA}`);
  check(/New code in \d+s/.test(await host.textContent('#audTop')), 'host sees countdown to next code');
  // force a fresh minute so timing is predictable
  await host.click('#newCode'); await sleep(1000);
  const codeB = (await host.textContent('#audTop .code')).trim();
  check(codeB !== codeA, `"New code now" changed it (${codeA} -> ${codeB})`);
  const t0 = Date.now();
  let codeC = codeB;
  while (codeC === codeB && Date.now() - t0 < 20000) { await sleep(500); codeC = (await host.textContent('#audTop .code')).trim(); }
  const took = Math.round((Date.now() - t0) / 1000);
  check(codeC !== codeB && took >= 11 && took <= 14, `code changed on its own after ~12s (60s in a real show) (${took}s): ${codeB} -> ${codeC}`);
  await sleep(1500);
  check((await screen.textContent('#screen')).includes(codeC), 'big screen shows the new code');
  check((await host.textContent('#audTop .code')).trim() === codeC, 'only rotated once (host and screen both open)');
  // someone typing the old code a few seconds late still gets in
  const fan1 = await page(browser, phone); await signIn(fan1, 'fan1@example.com');
  await fan1.fill('#joinName', 'Late Typer'); await fan1.fill('#joinCode', codeB); await fan1.click('#joinBtn'); await sleep(1000);
  check(await fan1.isVisible('#audience'), 'old code still works for a while (30s in a real show)');
  // a leaked old code after the grace period does not
  await sleep(6500);
  const fan2 = await page(browser, phone); await signIn(fan2, 'fan2@example.com');
  await fan2.fill('#joinName', 'Friend At Home'); await fan2.fill('#joinCode', codeB); await fan2.click('#joinBtn'); await sleep(1000);
  check(!(await fan2.isVisible('#audience')) && (await fan2.textContent('#notice')).includes('changes every minute'), 'leaked old code refused after that');
  const cur = (await host.textContent('#audTop .code')).trim();
  await fan2.fill('#joinCode', cur); await fan2.click('#joinBtn'); await sleep(1000);
  check(await fan2.isVisible('#audience'), 'current code works');
  check(await fan1.isVisible('#audience'), 'people already checked in stay in');
  await screen.screenshot({ path: `${OUT}/15-screen-rotating.png` });
  await host.screenshot({ path: `${OUT}/16-host-audience-rotating.png` });
  // turning rotation off stops it
  await host.uncheck('#rotateToggle'); await sleep(800);
  check(!(await host.textContent('#audTop')).includes('New code in'), 'rotation can be turned off');
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
