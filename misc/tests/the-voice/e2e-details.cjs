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
// Host: a singer's Details window shows their answers ("Yes", not "yes") and lets the host change any of them
// Reads a singer's saved answers through the page's own Firebase connection (as the host)
const readDetails = (p, pid) => p.evaluate(async (pid) => {
  const sdk = 'https://www.gstatic.com/firebasejs/10.14.1'; // same as SDK in voice.js
  const { getApp } = await import(`${sdk}/firebase-app.js`);
  const f = await import(`${sdk}/firebase-firestore.js`);
  return (await f.getDoc(f.doc(f.getFirestore(getApp()), 'voiceSingers', pid))).data() || {};
}, pid);
(async () => {
  await mkUser(OWNER, 'host@example.com');
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const host = await page(browser, { viewport: { width: 1280, height: 900 } });
  host.on('dialog', (d) => d.accept());
  await signIn(host, 'host@example.com');
  await host.click('button[data-tab=singers]'); await sleep(300);
  await host.click('button[data-add=performers]');
  await host.fill('input[data-k=performers][data-i="0"][data-f=first]', 'Brady');
  await host.fill('input[data-k=performers][data-i="0"][data-f=last]', 'B');
  await host.fill('input[data-k=performers][data-i="0"][data-f=email]', 'brady.singer@example.com');
  await host.click('button[data-tab=judges]'); await sleep(300);
  for (let i = 0; i < 4; i++) {
    await host.fill(`input[data-k=judges][data-i="${i}"][data-f=name]`, `Judge ${i + 1}`);
    await host.fill(`input[data-k=judges][data-i="${i}"][data-f=email]`, `j${i + 1}@example.com`);
  }
  await host.click('#tab-judges [data-setup=save]'); await sleep(1000);
  check(/Saved/.test(await host.textContent('#tab-judges .save-status')), 'setup saved');
  await host.click('button[data-tab=singers]'); await sleep(300);
  const pid = await host.$eval('#tab-singers .photo-btn', (b) => b.dataset.photo);
  // Their sign-up answers, written the way the page writes them (the host may write any singer's details)
  await host.evaluate(async ({ pid }) => {
    const sdk = 'https://www.gstatic.com/firebasejs/10.14.1'; // same as SDK in voice.js
    const { getApp } = await import(`${sdk}/firebase-app.js`);
    const f = await import(`${sdk}/firebase-firestore.js`);
    await f.setDoc(f.doc(f.getFirestore(getApp()), 'voiceSingers', pid), { pid, uid: 'singer-uid', loginEmail: 'brady.singer@example.com', email: 'brady.singer@example.com',
      groupSize: '1 Person (solo)', first: 'Brady', last: 'B', pronouns: 'He/Him', hometown: 'Kelowna, BC', song: 'Chicken Fried', artist: 'Zac Brown Band',
      karafun: 'Yes, I would like to play the KaraFun version.', kfFound: 'yes', key: '0 (Original Key)', about: 'Hi', consentShare: true, consentRules: true,
      submittedAt: f.serverTimestamp(), updatedAt: f.serverTimestamp() });
  }, { pid });
  await sleep(1200);
  await sleep(1200);
  await host.click('#tab-singers [data-details]', { timeout: 10000 }); await sleep(600);
  const kfRow = await host.$$eval('.details-box .d-row', (rs) => rs.map((r) => [r.querySelector('dt').textContent, r.querySelector('dd').textContent.trim()]).find(([k]) => k === 'Song found on KaraFun'));
  check(kfRow?.[1] === 'Yes', `"Song found on KaraFun" says Yes (${kfRow?.[1]})`);
  await host.click('.details-box [data-d=edit]'); await sleep(300);
  check(!!(await host.$('.details-box [data-dk=studentNumber]')), 'editing shows blank answers too (student number)');
  await host.fill('.details-box [data-dk=song]', 'Toes');
  await host.fill('.details-box [data-dk=studentNumber]', '12345678');
  check(!(await host.$('.details-box select, .details-box datalist')), 'no dropdowns: choices are radio buttons');
  check(!(await host.isVisible('.details-box [data-row=captain]')) && !(await host.isVisible('.details-box [data-row=captainName]')), 'a solo singer has no team captain questions');
  await host.check('.details-box [data-dk=groupSize] input[value="2 People (duo)"]');
  check(await host.isVisible('.details-box [data-row=captain]') && !(await host.isVisible('.details-box [data-row=captainName]')), 'switching to a duo shows "Team captain?"');
  check((await host.$$('.details-box [data-dk=captain] input[type=radio]')).length === 2, 'Team captain shows its two choices as radio buttons');
  check(await host.isChecked('.details-box [data-dk=pronouns] input[value="He/Him"]'), 'the current answer is selected');
  await host.check('.details-box [data-dk=kfFound] input[value=no]');
  check((await host.$$('.details-box [data-dk=tempo] input[type=radio]')).length === 21, 'tempo is multiple choice, like the sign-up form');
  await host.check('.details-box [data-dk=tempo] input[value="+10%"]');
  const locked = await host.$$eval('.details-box .d-locked input', (bs) => bs.map((b) => [b.disabled, b.checked]));
  await (await host.$('.details-box .d-locked')).evaluate((el) => el.closest('.d-row').scrollIntoView({ block: 'center' }));
  await host.screenshot({ path: `${OUT}/det-02-agreements.png` });
  const agreed = await host.$$eval('.details-box .d-locked span', (els) => els.map((e) => e.getClientRects().length === 1 && e.getBoundingClientRect().height < 30));
  check(agreed.length === 2 && agreed.every(Boolean), '"Agreed" stays on one line');
  check(await host.$eval('.details-box', (b) => b.getBoundingClientRect().width) > 800, 'the Details window is wide on a computer');
  check(locked.length === 2 && locked.every(([dis, on]) => dis && on), 'the two agreements show as ticked checkboxes that can\'t be changed');
  check(!(await host.$('.details-box [data-dk=consentShare], .details-box [data-dk=consentRules]')), 'the agreements aren\'t part of what gets saved');
  await host.check('.details-box [data-dk=captain] input[value=No]');
  check(await host.isVisible('.details-box [data-row=captainName]'), 'answering No shows "Their team captain"');
  await host.fill('.details-box [data-dk=captainName]', 'Sam Lee');
  await host.fill('.details-box [data-dk=pronouns] .other-text', 'Any');
  await host.screenshot({ path: `${OUT}/det-01-edit.png` });
  await host.click('.details-box [data-d=save]'); await sleep(1200);
  const view = await host.textContent('.details-box .d-list');
  check(view.includes('Toes') && view.includes('12345678'), 'saved changes show in the window');
  const saved = await readDetails(host, pid);
  check(saved.song === 'Toes' && saved.studentNumber === '12345678' && saved.kfFound === 'no' && saved.consentShare === true && saved.consentRules === true, `changes are saved, agreements untouched (${saved.song}, ${saved.studentNumber}, ${saved.kfFound}, ${saved.consentShare})`);
  check(saved.tempo === '+10%', `the tempo choice is saved (${saved.tempo})`);
  check(saved.groupSize === '2 People (duo)' && saved.captain === 'No' && saved.captainName === 'Sam Lee' && saved.pronouns === 'Any', `radio answers are saved, typing in Other picks it (${saved.captain}, ${saved.captainName}, ${saved.pronouns})`);
  await host.click('.details-box [data-d=edit]'); await sleep(200);
  await host.check('.details-box [data-dk=groupSize] input[value="1 Person (solo)"]');
  check(!(await host.isVisible('.details-box [data-row=captain]')), 'switching back to solo hides the captain questions');
  await host.click('.details-box [data-d=save]'); await sleep(1200);
  const solo = await readDetails(host, pid);
  check(solo.groupSize === '1 Person (solo)' && solo.captain === '' && solo.captainName === '', `saving as solo clears the captain answers (${JSON.stringify([solo.captain, solo.captainName])})`);
  check(saved.artist === 'Zac Brown Band' && saved.uid === 'singer-uid', 'answers that weren\'t changed are kept');
  await host.click('.details-box [data-d=edit]'); await sleep(200);
  await host.fill('.details-box [data-dk=song]', 'Not this');
  await host.click('.details-box [data-d=cancel]'); await sleep(200);
  check((await readDetails(host, pid)).song === 'Toes', 'Cancel throws the edit away');
  await host.click('.details-box [data-d=close]');
  // The singer's own form: once agreed, the two agreements are locked for them too
  await mkUser('singer-uid', 'brady.singer@example.com');
  const singer = await page(browser, { viewport: { width: 900, height: 900 } });
  await signIn(singer, 'brady.singer@example.com'); await sleep(1500);
  await singer.click('[data-stab=details]', { timeout: 10000 }); await sleep(800);
  const boxes = await singer.$$eval('#sform input[name=consentShare], #sform input[name=consentRules]', (bs) => bs.map((b) => [b.disabled, b.checked]));
  check(boxes.length === 2 && boxes.every(([dis, on]) => dis && on), `the singer sees both agreements ticked and locked (${JSON.stringify(boxes)})`);
  check(/contact the hosts/.test(await singer.textContent('#sform [data-q=consentRules]')), 'it tells them to contact the hosts if they no longer agree');
  await (await singer.$('#sform [data-q=consentShare]')).scrollIntoViewIfNeeded();
  await singer.screenshot({ path: `${OUT}/det-03-singer-agreements.png` });
  await singer.click('#sSubmit'); await sleep(1500);
  const after = await readDetails(host, pid);
  check(after.consentShare === true && after.consentRules === true, 'saving their form keeps both agreements');
  await browser.close();
})().catch((e) => { console.log('FAIL', e.message); process.exit(1); });
