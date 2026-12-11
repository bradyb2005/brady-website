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
// Reads a singer's saved answers through the page's own Firebase connection (as the host)
const readDetails = (p, pid) => p.evaluate(async (pid) => {
  const sdk = 'https://www.gstatic.com/firebasejs/10.14.1'; // same as SDK in voice.js
  const { getApp } = await import(`${sdk}/firebase-app.js`);
  const f = await import(`${sdk}/firebase-firestore.js`);
  return (await f.getDoc(f.doc(f.getFirestore(getApp()), 'voiceSingers', pid))).data() || {};
}, pid);
const sdkDo = (p, fn, arg) => p.evaluate(async ({ fn, arg }) => {
  const sdk = 'https://www.gstatic.com/firebasejs/10.14.1';
  const { getApp } = await import(`${sdk}/firebase-app.js`);
  const f = await import(`${sdk}/firebase-firestore.js`);
  const db = f.getFirestore(getApp());
  return new Function('f', 'db', 'arg', `return (async () => { ${fn} })()`)(f, db, arg);
}, { fn, arg });
const lineup = (p) => sdkDo(p, "return (await f.getDoc(f.doc(db, 'voice', 'config'))).data().performers[0];");
// Changes to a singer's details: the lineup follows them, notices go both ways, the warning, and the hosts' lock date
(async () => {
  await mkUser(OWNER, 'host@example.com');
  await mkUser('singer-uid', 'brady.singer@example.com');
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const host = await page(browser, { viewport: { width: 1280, height: 900 } });
  host.on('dialog', (d) => d.accept());
  await host.route('https://api.web3forms.com/**', (r) => r.abort());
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
  await host.click('#tab-judges [data-setup=save]'); await sleep(1200);
  await host.click('button[data-tab=singers]'); await sleep(300);
  const pid = await host.$eval('#tab-singers .photo-btn', (b) => b.dataset.photo);

  // 1. The singer's answers fill in the lineup by themselves
  await sdkDo(host, `await f.setDoc(f.doc(db, 'voiceSingers', arg), { pid: arg, uid: 'singer-uid', loginEmail: 'brady.singer@example.com', email: 'brady.singer@example.com',
    groupSize: '1 Person (solo)', first: 'Brady', last: 'Bracken', pronouns: 'He/Him', hometown: 'Kelowna, BC', studentNumber: '12345678', song: 'Chicken Fried', artist: 'Zac Brown Band',
    karafun: 'Yes, I would like to play the KaraFun version.', kfFound: 'yes', key: '0 (Original Key)', tempo: '', about: 'Hi', timing: "I don't care", instagram: '',
    consentShare: true, consentRules: true, photos: 0, submittedAt: f.serverTimestamp(), updatedAt: f.serverTimestamp() });`, pid);
  // the form needs a photo before it saves
  await sdkDo(host, "await f.setDoc(f.doc(db, 'voiceSingerPhotos', arg + '-1'), { data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', updatedAt: f.serverTimestamp() });", pid);
  await sleep(2000);
  let row = await lineup(host);
  check(row.name === 'Brady Bracken' && row.song === 'Chicken Fried' && row.artist === 'Zac Brown Band' && row.hometown === 'Kelowna, BC', `the lineup fills in from their answers (${row.name}, ${row.song}, ${row.hometown})`);
  check(await host.inputValue('input[data-k=performers][data-i="0"][data-f=song]') === 'Chicken Fried', 'the Performers list shows it too');
  await host.click('#tab-singers [data-details]'); await sleep(600);
  check(!(await host.$('.details-box [data-d=fill]')), 'no "Use their name, song and hometown" button any more');

  // 2. A host changes their song: the lineup follows, and the singer gets a notice
  await host.click('.details-box [data-d=edit]'); await sleep(300);
  await host.fill('.details-box [data-dk=song]', 'Toes');
  await host.click('.details-box [data-d=save]'); await sleep(2000);
  await host.click('.details-box [data-d=close]'); await sleep(300);
  row = await lineup(host);
  check(row.song === 'Toes', `a host's change reaches the lineup (${row.song})`);

  // ...and a change in the Performers list reaches their details
  await host.fill('input[data-k=performers][data-i="0"][data-f=hometown]', 'Vernon, BC');
  await host.click('#tab-singers [data-setup=save]'); await sleep(2000);
  const det = await sdkDo(host, "return (await f.getDoc(f.doc(db, 'voiceSingers', arg))).data();", pid);
  check(det.hometown === 'Vernon, BC', `a Performers-list change reaches their details (${det.hometown})`);

  const singer = await page(browser, { viewport: { width: 900, height: 900 } });
  singer.on('dialog', (d) => d.accept());
  await singer.route('https://api.web3forms.com/**', (r) => r.abort());
  await signIn(singer, 'brady.singer@example.com'); await sleep(2000);
  const banner = await singer.textContent('#singerNotes').catch(() => '');
  check(await singer.isVisible('#singerNotes') && /updated your details/.test(banner) && /Song/.test(banner) && /Hometown|Where are you from/.test(banner), `the singer sees what the hosts changed (${banner.replace(/\s+/g, ' ').trim().slice(0, 120)})`);
  await singer.screenshot({ path: `${OUT}/chg-01-banner.png` });
  await singer.click('#singerNotes [data-note=view]'); await sleep(1200);
  check(await singer.isVisible('#sform') && !!(await singer.$('#sform [data-q=song].changed')), 'View details opens their form with the song highlighted');
  check(!(await singer.isVisible('#singerNotes')), 'and the banner goes away');
  await singer.screenshot({ path: `${OUT}/chg-02-highlight.png` });
  const warn = await singer.textContent('#sform .change-warn');
  check(/⚠️/.test(warn) && /WARNING:/.test(warn) && /must be approved by the SUO Karaoke Club beforehand/.test(warn), 'editing shows the WARNING');

  // 3. The singer changes something: the hosts see it (and the lineup follows)
  await singer.fill('#sform input[name=artist]', 'Zac Brown');
  await singer.click('#sSubmit'); await sleep(2500);
  await host.click('button[data-tab=singers]'); await sleep(800);
  check((await host.textContent('#changeCount')).includes('1'), `the Performers tab shows a 🔔 count (${await host.textContent('#changeCount')})`);
  const card = await host.textContent('#tab-singers .changes-card').catch(() => '');
  check(/Brady Bracken/.test(card) && /changed Original artist\s/.test(card) && !/Tempo/.test(card), `the hosts see who changed what (${card.replace(/\s+/g, ' ').trim().slice(0, 100)})`);
  row = await lineup(host);
  check(row.artist === 'Zac Brown', `the singer's change reaches the lineup (${row.artist})`);
  await host.screenshot({ path: `${OUT}/chg-03-host.png` });
  await host.click('#tab-singers [data-note-dismiss]'); await sleep(1200);
  check(!(await host.$('#tab-singers .changes-card')) && !(await host.textContent('#changeCount')), 'Dismiss clears it');

  // 4. The lock date
  const past = new Date(Date.now() - 3600000), local = new Date(past - past.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  await host.fill('#singerLock', local);
  await host.click('#tab-singers [data-lock=save]'); await sleep(1500);
  check(/Locked since/.test(await host.textContent('#tab-singers .lock-row')), 'the host sets a lock date');
  const parts = await host.$$eval('#tab-singers .lock-row > label, #tab-singers .lock-row input, #tab-singers .lock-row [data-lock=save]', (els) => els.map((e) => { const r = e.getBoundingClientRect(); return r.top + r.height / 2; }));
  check(parts.length === 3 && Math.max(...parts) - Math.min(...parts) < 8, `the label, date and Save date sit on one line (${parts.map(Math.round)})`);
  await (await host.$('#tab-singers .lock-row')).screenshot({ path: `${OUT}/chg-05-lock-row.png` });
  await singer.reload(); await sleep(2500);
  await singer.click('[data-stab=details]'); await sleep(1000);
  check(/Changes are closed/.test(await singer.textContent('#sform .change-warn')), 'after it, the singer sees changes are closed');
  check(await singer.isHidden('#sSubmit') && await singer.isDisabled('#sform input[name=song]'), 'and their answers are view-only');
  await singer.screenshot({ path: `${OUT}/chg-04-locked.png` });
  await host.click('#tab-singers [data-lock=clear]'); await sleep(1500);
  await singer.reload(); await sleep(2500);
  await singer.click('[data-stab=details]'); await sleep(1000);
  check(await singer.isVisible('#sSubmit') && !(await singer.isDisabled('#sform input[name=song]')), 'No deadline opens it again');
  // 5. Show date and time: a countdown before the show, "starting shortly" once it's past
  const setShow = async (ms) => {
    await host.click('button[data-tab=setup]'); await sleep(300);
    await host.fill('#tab-setup [data-k=showAt]', new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16));
    await host.click('#tab-setup [data-setup=save]'); await sleep(1500);
  };
  await setShow(Date.now() + 2 * 3600000 + 120000);
  await singer.click('[data-stab=vote]'); await sleep(1500);
  check((await singer.textContent('[data-stab=vote]')).trim() === 'Live', 'the singer\'s first tab is called Live');
  const wait1 = await singer.textContent('#stage');
  check(/The show starts in 2h \d\dm \d\ds/.test(wait1) && /📅/.test(wait1), `the singer sees a countdown to the show (${wait1.replace(/\s+/g, ' ').trim().slice(0, 140)})`);
  check(/You're singing (tonight|today|tomorrow|tomorrow night|on \w+)/.test(wait1), 'and when they\'re singing');
  const t1 = await singer.textContent('[data-show-cd]'); await sleep(2200);
  check(t1 !== await singer.textContent('[data-show-cd]'), 'the countdown ticks');
  await singer.screenshot({ path: `${OUT}/chg-06-countdown.png` });
  await setShow(Date.now() - 60000);
  await sleep(1500);
  check(/The show will be starting shortly!/.test(await singer.textContent('#stage')), 'once the time has passed: starting shortly');
  await browser.close();
})().catch((e) => { console.log('FAIL', e.message); process.exit(1); });
