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
const TRACK = 'http://127.0.0.1:5055/brady-website/projects/the-voice/sounds/intermission-time.mp3';
const near = (a, b) => Math.abs(a - b) < 0.02;
// Singers' backing tracks on the big screen (host's Play / Pause / Restart / Stop, only while they're on stage),
// automatic level balancing, and the Audio balance tab's sliders
(async () => {
  await mkUser(OWNER, 'host@example.com');
  const browser = await chromium.launch({ args: ['--no-proxy-server', '--autoplay-policy=no-user-gesture-required'] });
  const host = await page(browser, { viewport: { width: 1280, height: 900 } });
  host.on('dialog', (d) => d.accept());
  await signIn(host, 'host@example.com');
  await host.click('button[data-tab=singers]'); await sleep(300);
  for (const [i, [f, l]] of [['Brady', 'B'], ['Sam', 'Lee']].entries()) {
    await host.click('button[data-add=performers]');
    await host.fill(`input[data-k=performers][data-i="${i}"][data-f=first]`, f);
    await host.fill(`input[data-k=performers][data-i="${i}"][data-f=last]`, l);
  }
  await host.click('button[data-tab=judges]'); await sleep(300);
  for (let i = 0; i < 4; i++) {
    await host.fill(`input[data-k=judges][data-i="${i}"][data-f=name]`, `Judge ${i + 1}`);
    await host.fill(`input[data-k=judges][data-i="${i}"][data-f=email]`, `j${i + 1}@example.com`);
  }
  await host.click('#tab-judges [data-setup=save]'); await sleep(1200);
  const pids = await sdkDo(host, "return (await f.getDoc(f.doc(db, 'voice', 'config'))).data().performers.map((p) => p.id);");
  // Brady uploaded a track (measured at −12 dB when he uploaded it); Sam is singing with KaraFun
  await sdkDo(host, `await f.setDoc(f.doc(db, 'voiceSingers', arg), { pid: arg, first: 'Brady', last: 'B', trackLink: '${TRACK}', trackName: 'chicken-fried.mp3', trackDb: '-12', submittedAt: f.serverTimestamp() });`, pids[0]);
  await sleep(800);

  const screen = await page(browser, { viewport: { width: 1600, height: 900 } });
  await signIn(screen, 'host@example.com', '&screen'); await sleep(2000);
  await screen.click('#soundNote').catch(() => {}); await screen.mouse.click(5, 5); await sleep(500);
  const audio = () => screen.evaluate(() => window.voiceTestAudio());

  // On stage with a track: the host gets the controls
  await host.click('button[data-tab=live]'); await sleep(300);
  await host.click(`#tab-live [data-act=start][data-pid="${pids[0]}"]`); await sleep(1500);
  check(await host.isVisible('#tab-live .track-row') && /chicken-fried\.mp3/.test(await host.textContent('#tab-live .track-row')), 'a singer with a track: the Live tab shows the backing-track controls');
  check((await audio()).track.paused, 'nothing plays until the host presses Play');
  await host.click('#tab-live [data-act=track][data-cmd=play]'); await sleep(1500);
  let a = await audio();
  check(!a.track.paused && a.track.src === TRACK, 'Play: the big screen plays their track');
  check(near(a.track.volume, 10 ** (-8 / 20)), `it's turned down to the common level (−12 dB → −20 dB: volume ${a.track.volume.toFixed(3)})`);
  check(/Playing/.test(await host.textContent('#tab-live .track-row')) && await host.isVisible('#tab-live [data-cmd=pause]'), 'the host sees it playing, with Pause');
  await host.screenshot({ path: `${OUT}/aud-01-live.png` });
  await host.click('#tab-live [data-act=track][data-cmd=pause]'); await sleep(1000);
  a = await audio();
  const pausedAt = a.track.time;
  check(a.track.paused && pausedAt > 0.3, `Pause pauses it (at ${pausedAt.toFixed(1)}s)`);
  await host.click('#tab-live [data-act=track][data-cmd=play]'); await sleep(600);
  check((await audio()).track.time >= pausedAt, 'Play again carries on from there');
  await host.click('#tab-live [data-act=track][data-cmd=restart]'); await sleep(400);
  a = await audio();
  check(!a.track.paused && a.track.time < pausedAt, `Restart starts it over (${a.track.time.toFixed(1)}s)`);

  // Audio balance tab
  await host.click('button[data-tab=audio]'); await sleep(2500);
  const rows = await host.$$eval('#tab-audio .aud-list li', (ls) => ls.map((l) => l.textContent.replace(/\s+/g, ' ').trim()));
  check(rows.some((r) => /Intermission sound/.test(r) && /Level -?\d/.test(r)), `the intermission sound is listed and measured (${rows[0]?.slice(0, 80)})`);
  check(rows.some((r) => /Brady B/.test(r) && /Level -12\.0 dB/.test(r) && /turned down 8\.0 dB/.test(r)), 'Brady\'s track is listed with its level');
  check(!rows.some((r) => /Sam Lee/.test(r)), 'a singer with no uploaded track isn\'t');
  await host.$eval('#tab-audio input[data-vol^="track:"]', (r) => { r.value = '50'; r.dispatchEvent(new Event('input', { bubbles: true })); r.dispatchEvent(new Event('change', { bubbles: true })); });
  await sleep(1500);
  a = await audio();
  check(near(a.track.volume, 0.5 * 10 ** (-8 / 20)), `moving its slider to 50% changes it on the big screen straight away (${a.track.volume.toFixed(3)})`);
  await host.screenshot({ path: `${OUT}/aud-02-balance.png` });

  // Someone else on stage: the track stops, and there are no controls for a KaraFun singer
  await host.click('button[data-tab=live]'); await sleep(300);
  await host.click(`#tab-live [data-act=start][data-pid="${pids[1]}"]`); await sleep(1500);
  check((await audio()).track.paused, 'the next singer takes the stage: the track stops');
  check(!(await host.$('#tab-live .track-row')), 'no track controls for a singer without one');
  await browser.close();
})().catch((e) => { console.log('FAIL', e.message); process.exit(1); });
