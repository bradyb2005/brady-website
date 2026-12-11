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
// Setup > Load test data, then Put my setup back
(async () => {
  await mkUser(OWNER, 'host@example.com');
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const host = await page(browser, { viewport: { width: 1280, height: 900 } });
  host.on('dialog', (d) => d.accept());
  await signIn(host, 'host@example.com');
  await host.click('button[data-tab=singers]'); await sleep(300);
  await host.click('button[data-add=performers]');
  await host.fill('input[data-k=performers][data-i="0"][data-f=first]', 'My');
  await host.fill('input[data-k=performers][data-i="0"][data-f=last]', 'Real Singer');
  await host.click('button[data-tab=judges]'); await sleep(300);
  for (let i = 0; i < 4; i++) {
    await host.fill(`input[data-k=judges][data-i="${i}"][data-f=name]`, ['Ana', 'Bo', 'Cy', 'Di'][i]);
    await host.fill(`input[data-k=judges][data-i="${i}"][data-f=email]`, `real${i + 1}@example.com`);
  }
  await host.click('#tab-judges [data-setup=save]'); await sleep(800);

  await host.click('button[data-tab=setup]'); await sleep(300);
  await host.click('#loadTest');
  await host.waitForFunction(() => /Test data loaded|Couldn't load/.test(document.body.textContent), null, { timeout: 30000 }); await sleep(800); // done loading, not a fixed wait
  const st = await host.textContent('#tab-setup .save-status');
  check(/Test data loaded/.test(st), `test data loads (${st})`);
  await host.click('button[data-tab=results]'); await sleep(800);
  const rows = await host.$$('#tab-results tbody tr');
  check(rows.length === 10, `results show the 10 test singers who already sang (${rows.length})`);
  const firstFinal = await host.textContent('#tab-results tbody tr td.num.strong');
  check(/^\d+\.\d\d$/.test(firstFinal.trim()), `they have full scores (${firstFinal.trim()})`);
  await host.screenshot({ path: `${OUT}/td-01-results.png`, fullPage: true });
  await host.click('button[data-tab=singers]'); await sleep(1000);
  const det = await host.$$('#tab-singers [data-details]');
  check(det.length === 32, `all 32 test singers have filled-in details to open (${det.length})`);
  await det[4].click(); await sleep(600);
  check(/Dreams/.test(await host.textContent('.details-box')), "singer 5's details open, with their song");
  await host.keyboard.press('Escape'); await sleep(300);
  await host.click('button[data-tab=setup]'); await sleep(500);
  check((await host.$$('#tab-setup [data-k=sponsors]')).length === 4 && (await host.$$('#tab-setup [data-k=thanks][data-f=what]')).length === 3, '4 sponsors and 3 special thanks in Pre-show slides');
  await host.click('button[data-tab=audience]'); await sleep(600);
  check((await host.textContent('#tab-audience')).includes('Test fan 24'), '24 test fans are checked in');
  await host.click('button[data-tab=live]'); await sleep(500);
  check((await host.textContent('#liveNow')).includes('Test data'), 'Live tab says test data is loaded');
  check((await host.textContent('#liveOrder')).includes('Singer 10'), 'running order has the test singers');
  await host.click('button[data-act=mode-show]'); await sleep(800);
  await host.click('button[data-act=finale]'); await sleep(1000);
  check(/Results finale/.test(await host.textContent('#liveNow')), 'the finale can be practised with test data');
  await host.click('button[data-act=preshow]'); await sleep(600);

  await host.click('button[data-tab=setup]'); await sleep(500);
  await host.screenshot({ path: `${OUT}/td-02-setup.png`, fullPage: true });
  await host.click('#restoreSetup'); await sleep(4000);
  check(/setup is back/.test(await host.textContent('#tab-setup .save-status')), 'setup restored');
  check(await host.inputValue('input[data-k=performers][data-i="0"][data-f=first]') === 'My'
    && await host.inputValue('input[data-k=performers][data-i="0"][data-f=last]') === 'Real Singer', 'my own singer is back');
  check(await host.inputValue('input[data-k=judges][data-i="0"][data-f=email]') === 'real1@example.com', 'my own judges are back');
  check(!(await host.$('#restoreSetup')), 'no restore button once restored');
  check(!(await host.$$eval('#tab-setup input[data-k=sponsors]', (els) => els.some((e) => e.value === 'Northside Pizza'))), 'test sponsors are gone');
  await host.click('button[data-tab=audience]'); await sleep(500);
  check(!(await host.textContent('#tab-audience')).includes('Test fan'), 'test fans are gone');
  await host.click('button[data-tab=results]'); await sleep(500);
  check((await host.$$('#tab-results tbody tr')).length === 0, 'test scores are gone');
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
