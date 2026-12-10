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
(async () => {
  await mkUser(OWNER, 'host@example.com');
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const host = await page(browser, { viewport: { width: 1280, height: 900 } });
  await signIn(host, 'host@example.com');
  await host.click('button[data-tab=setup]'); await sleep(300);
  await host.click('button[data-add=performers]');
  await host.fill('input[data-k=performers][data-i="0"][data-f=name]', 'Billy Bob');
  await host.fill('input[data-k=performers][data-i="0"][data-f=song]', 'Tequila');
  await host.click('button[data-add=performers]');
  await host.fill('input[data-k=performers][data-i="1"][data-f=name]', 'Maximilian Alexander Featherstonehaugh');
  await host.fill('input[data-k=performers][data-i="1"][data-f=song]', 'A very long song with lots of words in the title that just keeps going and going');
  await host.fill('input[data-k=performers][data-i="1"][data-f=artist]', 'Someone Featuring Someone Else and Another Person Too');
  await host.fill('input[data-k=performers][data-i="1"][data-f=hometown]', 'Llanfairpwllgwyngyll, Wales, United Kingdom');
  for (let i = 0; i < 4; i++) {
    await host.fill(`input[data-k=judges][data-i="${i}"][data-f=name]`, ['Maya', 'Theo', 'Sam', 'Riley'][i]);
    await host.fill(`input[data-k=judges][data-i="${i}"][data-f=email]`, `judge${i + 1}@example.com`);
  }
  await host.click('#saveSetup'); await sleep(800);
  await host.click('button[data-tab=audience]'); await sleep(500);
  await host.check('#joinToggle'); await sleep(800);
  for (const [w, h, tag] of [[1600, 900, '169'], [1440, 1080, '43']]) {
    const screen = await page(browser, { viewport: { width: w, height: h } });
    await signIn(screen, 'host@example.com', '&screen'); await sleep(2000);
    await screen.click('#soundNote').catch(() => {}); await sleep(300);
    await screen.screenshot({ path: `${OUT}/s-pre-on-${tag}.png` });
    check(!(await screen.$('.brandmark-logo')), `no corner logo before the show (${tag})`);
    await host.uncheck('#joinToggle'); await sleep(1500);
    await screen.screenshot({ path: `${OUT}/s-pre-off-${tag}.png` });
    await host.check('#joinToggle'); await sleep(800);
    if (tag === '169') {
      await host.click('button[data-tab=live]'); await sleep(400);
      await host.click('button[data-act=start]'); await sleep(1500);
      await screen.screenshot({ path: `${OUT}/s-slide-${tag}.png` });
      check(!!(await screen.$('.brandmark-logo')), 'corner logo shows while a singer is on stage');
      await host.click('button[data-act=start]'); await sleep(1500);
      await screen.screenshot({ path: `${OUT}/s-slide-long-${tag}.png` });
      const ov = await screen.evaluate(() => { const i = document.querySelector('.slide-info'), b = i.closest('.slide-body'); const r = i.getBoundingClientRect(), rb = b.getBoundingClientRect();
        return { fit: i.style.getPropertyValue('--fit'), inside: r.right <= innerWidth && r.bottom <= rb.bottom + 1 && r.top >= rb.top - 1 }; });
      check(ov.inside, `long singer details fit on screen (text scaled to ${ov.fit})`);

      await host.click('button[data-act=preshow]'); await sleep(800);
      await host.click('button[data-tab=audience]'); await sleep(400);
    }
    await screen.close();
  }
  // welcome page (signed out), desktop and phone: real logos, footer at the bottom of the window
  for (const [vp, tag] of [[{ viewport: { width: 1440, height: 900 } }, 'desktop'], [{ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, 'phone']]) {
    const w = await page(browser, vp);
    await w.goto(URL0); await sleep(1500);
    await w.screenshot({ path: `${OUT}/s-welcome-${tag}.png` });
    check(!!(await w.$('#welcome .hero-logo img')) && !!(await w.$('#welcome .presents-logo img')), `welcome page shows the logos (${tag})`);
    // Short page: the footer is pinned to the bottom of the window. Long page: it's the last thing on the page.
    const gap = await w.evaluate(() => Math.max(innerHeight, document.documentElement.scrollHeight) - (document.querySelector('.wrap > footer').getBoundingClientRect().bottom + scrollY));
    check(gap >= -1 && gap < 60, `footer sits at the bottom (${tag}, ${Math.round(gap)}px below it)`);
    await w.close();
  }
  // signed-out big screen
  const so = await page(browser, { viewport: { width: 1600, height: 900 } });
  await so.goto(URL0 + '&screen'); await sleep(2000);
  await so.screenshot({ path: `${OUT}/s-signin.png` });
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
