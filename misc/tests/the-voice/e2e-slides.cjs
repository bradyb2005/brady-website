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
const ORDER = ['welcome', 'sponsors', 'singers', 'prizes', 'judges', 'thanks', 'scan'];
const overlap = (a, b) => a && b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
// The big screen's pre-show slides: the order, the QR code always showing, the countdown footer, the big QR on
// "Scan to vote", nothing under the QR corner, and the host's per-slide settings
(async () => {
  await mkUser(OWNER, 'host@example.com');
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const host = await page(browser, { viewport: { width: 1280, height: 900 } });
  host.on('dialog', (d) => d.accept());
  await signIn(host, 'host@example.com');
  // A round coloured picture for every photo
  const dot = (c) => host.evaluate((c) => { const k = document.createElement('canvas'); k.width = k.height = 120; const x = k.getContext('2d'); x.fillStyle = c; x.fillRect(0, 0, 120, 120); return k.toDataURL('image/png'); }, c);
  const pics = { 'sp-a': await dot('#e33'), 'sp-b': await dot('#3a3'), 'sp-c': await dot('#36e'), 'th-x': await dot('#fb0'), 'th-x-logo': await dot('#0bf'), 'th-y': await dot('#f0f'), 'th-y-logo': await dot('#0f0'),
    j1: await dot('#888'), j2: await dot('#aaa'), j3: await dot('#ccc'), j4: await dot('#666'), j5: await dot('#444'), 'j1-logo': await dot('#f00') };
  await sdkDo(host, `
    for (const [id, data] of Object.entries(arg.pics)) await f.setDoc(f.doc(db, 'voicePhotos', id), { data });
    await f.setDoc(f.doc(db, 'voice', 'config'), {
      performers: Array.from({ length: 14 }, (_, i) => ({ id: 'p' + i, name: 'Singer ' + (i + 1), first: 'Singer', last: String(i + 1) })),
      judges: [1, 2, 3, 4, 5].map((n) => ({ id: 'j' + n, name: 'Judge ' + n, email: 'j' + n + '@example.com', weight: 1 })),
      judgeEmails: [1, 2, 3, 4, 5].map((n) => 'j' + n + '@example.com'),
      prizes: [{ name: 'Nintendo Switch 2' }, { name: 'AirPods Pro' }, { name: 'Speaker' }],
      sponsors: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }],
      thanks: [{ id: 'x', what: 'Prizes', by: 'X' }, { id: 'y', what: 'Food', by: 'Y' }, { id: 'z', what: 'Drinks', by: 'Z' }],
      slideSecs: { all: 4 }, // 2s each at test speed: room for the 1s crossfade
      showAt: f.Timestamp.fromMillis(Date.now() + 2 * 3600e3 + 60e3),
    }, { merge: true });
    await f.setDoc(f.doc(db, 'voice', 'live'), { current: null, phase: 'preshow', preshowAt: f.Timestamp.now() }, { merge: true });
  `, { pics });
  await host.click('button[data-tab=audience]'); await sleep(400);
  await host.check('#joinToggle'); await sleep(800);

  const screen = await page(browser, { viewport: { width: 1600, height: 900 } });
  await signIn(screen, 'host@example.com', '&screen&fast'); // fast: a slide "second" is half a second await sleep(800);
  const slideId = () => screen.evaluate(() => (document.querySelector('#screen .screen-inner')?.className.match(/cyc-(\w+)/) || [])[1] || '');
  for (let i = 0; i < 40 && (await slideId()) !== 'welcome'; i++) await sleep(150);
  await sleep(1200); // photos and settings all loaded
  await sdkDo(host, "await f.setDoc(f.doc(db, 'voice', 'live'), { preshowAt: f.Timestamp.now() }, { merge: true });");
  // Back to the first slide (the crossfade takes about a second, so wait for it rather than a fixed pause)
  for (let i = 0; i < 40 && (await slideId()) !== 'welcome'; i++) await sleep(100);
  const seen = [];
  const shots = {};
  const t0 = Date.now();
  while (Date.now() - t0 < 17500) {
    const id = await slideId();
    if (id && seen[seen.length - 1] !== id) {
      seen.push(id);
      await sleep(1100); // let the crossfade finish
      if (!shots[id]) {
        shots[id] = await screen.evaluate(() => {
          const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, w: b.width, h: b.height }; };
          const box = document.querySelector('#screen .cyc-join');
          const qr = document.querySelector('#screen .join-qr');
          const parts = [...document.querySelectorAll('#screen .cyc-head, #screen .circles > li, #screen .sing-pic, #screen .prz-row, #screen .prz-title, #screen .screen-logo, #screen .lede, #screen .scan-steps')].map(r);
          return { box: r(box), qr: r(qr), qrScan: !!document.querySelector('#screen .scan-qr'), parts,
            count: document.querySelector('#screen .jb-count')?.textContent || '', bar: r(document.querySelector('#screen .cyc-join .rotate-bar')), cnt: r(document.querySelector('#screen .jb-count')),
            foot: document.querySelector('#screen .cd-foot')?.textContent.replace(/\s+/g, ' ').trim() || '', footImg: document.querySelector('#screen .cd-foot img')?.getAttribute('src') || '',
            lede: document.querySelector('#screen .lede')?.textContent || '', text: document.querySelector('#screen main')?.textContent.replace(/\s+/g, ' ').trim() || '',
            circles: document.querySelectorAll('#screen .circles > li').length, footBottom: r(document.querySelector('#screen .slide-foot'))?.bottom || 0 };
        });
        await screen.screenshot({ path: `${OUT}/slide-${ORDER.indexOf(id) + 1}-${id}.png` });
      }
    }
    await sleep(250);
  }
  const firstLoop = seen.slice(0, 7);
  check(JSON.stringify(firstLoop) === JSON.stringify(ORDER), `the slides run in order: ${seen.join(' → ')}`);
  check(seen.length >= 8 && seen[7] === 'welcome', 'and then start over');
  for (const id of ORDER) {
    const s = shots[id];
    if (!s) { check(false, `${id}: never shown`); continue; }
    check(s.qr && s.qr.w > 50, `${id}: the QR code is showing (${Math.round(s.qr?.w || 0)}px)`);
    if (id === 'scan') {
      check(s.qrScan && s.qr.w > 400 && Math.abs((s.qr.left + s.qr.right) / 2 - 800) < 420, `scan: the QR code is big and towards the middle (${Math.round(s.qr.w)}px at x=${Math.round((s.qr.left + s.qr.right) / 2)})`);
      check(/Scan to vote & view show order/i.test(s.text) && /Check in with the code [A-Z0-9]{4}/.test(s.text), `scan: the heading and how to join (${s.text.slice(0, 110)})`);
    } else {
      check(/^0 checked in$/.test(s.count.trim()) && s.cnt.top >= s.bar.bottom - 1 && s.cnt.top - s.bar.bottom < 40, `${id}: "${s.count.trim()}" sits just under the coloured bar`);
      const hit = s.parts.find((p) => overlap(p, s.box));
      check(!hit, `${id}: nothing runs under the QR corner${hit ? ` (overlaps at ${Math.round(hit.left)},${Math.round(hit.top)})` : ''}`);
    }
    if (id === 'welcome') check(/^The show starts in 2h 0[01]m \d\ds$/.test(s.lede.trim()), `welcome: a countdown to the show (${s.lede.trim()})`);
    else {
      check(/starts in: 2h 0[01]m \d\ds/i.test(s.foot) && /voice-ubco-2027-logo-line\.webp/.test(s.footImg), `${id}: the countdown footer ("${s.foot}")`);
      check(s.footBottom <= 900 && s.footBottom > 780, `${id}: the footer sits at the bottom, on screen (${Math.round(s.footBottom)})`);
      check(Math.abs(s.footBottom - shots.sponsors.footBottom) < 2, `${id}: the footer is in the same place as on the other slides`);
    }
  }
  check(shots.sponsors?.circles === 3 && /Brought to you by/i.test(shots.sponsors.text), 'sponsors: "Brought to you by:" and the 3 logos');
  check(shots.singers?.circles === 14 && /14 amazing singers/i.test(shots.singers.text), 'singers: "14 amazing singers" on top, all 14 photos below');
  check(shots.judges?.circles === 5 && /Featuring judges/i.test(shots.judges.text), 'judges: "Featuring judges:" and all 5');
  check(shots.thanks?.circles === 3 && /Special thanks/i.test(shots.thanks.text) && /Provided by/i.test(shots.thanks.text), 'thanks: a column each with "Provided by"');

  // The host's pre-show controls: a Pre-show / Show switch, pause, and a switch to jump to any slide
  await host.click('button[data-tab=live]'); await sleep(600);
  check(!!(await host.$('#liveNow [data-act=mode-preshow].on')) && !(await host.$('#tab-live :is([data-act=finale], [data-act=judges], [data-act=intermission], [data-act=singers], [data-act=prizes], #breakMins)')),
    'pre-show mode: the Pre-show switch is on and the show buttons are hidden');
  const names = await host.$$eval('#liveNow .slide-seg button', (bs) => bs.map((b) => b.textContent.trim()));
  check(names.length === 7 && names[0] === 'Welcome' && names[6] === 'Voting instructions', `the slide switch lists the 7 slides (${names.join(', ')})`);
  const pillOn = () => host.evaluate(() => {
    const p = document.querySelector('#liveNow .slide-seg .seg-pill').getBoundingClientRect(), b = document.querySelector('#liveNow .slide-seg button.on');
    const r = b.getBoundingClientRect();
    return Math.abs(p.left - r.left) < 2 && Math.abs(p.width - r.width) < 2 ? b.dataset.id : '';
  });
  const waitSlide = async (id, ms = 4000) => { for (let t = 0; t < ms && (await slideId()) !== id; t += 100) await sleep(100); return slideId(); };
  await host.click('#liveNow [data-act=slide-pause]'); await sleep(900);
  const held = await slideId();
  check((await host.getAttribute('#liveNow [data-act=slide-pause]', 'aria-label')) === 'Play the slides' && !!(await host.$('#liveNow [data-act=slide-pause] svg')), 'pause swaps to a play icon');
  await sleep(3000);
  check((await slideId()) === held && (await pillOn()) === held, `paused, the big screen stays on ${held}, and the switch's pill is on it`);
  await host.click('#liveNow [data-act=slide-go][data-id=judges]');
  check((await waitSlide('judges')) === 'judges', 'jumping to a slide shows it on the big screen');
  await sleep(700);
  check((await pillOn()) === 'judges', 'the pill glides to the slide picked');
  await sleep(2500);
  check((await slideId()) === 'judges', 'still paused after a jump');
  await host.click('#liveNow [data-act=slide-pause]');
  check((await waitSlide('thanks', 12000)) === 'thanks', 'play carries on to the next slide');
  // The host's switch moves the moment a slide is due; the big screen a moment later, after its crossfade
  let pillNow, slideNow;
  for (let t = 0; t < 2000; t += 100) { await sleep(100); [pillNow, slideNow] = [await pillOn(), await slideId()]; if (pillNow && pillNow === slideNow) break; }
  check(pillNow && pillNow === slideNow, `and the pill follows the big screen (${pillNow} / ${slideNow})`);
  // Show mode: the welcome slide with who's next, and the show buttons
  await host.click('#liveNow [data-act=mode-show]'); await sleep(1800);
  const between = (await screen.textContent('#screen')).replace(/\s+/g, ' ');
  check(!!(await screen.$('#screen .between .presents-logo')) && !!(await screen.$('#screen .between .screen-logo')) && /Next up: Singer 1\b/.test(between) && !(await slideId()),
    `show mode: the welcome slide, "presents…", and Next up: Singer 1 (${between.trim().slice(0, 80)})`);
  await screen.screenshot({ path: `${OUT}/slide-show-mode.png` });
  check(!!(await host.$('#liveNow [data-act=mode-show].on')) && !!(await host.$('#tab-live [data-act=judges]')) && !(await host.$('#liveNow .slide-seg')), 'the show buttons are back, the slide switch is gone');
  await host.screenshot({ path: `${OUT}/live-show-mode.png` });
  await host.click('#liveNow [data-act=mode-preshow]');
  check((await waitSlide('welcome')) === 'welcome', 'back to pre-show starts the slides from the welcome');
  await sleep(800);
  await host.screenshot({ path: `${OUT}/live-preshow-mode.png` });

  // Host settings: switch slides off, give one its own length
  await host.click('button[data-tab=setup]'); await sleep(500);
  check(await host.isVisible('#tab-setup [data-k=slideAll]') && (await host.$$('#tab-setup .slide-list li')).length === 7, 'Setup lists the 7 slides with a length for each');
  await host.uncheck('#tab-setup [data-k=slideOn][data-f=singers]');
  await host.uncheck('#tab-setup [data-k=slideOn][data-f=thanks]');
  await host.fill('#tab-setup [data-k=slideSecs][data-f=welcome]', '7');
  await host.fill('#tab-setup [data-k=slideAll]', '4');
  await host.click('#tab-setup [data-add=sponsors]'); await sleep(200);
  check((await host.$$('#tab-setup [data-k=sponsors]')).length === 4 && !!(await host.$('#tab-setup button[data-photo^="sp-"]:not(:has(img))')), 'a new sponsor row with a logo button');
  await host.click('#tab-setup [data-setup=save]'); await sleep(1200);
  const cfg = await sdkDo(host, "const c = (await f.getDoc(f.doc(db, 'voice', 'config'))).data(); return { secs: c.slideSecs, off: c.slideOff, sp: c.sponsors.length };");
  check(cfg.secs.all === 4 && cfg.secs.welcome === 7 && cfg.secs.judges === null && cfg.off.includes('singers') && cfg.off.includes('thanks'), `saved: ${JSON.stringify(cfg.secs)} off ${cfg.off}`);
  check(cfg.sp === 3, 'an empty sponsor row is not saved');
  // (which slides run and for how long is checked in tests/voice-show.test.js, without waiting for them)

  // Past the start time
  await sdkDo(host, "await f.setDoc(f.doc(db, 'voice', 'config'), { showAt: f.Timestamp.fromMillis(Date.now() - 60e3), slideOff: ['welcome', 'sponsors', 'singers', 'judges', 'thanks', 'scan'] }, { merge: true });");
  await sleep(1500);
  check(/is starting shortly!/i.test(await screen.textContent('#screen .cd-foot')), 'past the start time, the footer says it is starting shortly');
  await sdkDo(host, "await f.setDoc(f.doc(db, 'voice', 'config'), { slideOff: ['sponsors', 'singers', 'prizes', 'judges', 'thanks', 'scan'] }, { merge: true });");
  await sleep(1500);
  check(/The show will be starting shortly!/.test(await screen.textContent('#screen .lede')), 'and the welcome slide says "The show will be starting shortly!"');
  // Someone on stage: the cycle stops
  await sdkDo(host, "await f.setDoc(f.doc(db, 'voice', 'live'), { current: 'p0', phase: 'performing' }, { merge: true });");
  await sleep(1500);
  check(!(await slideId()) && /Singer 1/i.test(await screen.textContent('#screen')), 'a singer on stage takes over from the slides');
  await browser.close();
})().catch((e) => { console.log('FAIL', e.message); process.exit(1); });
