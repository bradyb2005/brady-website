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
// Smooth phase changes: each new phase fades/glides in, small updates don't animate.
// Frames from the middle of each transition are saved as shots/t-*.png to look at.
(async () => {
  await mkUser(OWNER, 'host@example.com');
  await mkUser('fan-t1', 'fan@example.com');
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const host = await page(browser, { viewport: { width: 1280, height: 900 } });
  await signIn(host, 'host@example.com');
  // Singers and judges from Setup's test data (the Performers and Judges tabs are tested elsewhere)
  host.on('dialog', (d) => d.accept());
  await host.click('button[data-tab=setup]'); await sleep(300);
  await host.click('#loadTest');
  await host.waitForFunction(() => /Test data loaded|Couldn't load/.test(document.body.textContent), null, { timeout: 30000 }); await sleep(800); // done loading, not a fixed wait
  console.log('INFO test data loaded');
  // (no "back to welcome" click here: that button is on the Live tab, so it sat through a 30s timeout and never clicked)
  await host.click('button[data-tab=audience]'); await sleep(500);
  await host.check('#joinToggle'); await sleep(800);
  await host.click('button[data-tab=live]'); await sleep(400);

  const screen = await page(browser, { viewport: { width: 1600, height: 900 } });
  // Count the transitions the page starts
  await screen.addInitScript(() => {
    window.__vt = [];
    const orig = document.startViewTransition?.bind(document);
    window.__names = [];
    const nameOf = (sel) => { const e = document.querySelector(sel); return e ? getComputedStyle(e).viewTransitionName : ''; };
    if (orig) document.startViewTransition = (cb) => { window.__vt.push(document.documentElement.className);
      return orig(async () => { await cb(); window.__names.push([nameOf('#screen .jin-head'), nameOf('#screen .jin .slide-foot')]); }); };
  });
  await signIn(screen, 'host@example.com', '&screen'); await sleep(800);
  await screen.click('#soundNote', { timeout: 2000 }).catch(() => {}); await sleep(500); // (without a timeout this sat 30s when there was no sound note)
  console.log('INFO big screen ready');
  check(await screen.evaluate(() => typeof document.startViewTransition === 'function'), 'browser supports smooth transitions');
  const vt = () => screen.evaluate(() => window.__vt.slice());
  const step = async (label, act) => {
    const before = (await vt()).length;
    await act();
    // Mid-transition screenshots only when asked for (SHOTS=1 ./run.sh e2e-transitions.cjs): they're slow
    if (process.env.SHOTS) for (const ms of [120, 380]) { await sleep(ms === 120 ? 120 : 260); await screen.screenshot({ path: `${OUT}/t-${label}-${ms}.png` }); }
    // Done once the transition has started and finished (its class is taken off the page), not after a fixed 1.8s
    await screen.waitForFunction((n) => window.__vt.length > n && !/\bvt-/.test(document.documentElement.className), before, { timeout: 3000 }).catch(() => {});
    await sleep(300); // anything that would start a second transition shows up in this time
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
  await host.click('button[data-tab=audience]'); await sleep(300);
  await host.click('#newCode'); await sleep(1500); // a new venue code: only the code on the screen changes
  check((await vt()).length === before, 'small updates on the same screen do not animate');
  await host.click('button[data-tab=live]'); await sleep(300);
  t = await step('6-end-break', () => host.click('button[data-act=clear]'));
  check(t.length === 1 && t[0].includes('vt-swap'), 'ending the intermission fades in');
  const between = await screen.textContent('#screen');
  check(!!(await screen.$('#screen .between .screen-logo')) && /Next up/i.test(between) && !(await screen.$('#screen .cycle-mode')), `mid-show, a cleared stage shows the logo and who's next, not the pre-show slides (${between.replace(/\s+/g, ' ').trim().slice(0, 60)})`);
  check(!!(await screen.$('#screen .between .presents-logo')), 'it is the welcome slide, with "presents…"');
  t = await step('6-slides', () => host.click('button[data-act=mode-preshow]'));
  check(t.length === 1 && !!(await screen.$('#screen .cycle-mode')), 'the Pre-show switch brings the slides back');
  t = await step('6-show', () => host.click('button[data-act=mode-show]'));
  check(t.length === 1 && !!(await screen.$('#screen .between')), 'the Show switch goes back to the logo and who\'s next');
  // Introducing the judges: intro → judge 1 fades the whole slide; judge → judge keeps the heading and footer still
  t = await step('6a-judges', () => host.click('button[data-act=judges]'));
  check(t.length === 1, 'the judges intro fades in');
  t = await step('6b-judge1', () => host.click('button[data-act=judges-next]'));
  check(t.length === 1 && t[0].includes('vt-swap'), `intro to the first judge fades the whole slide (${t})`);
  const before2 = (await vt()).length;
  await host.click('button[data-act=judges-next]');
  await screen.waitForFunction((n) => window.__vt.length > n && !/\bvt-/.test(document.documentElement.className), before2, { timeout: 3000 }).catch(() => {});
  await sleep(300);
  t = (await vt()).slice(before2);
  check(t.length === 1 && t[0].includes('vt-judges'), `judge to judge uses the steady transition (${t})`);
  const [head, foot] = await screen.evaluate(() => window.__names.at(-1));
  check(head === 'jin-head' && foot === 'jin-foot', `heading and footer are held out of the fade (${head}, ${foot})`);
  await screen.screenshot({ path: `${OUT}/t-6c-judge2.png` });
  t = await step('6d-judge-back', () => host.click('button[data-act=judges-back]'));
  check(t.length === 1 && t[0].includes('vt-judges'), 'going back a judge is steady too');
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
