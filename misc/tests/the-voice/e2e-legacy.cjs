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
  const { initializeTestEnvironment } = await import('@firebase/rules-unit-testing');
  const { doc, setDoc } = await import('firebase/firestore');
  const env = await initializeTestEnvironment({ projectId: 'bradywebsite-fdb45', firestore: { host: '127.0.0.1', port: 8080 } });
  // Judges as they were saved before photos existed: no id
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), 'voice/config'), {
    performers: [{ id: 'p1', name: 'Billy Bob', song: 'Tequila' }],
    judges: [{ name: 'Brady Bracken', email: 'judge1@example.com', weight: 1 }, { name: 'Shael Narayan', email: 'judge2@example.com', weight: 1 }],
    judgeEmails: ['judge1@example.com', 'judge2@example.com'], audienceWeight: 1, joinOpen: false,
  }));
  await mkUser(OWNER, 'host@example.com');
  await mkUser('judge1', 'judge1@example.com');
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const host = await page(browser, { viewport: { width: 1280, height: 900 } });
  await signIn(host, 'host@example.com');
  await host.click('button[data-tab=setup]'); await sleep(500);
  const [chooser] = await Promise.all([host.waitForEvent('filechooser'), host.locator('.edit-list.judges .photo-btn').first().click()]);
  await chooser.setFiles(path.join(__dirname, 'fixtures/judge.jpg'));
  await host.waitForSelector('.crop-modal [data-crop=save]'); await host.click('.crop-modal [data-crop=save]');
  await sleep(3000);
  check(!!(await host.$('.edit-list.judges li:first-child .photo-btn img')), 'photo shows next to the older judge right after upload');
  await host.reload(); await sleep(2500);
  await host.click('button[data-tab=setup]'); await sleep(800);
  check(!!(await host.$('.edit-list.judges li:first-child .photo-btn img')), 'still there after a reload');
  check(!(await host.$('.edit-list.judges li:nth-child(2) .photo-btn img')), 'the other judge has no photo');
  await host.click('#saveSetup'); await sleep(1200);
  await host.reload(); await sleep(2500);
  await host.click('button[data-tab=setup]'); await sleep(800);
  check(!!(await host.$('.edit-list.judges li:first-child .photo-btn img')), 'still there after Save setup and a reload');
  await host.screenshot({ path: `${OUT}/20-legacy-judge-photo.png` });
  const j1 = await page(browser, { viewport: { width: 390, height: 844 } });
  await signIn(j1, 'judge1@example.com'); await sleep(1500);
  check(!!(await j1.$('#judgeHello img.avatar')), 'the judge sees their own photo in the greeting');
  await browser.close();
  await env.cleanup();
})().catch((e) => { console.error(e); process.exit(1); });
