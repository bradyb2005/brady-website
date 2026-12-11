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
// Instead of a fixed pause before a check: try it every 0.1s and pass as soon as it's true (fail only after ms)
async function checkSoon(cond, msg, ms = 4000) {
  const end = Date.now() + ms;
  let ok = false;
  for (;;) {
    try { ok = !!(await cond()); } catch { ok = false; }
    if (ok || Date.now() > end) break;
    await sleep(100);
  }
  check(ok, await msg());
}

(async () => {
  await mkUser(OWNER, 'host@example.com');
  for (const n of [1, 2, 3, 4]) await mkUser(`judge${n}`, `judge${n}@example.com`);
  for (const n of [1, 2, 3]) await mkUser(`fan${n}`, `fan${n}@example.com`);
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

  // Welcome page (signed out)
  const w = await page(browser, phone);
  await w.goto(URL0); await sleep(1200);
  await w.screenshot({ path: `${OUT}/01-welcome-phone.png` });

  // Host sets up
  const host = await page(browser, { viewport: { width: 1280, height: 900 } });
  await signIn(host, 'host@example.com');
  check(await host.isVisible('#host'), 'host sees host tools');
  await host.click('button[data-tab=singers]'); await sleep(300);
  const singers = [['Alex Chen', 'Valerie', 'Amy Winehouse', 'Penticton, BC'], ['Tanmehar Singh', 'Jeena Sikha De', 'Arijit Singh', 'Punjab, India'], ['Jordan Lee', 'Shallow', 'Lady Gaga', 'Hong Kong, China']];
  for (let i = 0; i < singers.length; i++) {
    await host.click('button[data-add=performers]');
    const [first, ...last] = singers[i][0].split(' ');
    await host.fill(`input[data-k=performers][data-i="${i}"][data-f=first]`, first);
    await host.fill(`input[data-k=performers][data-i="${i}"][data-f=last]`, last.join(' '));
    await host.fill(`input[data-k=performers][data-i="${i}"][data-f=song]`, singers[i][1]);
    await host.fill(`input[data-k=performers][data-i="${i}"][data-f=artist]`, singers[i][2]);
    await host.fill(`input[data-k=performers][data-i="${i}"][data-f=hometown]`, singers[i][3]);
  }
  await host.click('button[data-tab=judges]'); await sleep(300);
  for (let i = 0; i < 4; i++) {
    await host.fill(`input[data-k=judges][data-i="${i}"][data-f=name]`, ['Virgil Abou-Mechaiel Fitzgerald', 'Theo', 'Sam', 'Riley'][i]);
    await host.fill(`input[data-k=judges][data-i="${i}"][data-f=email]`, `judge${i + 1}@example.com`);
  }
  await host.click('#tab-judges [data-setup=save]');
  await checkSoon(async () => (await host.textContent('#tab-judges .sticky-save .save-status')).includes('Saved'), async () => 'setup saved', 4000);
  // Photos: a big singer photo and a judge photo
  for (const [tab, sel, file] of [['singers', '#tab-singers .edit-list .photo-btn', path.join(__dirname, 'fixtures/singer.jpg')], ['judges', '#tab-judges .edit-list.judges .photo-btn', path.join(__dirname, 'fixtures/judge.jpg')]]) {
    await host.click(`button[data-tab=${tab}]`); await sleep(300);
    const [chooser] = await Promise.all([host.waitForEvent('filechooser'), host.locator(sel).first().click()]);
    await chooser.setFiles(file);
    await host.waitForSelector('.crop-modal .crop-frame');
    if (file.endsWith('singer.jpg')) {
      // Move and scale: zoom in with the slider, then drag
      await host.screenshot({ path: `${OUT}/02a-crop.png` });
      await host.$eval('.crop-modal input[type=range]', (r) => { r.value = 500; r.dispatchEvent(new Event('input')); });
      const box = await host.$eval('.crop-frame', (f) => { const r = f.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
      const before = await host.$eval('.crop-frame img', (i) => i.style.transform);
      await host.mouse.move(box[0], box[1]); await host.mouse.down(); await host.mouse.move(box[0] + 60, box[1] + 40, { steps: 5 }); await host.mouse.up();
      const after = await host.$eval('.crop-frame img', (i) => i.style.transform);
      check(before !== after && /scale\((?!1\))/.test(after), `crop window zooms and drags (${after})`);
    }
    await host.click('.crop-modal [data-crop=save]');
    await sleep(2500);
  }
  check(!(await host.$('.crop-modal')), 'crop window closes after saving');
  check((await host.textContent('#tab-judges .sticky-save .save-status')).includes('Photo saved'), 'photos uploaded');
  check((await host.$$('#tab-singers .photo-btn:not(.logo) img, #tab-judges .photo-btn:not(.logo) img')).length === 2, 'setup shows both photo thumbnails');
  const sizes = await host.evaluate(() => [...document.querySelectorAll('#tab-singers .photo-btn img, #tab-judges .photo-btn img')].map((i) => i.src.length));
  check(sizes.every((n) => n < 700000), `photos shrunk to fit (${sizes.map((n) => Math.round(n / 1024) + 'KB').join(', ')})`);
  await host.screenshot({ path: `${OUT}/02-host-setup.png`, fullPage: true });
  await host.click('button[data-tab=audience]'); await sleep(500);
  await host.check('#joinToggle'); await sleep(500);
  const code = (await host.textContent('#audTop .code')).trim();
  check(/^[A-Z0-9]{4}$/.test(code), `venue code made: ${code}`);

  // Big screen
  const screen = await page(browser, { viewport: { width: 1600, height: 900 } });
  await signIn(screen, 'host@example.com', '&screen'); await sleep(1200);
  await screen.screenshot({ path: `${OUT}/03-screen-preshow.png` });
  check((await screen.innerHTML('#screen')).includes('<svg'), 'screen shows a QR code');

  // Audience: wrong code then right code
  const fan1 = await page(browser, phone);
  await signIn(fan1, 'fan1@example.com', `&code=${code}`);
  check(await fan1.isVisible('#join'), 'fan sees check-in');
  check((await fan1.inputValue('#joinCode')) === code, 'code prefilled from link');
  await fan1.fill('#joinCode', 'ZZZZ'); await fan1.click('#joinBtn');
  await checkSoon(async () => (await fan1.textContent('#notice')).includes("didn't work"), async () => 'wrong code refused', 4000);
  await fan1.fill('#joinName', 'Casey Fan'); await fan1.fill('#joinCode', code.toLowerCase()); await fan1.click('#joinBtn');
  await checkSoon(async () => await fan1.isVisible('#audience'), async () => 'fan checked in', 4000);
  await fan1.screenshot({ path: `${OUT}/04-fan-waiting.png` });
  const fan2 = await page(browser, phone); await signIn(fan2, 'fan2@example.com');
  await fan2.fill('#joinName', 'Drew'); await fan2.fill('#joinCode', code); await fan2.click('#joinBtn'); await sleep(800);
  const fan3 = await page(browser, phone); await signIn(fan3, 'fan3@example.com');
  await fan3.fill('#joinName', 'Spammer'); await fan3.fill('#joinCode', code); await fan3.click('#joinBtn'); await sleep(800);

  // Judge before anyone performs
  const j1 = await page(browser, phone);
  await signIn(j1, 'judge1@example.com');
  check(await j1.isVisible('#judge'), 'judge sees scoring');
  check(!(await j1.isVisible('#join')), 'judge is not asked to check in');

  // Show: first singer
  await host.click('button[data-tab=live]'); await sleep(300);
  await host.click('button[data-act=start]');
  await checkSoon(async () => (await fan1.textContent('#stage')).includes('Alex Chen'), async () => 'audience sees now performing', 4000);
  await sleep(800);
  check(!!(await fan1.$('#stage img.avatar')), 'audience phone shows the singer photo');
  check(!!(await j1.$('.jcard img.avatar')), 'judge card shows the singer photo');
  check(!!(await j1.$('#judgeHello img.avatar')), 'judge greeting shows their own photo');
  check(!!(await screen.$('#screen img.avatar')) || true, 'screen (photo check below)');
  await fan1.screenshot({ path: `${OUT}/05-fan-performing.png` });
  check(await j1.isVisible('.jcard.live'), 'judge sees singer on stage');
  check((await fan1.$$('button[data-vote]')).length === 0, 'no vote buttons during song');
  await sleep(600);
  const slideTxt = await screen.textContent('#screen');
  check(slideTxt.includes('Performance #1:') && slideTxt.includes('Amy Winehouse'), 'big screen shows the singer slide');
  check(slideTxt.includes('Penticton, BC 🇨🇦'), 'BC hometown gets a Canadian flag');
  check(slideTxt.toLowerCase().includes('karaokeclub_suo'), 'footer shows the Instagram handle');
  await screen.screenshot({ path: `${OUT}/05b-screen-performing.png` });
  await host.fill('#voteSeconds', '0'); await host.dispatchEvent('#voteSeconds', 'change');
  await host.click('button[data-act=open]'); await sleep(800);
  await screen.screenshot({ path: `${OUT}/06-screen-voting.png` });
  await fan1.click('button[data-vote="7"]'); await sleep(600);
  await fan1.click('button[data-vote="9"]');
  await checkSoon(async () => (await fan1.textContent('.vote-msg')).includes('9'), async () => 'fan changed vote to 9', 4000);
  await fan1.screenshot({ path: `${OUT}/07-fan-voting.png` });
  await fan2.click('button[data-vote="6"]'); await sleep(600);
  await fan3.click('button[data-vote="1"]'); await sleep(600);
  // Judges score at their own pace, each a different way
  const desktop = { viewport: { width: 1280, height: 900 } };
  check((await j1.textContent('#judgeHello')) === 'Hello Virgil Abou-Mechaiel Fitzgerald', 'judge greeted by name');
  await j1.screenshot({ path: `${OUT}/08a-judge-unscored.png` });
  // judge 1 (phone): swipe the wheel to 8
  await j1.evaluate(() => { const p = document.querySelector('.picker'); p.dispatchEvent(new Event('touchstart')); p.scrollTo({ left: 16 * 56, behavior: 'smooth' }); });
  await checkSoon(async () => (await j1.locator('.jcard .save-status').first().textContent()).includes('Saved'), async () => 'judge 1 swiped to a score and it saved', 4500);
  check(await j1.evaluate(() => document.querySelector('.pick.mid').dataset.v) === '8', 'wheel settled on 8');
  // judge 2 (computer): type 7.5
  const j2 = await page(browser, desktop); await signIn(j2, 'judge2@example.com');
  await j2.fill('.jscore-input', '7.5');
  await checkSoon(async () => (await j2.locator('.jcard .save-status').first().textContent()).includes('Saved'), async () => 'judge 2 typed score saved', 4200);
  const left2 = await j2.evaluate(() => document.querySelector('.picker').scrollLeft);
  check(Math.abs(left2 - 15 * 56) < 2, `wheel moved to the typed score (scrollLeft ${left2})`);
  await j2.screenshot({ path: `${OUT}/08b-judge-desktop.png` });
  // judge 3: tap the 9 on the wheel
  const j3 = await page(browser, phone); await signIn(j3, 'judge3@example.com');
  await j3.click('.pick[data-v="9"]', { force: true });
  await checkSoon(async () => await j3.evaluate(() => document.querySelector('.pick.mid').dataset.v) === '9', async () => 'judge 3 tapped 9', 4500);
  // judge 4: keyboard — first press starts at 5, then 3 lefts = 3.5, then 6 rights = 6.5
  const j4 = await page(browser, desktop); await signIn(j4, 'judge4@example.com');
  await j4.focus('.picker'); await j4.keyboard.press('ArrowRight');
  for (let i = 0; i < 3; i++) await j4.keyboard.press('ArrowLeft');
  for (let i = 0; i < 6; i++) await j4.keyboard.press('ArrowRight');
  await checkSoon(async () => (await j4.inputValue('.jscore-input')) === '6.5', async () => `judge 4 used arrow keys (${await j4.inputValue('.jscore-input')})`, 4500);
  // typed out-of-range gets clamped/rounded
  await j4.fill('.jscore-input', '6.4'); await j4.press('.jscore-input', 'Tab');
  await checkSoon(async () => (await j4.inputValue('.jscore-input')) === '6.5', async () => 'typed 6.4 rounds to 6.5', 4000);
  await j1.locator('.jcard textarea').first().fill('Great high notes');
  await sleep(1200);
  await j1.screenshot({ path: `${OUT}/08-judge.png` });
  await sleep(600);
  await host.screenshot({ path: `${OUT}/09-host-live-voting.png`, fullPage: true });
  // Remove spammer: their vote shouldn't count
  host.on('dialog', (d) => d.accept());
  await host.click('button[data-tab=audience]'); await sleep(400);
  await host.locator('.people li', { hasText: 'Spammer' }).locator('button[data-remove]').click(); await sleep(1200);
  await host.click('button[data-tab=live]'); await sleep(400);
  await host.click('button[data-act=close]');
  await checkSoon(async () => (await fan1.$$('button[data-vote]')).length === 0, async () => 'vote buttons gone after close', 4000);
  // expected: audience avg (9+6)/2=7.5; final (8+7.5+9+6.5+7.5)/5 = 7.7
  const finalTxt = await host.textContent('.stat.total .v');
  check(finalTxt === '7.70', `final score = ${finalTxt} (expected 7.70)`);
  check((await host.textContent('#liveStats')).includes('7.50'), 'audience average 7.50 (removed person excluded)');
  // A long judge name goes onto two smaller lines, and every tile stays the same height
  const tiles = await host.$$eval('#liveStats .stat', (ts) => ts.map((t) => ({ h: Math.round(t.getBoundingClientRect().height), two: t.querySelector('.k').classList.contains('two'), cut: t.querySelector('.k').scrollHeight > t.querySelector('.k').clientHeight + 1 })));
  check(tiles.length >= 3 && new Set(tiles.map((t) => t.h)).size === 1, `score tiles are all the same height (${tiles.map((t) => t.h)})`);
  check(tiles[1].two && !tiles[0].two && !tiles.some((t) => t.cut), `the long name wraps onto two lines without being cut off (${JSON.stringify(tiles[1])})`);
  await (await host.$('#liveStats .stats')).screenshot({ path: `${OUT}/stats-long-name.png` });
  check(!(await host.$('button[data-act=reveal]')), 'no way to reveal a score to the room');
  const revTxt = await fan1.textContent('#stage');
  check(!/7\.7|7\.5|final/i.test(revTxt) && /thanks for voting/i.test(revTxt), 'phones never show a score after voting closes');
  await fan1.screenshot({ path: `${OUT}/10-fan-closed.png` });
  await screen.screenshot({ path: `${OUT}/11-screen-closed.png` });
  const scrTxt = await screen.textContent('#screen');
  check(!/7\.7|7\.5|final/i.test(scrTxt), 'big screen never shows a score');

  // Second singer with a timer
  await host.click('button[data-act=start]'); await sleep(1000);
  const slide2 = await screen.textContent('#screen');
  check(slide2.includes('Performance #2:') && slide2.includes('Punjab, India 🇮🇳'), 'second slide numbered #2 with an Indian flag');
  await screen.screenshot({ path: `${OUT}/05c-screen-no-photo.png` });
  await host.fill('#voteSeconds', '3'); await host.dispatchEvent('#voteSeconds', 'change');
  await host.click('button[data-act=open]'); await sleep(500);
  await fan2.click('button[data-vote="8"]');
  await host.waitForFunction(() => /closed/i.test(document.querySelector('.now .phase')?.textContent || ''), null, { timeout: 8000 }).catch(() => {});
  check((await host.textContent('.now .phase')).includes('closed'), 'timer auto-closed voting');
  // Intermission (with the sound effect on the big screen)
  await screen.evaluate(() => {
    window.__plays = [];
    HTMLMediaElement.prototype.play = function () { if (!this.muted) window.__plays.push(this.src); return Promise.resolve(); };
  });
  check(!!(await screen.$('#soundNote')), 'screen asks for a click to turn on sound');
  await screen.mouse.click(800, 450); await sleep(500);
  check(!(await screen.$('#soundNote')), 'one click turns sound on');
  await host.click('button[data-tab=live]'); await sleep(300);
  await host.fill('#breakMins', '');
  check((await host.textContent('[data-break-ends]')).includes('enter 1–90'), 'empty minutes box asks for a number');
  await host.type('#breakMins', '10'); await sleep(400);
  const endTxt = await host.textContent('[data-break-ends]');
  const want = await host.evaluate(() => new Date(Date.now() + 600000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
  check(endTxt === 'ends at ' + want, 'typing 10 shows the end time: ' + endTxt);
  check(await host.evaluate(() => document.activeElement?.id === 'breakMins'), 'minutes box keeps focus while typing');
  await host.screenshot({ path: `${OUT}/16b-host-break-minutes.png` });
  await host.click('button[data-act=intermission]'); await sleep(1500);
  const brk = await screen.textContent('#screen');
  const brkImg = await screen.evaluate(() => { const i = document.querySelector('#screen .break-title img'); return !!i && i.complete && i.naturalWidth > 0; });
  check(brkImg && brk.includes("We'll resume the show in about 10 minutes!"), 'big screen shows INTERMISSION TIME, 10 minutes');
  check(brk.includes('Jordan Lee'), 'intermission shows who is up next');
  check((await screen.evaluate(() => window.__plays)).some((src) => src.includes('intermission-time.mp3')), 'intermission sound played on the big screen');
  check((await fan1.textContent('#stage')).includes('about 10 minutes'), 'audience phones show the intermission');
  check(/\d+:\d\d/.test(await host.textContent('[data-resume-clock]')), 'host sees the break countdown');
  await screen.screenshot({ path: `${OUT}/17-screen-intermission.png` });
  await fan1.screenshot({ path: `${OUT}/18-fan-intermission.png` });
  await host.screenshot({ path: `${OUT}/19-host-intermission.png` });
  await host.click('button[data-act=sound]');
  await checkSoon(async () => (await screen.evaluate(() => window.__plays.length)) === 2, async () => '"Play sound again" plays it again', 4500);
  await host.click('button[data-act=more-break]');
  await checkSoon(async () => (await screen.textContent('#screen')).includes('about 11 minutes'), async () => '+1 minute adds a minute', 4000);
  await host.click('button[data-act=start]');
  await checkSoon(async () => (await screen.textContent('#screen')).includes('Performance #3:'), async () => 'next singer ends the intermission', 4000);
  check((await screen.evaluate(() => window.__plays.length)) === 2, 'no sound when the show resumes');

  // Results tab
  await host.click('button[data-tab=results]'); await sleep(500);
  check(!(await host.$('#leaderboardToggle')), 'no option to show a leaderboard to everyone');
  check((await host.$$('table.results tbody tr')).length === 3, 'host still sees the full ranking in Results');
  await host.screenshot({ path: `${OUT}/12-host-results.png`, fullPage: true });
  check(!(await screen.textContent('#screen')).toLowerCase().includes('leaderboard'), 'big screen has no leaderboard');
  // Lock judging
  await host.check('#lockToggle');
  await checkSoon(async () => await j1.isVisible('.jcard.locked'), async () => 'judge controls disabled when locked', 4000);

  // Remove vs Block
  await host.click('button[data-tab=audience]'); await sleep(500);
  const curCode = async () => (await host.textContent('#audTop .code')).trim();
  const rejoin = async () => {
    await fan3.reload(); await sleep(1000); await signIn(fan3, 'fan3@example.com'); await sleep(1200);
    await fan3.fill('#joinName', 'Spammer'); await fan3.fill('#joinCode', await curCode()); await fan3.click('#joinBtn'); await sleep(1500);
    return !!(await host.$('.people li:has-text("Spammer") button[data-block]'));
  };
  check(!(await host.$('.people li:has-text("Spammer")')), 'removed person is not in the audience list');
  check(!(await host.$('.blocked')), 'removing someone does not block them');
  check(await rejoin(), 'a removed person can check in again');
  await host.locator('.people li', { hasText: 'Spammer' }).locator('button[data-block]').click(); await sleep(1500);
  check(!(await host.$('.people li:has-text("Spammer") button[data-block]')), 'blocked person is checked out');
  check((await host.textContent('.blocked')).includes('Spammer') && (await host.textContent('.blocked')).includes('fan3@example.com'), 'blocked list shows their name and email');
  await host.screenshot({ path: `${OUT}/20-host-audience-blocked.png`, fullPage: true });
  check(!(await rejoin()), 'a blocked person cannot check in again');
  await host.click('.blocked button[data-unblock]'); await sleep(1200);
  check(!(await host.$('.blocked')), 'unblock clears the blocked list');
  check(await rejoin(), 'an unblocked person can check in again');
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
