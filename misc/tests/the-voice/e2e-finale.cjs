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
// The results finale: no scores anywhere in the room, and the host reveals one thing per click.
const NAMES = ['Ava Stone', 'Ben Hart', 'Cleo Park', 'Dev Patel', 'Ella Ruiz', 'Finn Walsh', 'Gia Lam', 'Hugo Brandt', 'Iris Moon', 'Jack Doyle', 'Kai Ito', 'Luna Reyes'];
const SCORES = [5, 9, 3, 8, 6, 10, 2, 7, 4, 9.5, 1, 8.5]; // so: 1st Finn, 2nd Jack, 3rd Ben; top 5 adds Dev and Luna
const ids = NAMES.map((_, i) => `p${String(i + 1).padStart(2, '0')}`);
(async () => {
  await mkUser(OWNER, 'host@example.com');
  await mkUser('fan1', 'fan@example.com');
  const { initializeTestEnvironment } = await import('@firebase/rules-unit-testing');
  const F = await import('firebase/firestore');
  const env = await initializeTestEnvironment({ projectId: 'bradywebsite-fdb45', firestore: { host: '127.0.0.1', port: Number(FS_PORT) } });
  const img = 'data:image/jpeg;base64,' + fs.readFileSync(path.join(__dirname, 'fixtures/singer.jpg')).toString('base64');
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await F.setDoc(F.doc(db, 'voice/config'), { performers: NAMES.map((name, i) => ({ id: ids[i], name, song: `Song ${i + 1}`, artist: `Artist ${i + 1}`, hometown: '' })),
      judges: [{ id: 'jm', name: 'Maya', email: 'judge1@example.com', weight: 1 }], judgeEmails: ['judge1@example.com'], audienceWeight: 0, joinOpen: true, instagram: 'karaokeclub_suo' });
    await F.setDoc(F.doc(db, 'voice/secret'), { code: 'K7Q2', codeSetAt: F.Timestamp.now(), rotate: false });
    await F.setDoc(F.doc(db, 'voice/live'), { current: null, phase: 'between', opened: ids, endsAt: null });
    for (const [i, pid] of ids.entries()) await F.setDoc(F.doc(db, `voiceJudgeScores/${pid}_j1`), { pid, uid: 'j1', email: 'judge1@example.com', score: SCORES[i], note: '', at: F.Timestamp.now() });
    for (const pid of ['p06', 'p10', 'p02', 'p04']) await F.setDoc(F.doc(db, `voicePhotos/${pid}`), { data: img, updatedAt: F.Timestamp.now() });
    await F.setDoc(F.doc(db, 'voiceAudience/fan1'), { name: 'Casey Fan', email: 'fan@example.com', code: 'K7Q2', joinedAt: F.Timestamp.now() });
  });
  // Jump straight to a later point in the finale (the click-by-click order is checked in tests/voice-show.test.js)
  const jump = async (step, shown) => { await env.withSecurityRulesDisabled((ctx) => F.setDoc(F.doc(ctx.firestore(), 'voice/live'), { step, shown }, { merge: true })); await sleep(900); };
  const chk = await (await fetch(`http://127.0.0.1:${FS_PORT}/v1/projects/bradywebsite-fdb45/databases/(default)/documents/voice/config`, { headers: { Authorization: 'Bearer owner' } })).text();
  if (!chk.includes('Finn Walsh')) throw new Error('seeding failed');

  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const host = await page(browser, { viewport: { width: 1280, height: 900 } });
  host.on('dialog', (d) => d.accept());
  await signIn(host, 'host@example.com'); await sleep(800);
  const screen = await page(browser, { viewport: { width: 1600, height: 900 } });
  await signIn(screen, 'host@example.com', '&screen'); await sleep(1500);
  await screen.click('#soundNote').catch(() => {});
  const fan = await page(browser, { viewport: { width: 390, height: 844 } });
  await signIn(fan, 'fan@example.com'); await sleep(1200);

  await host.click('button[data-act=finale]'); await sleep(1500);
  const shot = (n) => screen.screenshot({ path: `${OUT}/f-${n}.png` });
  const txt = () => screen.textContent('#screen');
  const next = async () => { await host.click('button[data-act=fin-next]'); await sleep(900); };
  await shot('01-soon');
  check(/results coming shortly/i.test(await txt()), 'finale opens on "Results coming shortly"');
  check(/big screen/i.test(await fan.textContent('#stage')), 'phones point people at the big screen');
  check(!(await screen.$('.join-box')), 'no check-in box during the finale');

  await next(); await shot('02-top10-empty');
  check((await screen.$$('.fin-cell')).length === 10 && (await screen.$$('.fin-cell.hidden')).length === 10, 'top 10 slide starts with 10 hidden spots');
  await next(); await next(); await next(); await shot('03-top10-three');
  let names = await screen.$$eval('.fin-cell:not(.hidden) .fin-name', (els) => els.map((e) => e.textContent));
  check(JSON.stringify(names) === JSON.stringify(['Ava Stone', 'Ben Hart', 'Cleo Park']), `top 10 reveals one name per click, in running order (${names})`);
  check((await host.textContent('#liveNow')).includes('Reveal Dev Patel (4 of 10)'), 'host sees who the next click reveals');
  const up = await host.textContent('.fin-up');
  check(up.includes('Dev Patel') && up.includes('“Song 4”') && up.includes('by Artist 4'), `host sees the next singer's name, song and artist (${up.trim().replace(/\s+/g, ' ')})`);
  await host.screenshot({ path: `${OUT}/f-host-next.png` });
  await host.click('button[data-act=fin-back]'); await sleep(700);
  check((await screen.$$('.fin-cell:not(.hidden)')).length === 2, 'back hides the last reveal');
  await jump(1, 10);
  await shot('04-top10-full');
  names = await screen.$$eval('.fin-cell .fin-name', (els) => els.map((e) => e.textContent));
  check(!names.includes('Gia Lam') && !names.includes('Kai Ito') && names.length === 10, 'the bottom two are not in the top 10');
  await jump(2, 5);
  await shot('05-top5');
  names = await screen.$$eval('.fin-cell .fin-name', (els) => els.map((e) => e.textContent));
  check(JSON.stringify(names) === JSON.stringify(['Ben Hart', 'Dev Patel', 'Finn Walsh', 'Jack Doyle', 'Luna Reyes']), `top 5 in running order (${names})`);
  await next(); await shot('06-3rd-hidden');
  check(/3rd/i.test(await txt()) && !(await txt()).includes('Ben Hart'), '3rd place slide hides the winner until the host reveals it');
  await next(); await shot('07-3rd');
  check((await txt()).includes('Ben Hart'), '3rd place: Ben Hart');
  await next(); await next(); await shot('08-2nd');
  check((await txt()).includes('Jack Doyle'), '2nd place: Jack Doyle');
  await next(); await shot('09-1st-hidden');
  check((await host.textContent('.fin-up')).includes('1st place') && (await host.textContent('.fin-up')).includes('Finn Walsh'), 'host is told who wins before revealing 1st');
  check(!(await txt()).includes('Finn Walsh') && !(await screen.$('canvas.confetti')), '1st place hidden, no confetti yet');
  await next(); await sleep(600); await shot('10-1st');
  check((await txt()).includes('Finn Walsh') && !!(await screen.$('canvas.confetti')), '1st place: Finn Walsh, with confetti');
  await next(); await shot('11-thanks');
  check(/thank you for attending/i.test(await txt()), 'ends on the thank-you slide');
  check(!(await host.$('button[data-act=fin-next]')), 'nothing left to reveal');
  check(!/\d\.\d|\b10\b/.test((await txt()).replace(/2027/g, '')), 'no scores on the big screen');
  await host.click('button[data-act=preshow]'); await sleep(1200);
  check(!(await screen.textContent('#screen')).includes('Thank you for attending'), 'ending the finale goes back to the title page');
  await env.cleanup();
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
