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
    if (u.host === 'www.gstatic.com') return route.fulfill({ path: path.join(NM, 'firebase-web', path.basename(u.pathname)), contentType: 'text/javascript' });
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
const FEUD = `http://127.0.0.1:5055/brady-website/projects/family-feud/?emulator&fsPort=${FS_PORT}&authPort=${AUTH_PORT}`;
const check = (cond, msg) => { console.log(cond ? 'PASS' : 'FAIL', msg); if (!cond) process.exitCode = 1; };
// Christmas Family Feud survey: someone who already answered changes their answers; the organizer sees and deletes responses
(async () => {
  await mkUser(OWNER, 'host@example.com');
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const owner = await page(browser, { viewport: { width: 1280, height: 900 } });
  owner.on('dialog', (d) => d.accept());
  await owner.route('https://api.web3forms.com/**', (r) => r.abort()); // never email from a test
  await owner.goto(FEUD);
  await owner.waitForFunction(() => window.feudTestSignIn);
  await owner.evaluate(() => window.feudTestSignIn('host@example.com', 'password1')); await sleep(1000);
  await owner.evaluate(async () => {
    const sdk = 'https://www.gstatic.com/firebasejs/10.14.1'; // same as SDK in feud.js
    const { getApp } = await import(`${sdk}/firebase-app.js`);
    const f = await import(`${sdk}/firebase-firestore.js`);
    await f.setDoc(f.doc(f.getFirestore(getApp()), 'feud', 'config'), { open: true, questions: [{ id: 'q1', text: 'Name a Christmas movie.' }, { id: 'q2', text: 'Name a Christmas food.' }, { id: 'q3', text: 'Name a Christmas song.' }] });
  });

  // Someone answers
  const fan = await page(browser, { viewport: { width: 390, height: 844 } });
  fan.on('dialog', (d) => d.accept());
  await fan.route('https://api.web3forms.com/**', (r) => r.abort());
  await fan.goto(FEUD);
  await fan.waitForSelector('#questions input', { timeout: 10000 });
  await fan.check('input[name=group][value=student]');
  await fan.fill('#q-q1', 'Elf'); await fan.fill('#q-q2', 'Turkey');
  await fan.press('#q-q2', 'Enter'); await sleep(300);
  check(await fan.isVisible('#survey') && !(await fan.isVisible('#thanks')), 'Enter does not send the survey');
  await fan.click('#submit'); await sleep(1500);
  check(await fan.isVisible('#thanks') && await fan.isVisible('#editMine'), 'after sending, there is a "Change my answers" button');

  // ...and changes them
  await fan.click('#editMine'); await sleep(1200);
  check(await fan.isVisible('#survey') && !(await fan.isVisible('#thanks')), 'the survey opens again');
  check(await fan.inputValue('#q-q1') === 'Elf' && await fan.inputValue('#q-q2') === 'Turkey' && await fan.inputValue('#q-q3') === '', 'their answers are filled in');
  check(await fan.isChecked('input[name=group][value=student]'), 'their "describe you" ticks are filled in');
  check((await fan.textContent('#submit')).includes('Save changes') && await fan.isVisible('#cancelEdit'), 'the button says Save changes, with Cancel');
  await fan.screenshot({ path: `${OUT}/feud-01-edit.png`, fullPage: true });
  await fan.fill('#q-q1', 'Home Alone'); await fan.fill('#q-q2', ''); await fan.fill('#q-q3', 'Jingle Bells');
  await fan.click('#submit'); await sleep(1500);
  check(await fan.isVisible('#thanks') && /updated/.test(await fan.textContent('#notice')), 'saving goes back to the thank-you, saying it updated');
  await fan.click('#editMine'); await sleep(1200);
  check(await fan.inputValue('#q-q1') === 'Home Alone' && await fan.inputValue('#q-q2') === '' && await fan.inputValue('#q-q3') === 'Jingle Bells', 'the changes were saved (and a cleared answer is gone)');
  await fan.fill('#q-q1', 'Not this');
  await fan.click('#cancelEdit'); await sleep(500);
  check(await fan.isVisible('#thanks'), 'Cancel goes back to the thank-you');

  // The organizer sees it (marked edited) and can delete it
  await owner.reload(); await sleep(2500);
  await owner.click('button[data-tab=review]').catch(() => {}); await sleep(500);
  const card = await owner.textContent('#tab-review .responses').catch(() => '');
  check(/Recent responses/.test(card) && card.includes('Home Alone') && card.includes('Jingle Bells') && !card.includes('Not this'), 'Recent responses shows the latest answers');
  check(/edited/.test(card), 'it is marked edited');
  await owner.screenshot({ path: `${OUT}/feud-02-responses.png`, fullPage: true });
  await owner.click('#tab-review [data-act=del-response]'); await sleep(1500);
  check(!(await owner.$('#tab-review .responses')), 'Delete removes the response');

  // After a delete they can answer again: the button reopens a blank survey...
  await fan.click('#editMine'); await sleep(1200);
  check(/removed, so you can answer again/.test(await fan.textContent('#notice')) && await fan.isVisible('#survey'), 'after a delete, the button lets them answer again');
  check(await fan.inputValue('#q-q1') === '' && (await fan.textContent('#submit')).includes('Submit answers'), 'with a blank survey');
  await fan.fill('#q-q1', 'Elf'); await fan.click('#submit'); await sleep(1500);
  check(await fan.isVisible('#thanks'), 'and sending again works');
  await owner.reload(); await sleep(2500);
  check((await owner.textContent('#tab-review .responses')).includes('1 in all'), 'the organizer sees the new response');
  // ...and opening the page after a delete reopens the survey by itself
  await owner.click('#tab-review [data-act=del-response]'); await sleep(1500);
  await fan.reload(); await sleep(2500);
  check(await fan.isVisible('#survey') && /answer again/.test(await fan.textContent('#notice')), 'reloading after a delete reopens the survey');
  await browser.close();
})().catch((e) => { console.log('FAIL', e.message); process.exit(1); });
