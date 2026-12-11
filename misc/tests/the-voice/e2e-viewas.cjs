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
// Host: "View as" Audience / Judge / Singer, without saving anything
(async () => {
  await mkUser(OWNER, 'host@example.com');
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const host = await page(browser, { viewport: { width: 1280, height: 900 } });
  host.on('dialog', (d) => d.accept());
  await signIn(host, 'host@example.com');
  check(await host.isVisible('#viewAs'), 'the host sees the View as picker');
  check(!(await host.isVisible('#who')), 'it replaces the Host badge');
  const narrow = async () => (await host.$eval('#viewAs', (e) => e.getBoundingClientRect().width));
  await host.click('button[data-tab=setup]'); await sleep(300);
  await host.click('#loadTest');
  await host.waitForFunction(() => /Test data loaded|Couldn't load/.test(document.body.textContent), null, { timeout: 30000 }); await sleep(800); // done loading, not a fixed wait
  check(await narrow() < 110, `the picker is only as wide as "Host" (${Math.round(await narrow())}px)`);
  const opts = await host.$$eval('#viewAs option', (os) => os.map((o) => o.value));
  check(opts[0] === '' && opts.includes('audience') && opts.some((v) => v.startsWith('judge:')) && opts.some((v) => v.startsWith('singer:')), `picker lists host, audience, judges and singers (${opts.length})`);

  // Audience, while a song is being voted on
  await host.click('button[data-tab=live]'); await sleep(400);
  const votesBefore = await host.evaluate(() => document.querySelector('#tab-results')?.textContent.length);
  await host.selectOption('#viewAs', 'audience'); await sleep(500);
  check(await host.isVisible('#audience') && !(await host.isVisible('#host')), 'Audience view shows the voting stage, hides the host tabs');
  check(await host.isVisible('#viewBanner'), 'a banner says it is a preview');
  await host.screenshot({ path: `${OUT}/va-01-audience.png`, fullPage: true });
  const vote = await host.$('#stage button[data-vote="7"]');
  if (vote) {
    await vote.click(); await sleep(400);
    check(/You gave <b>7<\/b>|You gave 7/.test(await host.innerHTML('#stage')), 'a preview vote shows on screen');
  }

  // Judge
  const judgeOpt = opts.find((v) => v.startsWith('judge:'));
  await host.selectOption('#viewAs', judgeOpt); await sleep(600);
  check(await host.isVisible('#judge') && !(await host.isVisible('#audience')), 'Judge view shows the scoring cards');
  const jw = await narrow();
  check(jw > 110 && jw < 400, `the picker grows to fit a judge's name (${Math.round(jw)}px)`);
  const cards = await host.$$('#judgeList .jcard');
  check(cards.length > 0, `the judge sees the singers who sang (${cards.length})`);
  await host.screenshot({ path: `${OUT}/va-02-judge.png`, fullPage: true });
  if (cards.length) {
    const inp = await cards[0].$('.jscore-input');
    if (!(await inp.isDisabled())) {
      await inp.fill('3.5'); await sleep(300);
      check((await cards[0].textContent()).includes('Preview: not saved'), 'a preview score is not saved');
    }
  }

  // Singer
  const singerOpt = opts.find((v) => v.startsWith('singer:'));
  await host.selectOption('#viewAs', singerOpt); await sleep(600);
  check(await host.isVisible('#audience') && /singing tonight|You're on|Voting|Now performing|Vote now|coming up|Nice job/i.test(await host.textContent('#stage')), 'Singer view shows the singer stage');
  await host.screenshot({ path: `${OUT}/va-03-singer.png`, fullPage: true });

  // Back to host
  await host.click('#viewBack'); await sleep(500);
  check(await host.isVisible('#host') && !(await host.isVisible('#viewBanner')), 'Back to host restores the dashboard');
  check(await host.inputValue('#viewAs') === '', 'picker is back on Host');

  // Nobody else sees the picker
  await mkUser('fan-va', 'fan.va@example.com');
  const fan = await page(browser, { viewport: { width: 390, height: 800 } });
  await signIn(fan, 'fan.va@example.com');
  check(!(await fan.isVisible('#viewAs')) && await fan.isVisible('#who'), 'an audience member has no picker');
  await browser.close();
})().catch((e) => { console.log('FAIL', e.message); process.exitCode = 1; });
