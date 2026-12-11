// The Voice UBCO 2027: live audience + judge voting.
//
// Firestore (rules in /misc/firestore.rules enforce all of this):
//   voice/config          { performers: [{id, name, song, artist, hometown}], instagram, judges: [{name, email, weight}], judgeEmails: [email],
//                           audienceWeight, joinOpen, judgingLocked }                     public read, host write
//   voice/live            { current: pid|null, phase: preshow|performing|voting|closed|intermission|finale, opened: [pid], endsAt,
//                           resumeAt (when an intermission should end), soundAt (bumped to play the intermission sound),
//                           singers = the big screen shows every singer's photo around "N amazing singers"
//                           step, shown (results finale: which slide, and how many things on it the host has revealed) }
//                                                                                          public read, host write
//   voice/secret          { code, codeSetAt, prevCode, prevUntil, rotate, banned: [uid], bannedInfo: {uid: {name, email}},
//                           finale: {top10: [pid], top5: [pid], places: [1st, 2nd, 3rd]} }  venue code, results finale   host only
//                         The code changes every minute while check-in is open (unless rotate is false); the previous
//                         one keeps working for 30 more seconds so nobody gets caught mid-typing.
//   voiceAudience/{uid}   { name, email, code, joinedAt }  checked-in audience members    self + host read
//   voiceSingerAccess/{email} { pid, first, last }  singers the host added by email        self + host read
//   voiceSingers/{pid}    sign-up form answers (student number etc.)                       self + host read
//   voiceSingerPhotos/{pid}-{1..3}  their photos for the introduction                      self + host read
//   voiceVotes/{pid_uid}  { pid, uid, score 1-10, at }  only while voting is open        self + host read
//   voiceJudgeScores/{pid_uid} { pid, uid, email, score 0-10, note, at }                  self + host read
//   voicePhotos/{id}      { data: "data:image/jpeg;base64,…", updatedAt }  photo of a singer (performer id) or judge
//                         (judge id). Shrunk in the browser so it fits in a document.           public read, host write
//                         {judge id}-walkon holds "data:audio/wav;base64,…": the few seconds played as that judge is revealed
//
// No scores are ever shown to the room. The show ends with a results finale on the big screen (top 10 and top 5 in
// running order, then 3rd, 2nd and 1st), which the host steps through one reveal at a time.
//
// Final score = weighted average of each judge's score and the audience's average (which counts as one judge).
// With every weight at 1 and four judges, that's (J1 + J2 + J3 + J4 + audience average) / 5.
import { firebaseConfig, OWNER_UID } from '../daily-agenda/firebase-config.js';
import { isQuotaError, quotaMessage } from '../quota.js?v=2';
import * as L from './show-logic.js?v=2';
import { splitName, isOldDefault, keyNum, tempoNum, keyText, tempoText, parseSongList, findSong, suggestFor, igCheck, igClean, parseImport as parseImportText, checkTrackFile, fileSize, TRACK_MAX_MB, pickLength, lengthWarning, musicBrainzUrl } from './form-logic.js?v=3';

// The ?v= number index.html loads this file with (bumped with every change, CSS-only ones included). The host can turn on
// "Current Version: V58" under Host / Sign out (Setup → Page version) to tell whether the browser has the latest change.
const PAGE_VERSION = new URL(import.meta.url).searchParams.get('v') || '?';
const versionOn = () => localStorage.getItem('voice-show-version') === '1';
function showPageVersion() {
  const el = $('pageVersion');
  if (!el) return;
  el.hidden = !(isOwner() && versionOn());
  el.textContent = `Current Version: V${PAGE_VERSION}`;
}
const SDK = 'https://www.gstatic.com/firebasejs/10.14.1';
const QR_LIB = 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const params = new URLSearchParams(location.search);
const SCREEN = params.has('screen');
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L

let fs, db, authApi, authObj, fbApp;
let user = null;
let config = {}, live = {}, secret = null;
// Host only
let audience = [], votes = [], jscores = [];
// Judge / audience: their own docs
let myJoin = undefined; // undefined = loading, null = not checked in
let myVotes = {}; // pid -> score
let myScores = {}; // pid -> {score, note}
let stops = []; // listeners for the signed-in role

let tab = 'live';
let voteSeconds = 60; // starts at 60 on every load; changes last until the page reloads
localStorage.removeItem('voice-vote-seconds');

// ---------------------------------------------------------------- helpers
let noticeTimer = 0, noticeFade = null;
// A timed message fades out while the space it took closes up, so the page below glides up instead of jumping
function fadeNotice() {
  const n = $('notice');
  if (n.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) { notice(''); return; }
  const cs = getComputedStyle(n);
  noticeFade = n.animate([
    { opacity: 1, height: `${n.offsetHeight}px`, marginTop: cs.marginTop, marginBottom: cs.marginBottom, paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom },
    { opacity: 0, height: '0px', marginTop: '0px', marginBottom: '0px', paddingTop: '0px', paddingBottom: '0px' },
  ], { duration: 450, easing: 'ease-in-out', fill: 'forwards' });
  n.style.overflow = 'hidden';
  noticeFade.onfinish = () => { n.style.overflow = ''; noticeFade = null; notice(''); };
  noticeFade.oncancel = () => { n.style.overflow = ''; };
}
// ttl: hide the message again after this many milliseconds (for "saved" confirmations)
function notice(html, kind = '', ttl = 0) {
  clearTimeout(noticeTimer);
  noticeFade?.cancel(); noticeFade = null;
  if (ttl && html) noticeTimer = setTimeout(fadeNotice, ttl);
  if (isQuotaError(html)) { html = esc(quotaMessage()); watchQuota(); }
  $('notice').hidden = !html;
  $('notice').className = 'notice ' + kind;
  $('notice').innerHTML = html || '';
  revealNotice($('notice'), html);
}
// After a limit error, check once a minute whether Firebase answers again, then offer a reload (the page's live connections stopped at the error)
let quotaWatch = 0;
function watchQuota() {
  if (quotaWatch || !fs || !db) return;
  quotaWatch = setInterval(async () => {
    try { await fs.getDocFromServer(fs.doc(db, 'voice', 'config')); } catch (err) { return; }
    clearInterval(quotaWatch); quotaWatch = 0;
    notice('Firebase is working again. <button class="btn sm" id="quotaReload">Reload</button> to reconnect.', 'ok');
    $('quotaReload')?.addEventListener('click', () => location.reload());
  }, 60000);
}
// A new message scrolls into view if it's off screen (it sits at the top of the page), with a quick pulse to catch the eye
function revealNotice(n, html) {
  // The same message again only counts right after a click or key press (Submit pressed twice), not a background redraw
  const again = n._shown === html;
  n._shown = html || '';
  if (!html || (again && !navigator.userActivation?.isActive)) return;
  requestAnimationFrame(() => {
    const r = n.getBoundingClientRect();
    if (r.top < 0 || r.bottom > innerHeight) n.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
    n.classList.remove('notice-pulse'); void n.offsetWidth; n.classList.add('notice-pulse');
  });
}
const fail = (what) => (err) => notice(`${what}: ${esc(err.code || err.message)}`, 'err');
// Only touch the DOM when the markup actually changed, so buttons aren't swapped out under someone's finger.
function setHtml(el, html) {
  if (el._html === html) return;
  el._html = html;
  // If you're typing in a box that gets redrawn, keep the cursor in it
  const a = document.activeElement, keep = a && a.id && el.contains(a) ? a.id : null;
  el.innerHTML = html;
  if (keep) document.getElementById(keep)?.focus();
}
// Smooth changes between phases. When the scene key changes (a new singer, voting opening, the score going up,
// the intermission...), the browser fades from the old view to the new one. If the same singer stays on stage
// their photo and name glide into place. Small updates (vote counts, timers) never animate.
// Browsers without view transitions just swap, and so does anyone who asked their device for reduced motion.
const canAnimate = typeof document.startViewTransition === 'function' && !matchMedia('(prefers-reduced-motion: reduce)').matches;
let sceneTurn = 0;
function setScene(el, html, scene, after) {
  const prev = el._scene;
  el._scene = scene;
  const run = () => { setHtml(el, html); after?.(); if (SCREEN) requestAnimationFrame(() => npFit()); };
  // While the old screen is tumbling out, later redraws of the same scene just wait their turn
  if (el._exitTimer) {
    if (prev === scene) { el._pending = run; return; }
    clearTimeout(el._exitTimer); el._exitTimer = null;
  }
  // Going to the singers slide: what's on screen tumbles away piece by piece (like the Canva deck), then the photos come in
  if (canAnimate && el.id === 'screen' && /^singers\|/.test(scene) && prev !== undefined && prev !== scene && !document.hidden) {
    const items = [...el.querySelectorAll('main > * > *, .join-box, .screen-top')].filter((x) => x.offsetWidth);
    items.forEach((x, i) => { x.style.setProperty('--k', i); x.classList.add('tumble-out', i % 2 ? 'tl' : 'tr'); });
    el._pending = run;
    el._exitTimer = setTimeout(() => { el._exitTimer = null; const go = el._pending; el._pending = null; go(); }, 450 + items.length * 110 + 300);
    return;
  }
  if (!canAnimate || prev === undefined || prev === scene || document.hidden) return run();
  // Judge to judge: "Introducing your judges:" and the footer stay put; only the judge changes
  const kind = /^pre-/.test(prev) && /^pre-/.test(scene) ? 'vt-cycle' : /^finale-/.test(prev) || /^finale-/.test(scene) ? 'vt-snap' : /^judges-[1-9]/.test(prev) && /^judges-[1-9]/.test(scene) ? 'vt-judges'
    : prev.split('|')[0] === scene.split('|')[0] ? 'vt-phase' : 'vt-swap';
  const root = document.documentElement, turn = ++sceneTurn;
  root.classList.remove('vt-phase', 'vt-swap', 'vt-snap', 'vt-judges', 'vt-cycle');
  root.classList.add(kind);
  const vt = document.startViewTransition(run);
  vt.ready.catch(() => {}); // a newer scene cut this one short: not an error
  vt.finished.finally(() => { if (turn === sceneTurn) root.classList.remove(kind); });
}
const performers = () => config.performers || [];
const judges = () => config.judges || [];
const judgeId = L.judgeId;
const perfById = (id) => performers().find((p) => p.id === id);
// The main host (the site owner) plus anyone they add in Setup → Hosts. Everything host-only checks isOwner();
// only the main host can change who the hosts are.
const isMainHost = () => !!user && user.uid === OWNER_UID;
let hostEmails = null, hostOk = false, hostStop = null; // voice/hosts { emails }, readable by hosts only
const isOwner = () => isMainHost() || (!!user && hostOk);
const myEmail = () => (user?.email || '').toLowerCase();
const isJudge = () => !!user && !isOwner() && (config.judgeEmails || []).includes(myEmail());
// Singers: the host adds a singer's Google email in Performers. That saves voiceSingerAccess/{email} { pid, first, last },
// which only hosts and that singer can read (emails stay out of the public voice/config).
let singerDoc = undefined, singerStop = null; // my access doc: undefined = loading, null = not a singer
const isSinger = () => !!user && !isOwner() && !isJudge() && !!singerDoc?.pid && !!perfById(singerDoc.pid);
// Host: "View as" another role. Only changes what's drawn; votes and scores made there stay on this screen.
let viewAs = ''; // '' = host, 'judge:<email>', 'singer:<pid>', 'audience'
let previewVotes = {}, previewScores = {}; // what the host tried in a preview, never saved
const viewRole = () => (isOwner() && !SCREEN && viewAs ? viewAs.split(':')[0] : '');
const viewId = () => viewAs.slice(viewAs.indexOf(':') + 1);
const myPid = () => (viewRole() === 'singer' ? viewId() : viewRole() ? null : isSinger() ? singerDoc.pid : null);
const judgeEmail = () => (viewRole() === 'judge' ? viewId() : myEmail());
const judgeScores = () => (viewRole() !== 'judge' ? myScores
  : { ...Object.fromEntries(jscores.filter((j) => j.email === viewId()).map((j) => [j.pid, j])), ...previewScores });
const votesMine = () => (viewRole() ? previewVotes : myVotes);
let myDetails = undefined; // singer: voiceSingers/{pid}, their sign-up answers (undefined = loading, null = not filled in yet)
let editingDetails = false;
let formPreview = false; // host: Setup > Preview the sign-up form (nothing is saved)
const myPhotos = {}; // singer: n -> data URL
let singerAccess = [], singerAccessLoaded = false, singerAccessErr = ''; // host: [{ email, pid, first, last }]
let singerDetails = {}; // host: pid -> sign-up answers
let notes = []; // voiceNotes: host sees every change notice; a singer sees the ones about them
let formHighlight = new Set(); // singer: answers to highlight on their form (from "View details" on a change notice)
const singerEmailFor = (pid) => singerAccess.find((a) => a.pid === pid)?.email || '';
// Everyone whose audience votes count: checked-in audience, plus singers (they vote on everyone else)
const voterIds = () => new Set([...audience.map((a) => a.id), ...Object.values(singerDetails).map((d) => d.uid).filter(Boolean)]);
const fmt = L.fmt;
const r2 = L.r2;
const fmtScore = (n) => (n == null ? '–' : Number.isInteger(n) ? String(n) : n.toFixed(1));
const newId = () => Math.random().toString(36).slice(2, 10).replace(/[^a-z0-9]/g, 'x');
// ?emulator&fast (tests only): the timers run 5 times quicker, so tests don't sit waiting on the real clock
const FAST = params.has('emulator') && params.has('fast');
const ROTATE_MS = (FAST ? 12 : 60) * 1000; // a new venue code every minute
const GRACE_MS = (FAST ? 6 : 30) * 1000; // the old code still works this long after it changes
const newCode = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => CODE_CHARS[n % CODE_CHARS.length]).join('');
// ---- photos: loaded on demand and kept live; renders pick them up when they arrive
const photos = {}; // id -> data URL ('' = none)
let photosVersion = 0;
function photo(id) {
  if (!id || !fs) return '';
  if (!(id in photos)) {
    photos[id] = '';
    fs.onSnapshot(fs.doc(db, 'voicePhotos', id), (snap) => {
      const data = snap.data()?.data || '';
      if (data === photos[id]) return;
      photos[id] = data;
      photosVersion++;
      scheduleRender();
    }, () => {});
  }
  return photos[id];
}
// A round picture, or initials when there's no photo yet
function avatar(id, name, cls = '') {
  const src = photo(id);
  const initials = String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
  return src ? `<img class="avatar ${cls}" src="${src}" alt="">` : `<span class="avatar initials ${cls}" aria-hidden="true">${esc(initials)}</span>`;
}
// ---- flags: "Penticton, BC" -> 🇨🇦, "Punjab, India" -> 🇮🇳 (from the last part of the hometown)
const PROVINCES = ['bc', 'ab', 'sk', 'mb', 'on', 'qc', 'nb', 'ns', 'pe', 'pei', 'nl', 'yt', 'nt', 'nu', 'british columbia', 'alberta',
  'saskatchewan', 'manitoba', 'ontario', 'quebec', 'québec', 'new brunswick', 'nova scotia', 'prince edward island',
  'newfoundland', 'newfoundland and labrador', 'yukon', 'northwest territories', 'nunavut'];
let regionCodes = null;
function regionCode(place) {
  if (!regionCodes) {
    regionCodes = { usa: 'US', us: 'US', america: 'US', uk: 'GB', england: 'GB', scotland: 'GB', wales: 'GB', korea: 'KR', 'south korea': 'KR' };
    try {
      const dn = new Intl.DisplayNames(['en'], { type: 'region' });
      for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
        const code = String.fromCharCode(a, b);
        try { const n = dn.of(code); if (n && n !== code) regionCodes[n.toLowerCase()] ??= code; } catch { /* not a region */ }
      }
    } catch { /* old browser: no auto flags */ }
    for (const p of PROVINCES) regionCodes[p] = 'CA';
  }
  const last = String(place || '').split(',').pop().trim().toLowerCase().replace(/\.$/, '');
  return regionCodes[last] || '';
}
const hasFlag = L.hasFlag;
function flagFor(place) {
  if (!place || hasFlag(place)) return '';
  const code = regionCode(place);
  return code ? codeToFlag(code) : '';
}
const codeToFlag = L.codeToFlag;
// A performer's flag: the country picked in the Singers tab ('none' hides it), else guessed from the hometown
const performerFlag = (p) => (p?.flag === 'none' ? '' : p?.flag ? codeToFlag(p.flag) : flagFor(p?.hometown));
const placeWithFlag = (p) => { const f = performerFlag(p); return p?.hometown ? `${p.hometown}${f ? ` ${f}` : ''}` : ''; };
// Every country for the Setup flag picker: [{ code, name, flag, terms }]
let countryList = null;
function countries() {
  if (countryList) return countryList;
  const skip = new Set(['EU', 'EZ', 'UN', 'XA', 'XB', 'QO', 'ZZ', 'AC', 'CP', 'CQ', 'DG', 'EA', 'IC', 'TA']);
  const extra = { US: 'usa america', GB: 'uk england scotland wales britain', KR: 'korea', AE: 'uae emirates', CZ: 'czech republic' };
  countryList = [];
  try {
    const dn = new Intl.DisplayNames(['en'], { type: 'region' });
    for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
      const code = String.fromCharCode(a, b);
      if (skip.has(code)) continue;
      let name; try { name = dn.of(code); } catch { continue; }
      if (!name || name === code) continue;
      countryList.push({ code, name, flag: codeToFlag(code), terms: `${name} ${extra[code] || ''} ${code}`.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '') });
    }
  } catch { /* old browser */ }
  countryList.sort((x, y) => x.name.localeCompare(y.name));
  return countryList;
}
function searchCountries(q) {
  q = q.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (!q) return countries();
  const rank = (c) => {
    const words = c.terms.split(/[\s(),.-]+/);
    return words.includes(q) ? 0 : c.name.toLowerCase().startsWith(q) ? 1 : words.some((w) => w.startsWith(q)) ? 2 : c.terms.includes(q) ? 3 : 9;
  };
  return countries().map((c) => [rank(c), c]).filter(([r]) => r < 9).sort((x, y) => x[0] - y[0]).map(([, c]) => c);
}
const perfNumber = (id) => performers().findIndex((p) => p.id === id) + 1;
// "“Song” · Artist" for small spots (phones, judge cards)
const songLine = (p) => [p.song ? `“${esc(p.song)}”` : '', p.artist ? esc(p.artist) : ''].filter(Boolean).join(' · ');

const joinUrl = (code) => `${location.origin}${location.pathname}?code=${encodeURIComponent(code || '')}`;
const secondsLeft = () => L.secondsLeft(live.phase, live.endsAt?.toMillis?.(), Date.now());
const countdownText = () => { const s = secondsLeft(); return s == null ? '' : L.mmss(s); };

const PHASE_LABEL = { preshow: 'Before the show', performing: 'Performing', voting: 'Audience voting open', closed: 'Voting closed', intermission: 'Intermission', between: 'Between singers', finale: 'Results finale', singers: 'Singers slide', prizes: 'Prize pool slide', judges: 'Introducing the judges' };
const cleanBreakMins = L.cleanBreakMins;
let breakMins = cleanBreakMins(localStorage.getItem('voice-break-mins')) || 5;
const clockAt = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const breakEndsText = () => { const n = cleanBreakMins($('breakMins')?.value ?? breakMins); return n ? `ends at ${clockAt(Date.now() + n * 60000)}` : 'enter 1–90 minutes'; };
// Intermission: "We'll resume the show in about 5 minutes!", counting down by itself
const resumeLeftMs = () => (live.phase === 'intermission' && live.resumeAt ? Math.max(0, live.resumeAt.toMillis() - Date.now()) : null);
const resumeText = () => L.resumeText(resumeLeftMs());
const resumeClock = () => L.mmss(Math.ceil((resumeLeftMs() ?? 0) / 1000));
const onBreak = () => !live.current && live.phase === 'intermission';
const onSingers = () => !live.current && live.phase === 'singers'; // the "31 amazing singers" slide
const onPrizes = () => !live.current && live.phase === 'prizes'; // the "Prize pool:" slide
// "Introducing your judges": step 0 is the heading on its own, then one click per judge (in the Judges tab's order)
const onJudges = () => !live.current && live.phase === 'judges';
// Stage cleared once the show is going: the big screen shows the logo and who's next (not the pre-show slides)
const onBetween = () => !live.current && live.phase === 'between';
// Pre-show mode: nobody on stage and the slides looping (the Live tab's Pre-show / Show switch)
const preshowMode = () => !live.current && (live.phase || 'preshow') === 'preshow';
const judgeList = () => judges().filter((j) => (j.name || '').trim()).map((j) => ({ ...j, id: judgeId(j) }));
function judgesMove(dir) {
  const i = L.judgesStep(judgeList().length, live.step, dir);
  if (i != null) setLive({ step: i });
}
// The prizes set in Setup → Prize pool: one per place that has a name or a picture
const prizeTitle = () => (config.prizeTitle ?? '').trim() || 'Prize pool:';
const prizeList = () => [1, 2, 3].map((n) => ({ n, name: (config.prizes?.[n - 1]?.name || '').trim(), pic: photo(`prize${n}`) })).filter((p) => p.name || p.pic);

// ---------------------------------------------------------------- scoring (host)
function scoreFor(pid) {
  return L.scoreFor(pid, { votes, jscores, judges: judges(), audienceWeight: config.audienceWeight, voters: voterIds() });
}

// ---------------------------------------------------------------- host actions
const setLive = (data) => fs.setDoc(fs.doc(db, 'voice', 'live'), data, { merge: true }).catch(fail("Couldn't update the stage"));
const setConfig = (data) => fs.setDoc(fs.doc(db, 'voice', 'config'), data, { merge: true }).catch(fail("Couldn't save"));

function startPerformer(pid) {
  const opened = [...new Set([...(live.opened || []), pid])];
  return setLive({ current: pid, phase: 'performing', opened, endsAt: null, resumeAt: null });
}
function openVoting() {
  return setLive({ phase: 'voting', endsAt: voteSeconds ? fs.Timestamp.fromMillis(Date.now() + voteSeconds * 1000) : null });
}
const closeVoting = () => setLive({ phase: 'closed', endsAt: null });
// The welcome screen's line when check-in is closed: before anyone has sung it's the start of the show;
// once the show is under way (the stage was just cleared), it names who's singing next, and says nothing once everyone has sung
function upNextText() {
  if (!(live.opened || []).length) return 'The show is about to begin.';
  const nxt = nextPerformer();
  return nxt ? `Up next: ${esc(nxt.name)}` : '';
}
const nextPerformer = () => L.nextPerformer(performers(), live.current, live.opened || []);

// ---------------------------------------------------------------- results finale
// The host locks in the ranking when the finale starts (kept in voice/secret, which only the host can read), so a late
// score change can't reshuffle it mid-reveal. The top 10 and top 5 are shown in running order, so they give nothing away.
const inFinale = () => !live.current && live.phase === 'finale';
const PLACE = L.PLACE;
const ranking = () => L.ranking(performers(), live.opened || [], scoreFor);
const buildFinale = () => L.buildFinale(performers().map((p) => p.id), ranking().map((r) => r.p.id));
// Slides: results coming shortly, top 10, top 5, 3rd, 2nd, 1st, thank you (the top lists only when there are more singers than that)
const finaleSteps = () => L.finaleSteps(secret?.finale);
const finaleItems = (step) => L.finaleItems(secret?.finale, step);
const finalePid = (step, k) => L.finalePid(secret?.finale, step, k);
const finaleName = (pid) => perfById(pid)?.name || '?';
const finaleStepLabel = (step, shown) => L.finaleStepLabel(secret?.finale, step, shown, finaleName);
const finaleNextLabel = () => L.finaleNextLabel(secret?.finale, live.step, live.shown, finaleName);
async function startFinale() {
  const ranked = ranking();
  const warn = L.finaleWarnings(ranked, live.phase === 'voting');
  if (!confirm(`Start the results finale? This locks in the ranking as it is now.${warn.length ? `\n\n${warn.join('\n')}` : ''}`)) return;
  try {
    await fs.updateDoc(fs.doc(db, 'voice', 'secret'), { finale: buildFinale() });
    await setLive({ current: null, phase: 'finale', step: 0, shown: 0, endsAt: null, resumeAt: null });
  } catch (err) { fail("Couldn't start the finale")(err); }
}
// One click = one reveal (a name on the top lists, the winner on a place slide), then on to the next slide
function finaleMove(dir) {
  const r = L.finaleMove(secret?.finale, live.step, live.shown, dir);
  if (r) setLive(r);
}

// The big screen's finale slides
const TROPHY = { 1: ['#fff7cf', '#f7c948', '#b07a12', '#5e3d05'], 2: ['#ffffff', '#d9dde2', '#8f969e', '#4a4f56'], 3: ['#ffe1c7', '#d98d55', '#8a4b22', '#4a2410'] };
function trophySvg(n) {
  const [hi, mid, lo, dk] = TROPHY[n];
  return `<svg class="fin-trophy" viewBox="0 0 200 250" aria-hidden="true"><defs>
    <linearGradient id="tg${n}" x1="0" x2="1"><stop offset="0" stop-color="${lo}"/><stop offset=".28" stop-color="${hi}"/><stop offset=".5" stop-color="${mid}"/><stop offset=".72" stop-color="${hi}"/><stop offset="1" stop-color="${dk}"/></linearGradient>
    <linearGradient id="tb${n}" x1="0" x2="1"><stop offset="0" stop-color="#1c1312"/><stop offset=".5" stop-color="#4a3530"/><stop offset="1" stop-color="#140d0c"/></linearGradient></defs>
    <path d="M50 40 C8 38 10 112 64 120" fill="none" stroke="url(#tg${n})" stroke-width="11" stroke-linecap="round"/>
    <path d="M150 40 C192 38 190 112 136 120" fill="none" stroke="url(#tg${n})" stroke-width="11" stroke-linecap="round"/>
    <path d="M42 22 H158 V58 C158 112 128 140 100 142 C72 140 42 112 42 58 Z" fill="url(#tg${n})"/>
    <ellipse cx="100" cy="23" rx="58" ry="6" fill="${dk}" opacity=".55"/>
    <path d="M91 140 H109 L113 176 H87 Z" fill="url(#tg${n})"/>
    <rect x="64" y="174" width="72" height="12" rx="3" fill="url(#tg${n})"/>
    <rect x="52" y="186" width="96" height="52" rx="4" fill="url(#tb${n})"/>
    <rect x="76" y="200" width="48" height="22" rx="2" fill="url(#tg${n})"/></svg>`;
}
let lastShown = null; // [slide, shown] last drawn
function finaleSlide() {
  if (!secret?.finale) return '<div class="slide fin"></div>';
  const steps = finaleSteps(), i = Math.min(live.step || 0, steps.length - 1), k = live.shown || 0, step = steps[i];
  // Only what was just revealed animates in; redraws for other reasons (a photo loading) don't replay it
  const entering = !lastShown || lastShown[0] !== i;
  const fresh = !entering && k > lastShown[1] ? k - 1 : -1;
  if (!lastShown || lastShown[0] !== i || lastShown[1] !== k) lastShown = [i, k];
  const foot = `<div class="slide-foot">${followFoot()}</div>`;
  if (step === 'soon' || step === 'thanks') {
    return `<div class="slide fin fin-${step}${entering ? ' enter' : ''}"><div class="fin-center">
      <img class="fin-logo" src="img/voice-ubco-2027-logo.png" alt="The Voice UBCO 2027">
      <h1 class="fin-big">${step === 'soon' ? 'Results coming shortly' : 'Thank you for attending'}</h1></div>${foot}</div>`;
  }
  if (step === 'top10' || step === 'top5') {
    const list = secret.finale[step];
    return `<div class="slide fin fin-top n${list.length}${entering ? ' enter' : ''}">
      <h2 class="fin-head">The top ${list.length} <span>(unordered)</span></h2>
      <div class="fin-grid">${list.map((pid, j) => {
        const p = perfById(pid);
        if (j >= k || !p) return '<div class="fin-cell hidden"><span class="fin-pic q">?</span><span class="fin-name">&nbsp;</span></div>';
        return `<div class="fin-cell${j === fresh ? ' pop' : ''}">${avatar(p.id, p.name, 'fin-pic')}<span class="fin-name">${esc(p.name)}</span></div>`;
      }).join('')}</div>${foot}</div>`;
  }
  const n = Number(step[1]), p = perfById(finalePid(step, 0));
  const trophy = photo(`trophy${n}`) ? `<img class="fin-trophy" src="${photo(`trophy${n}`)}" alt="">` : trophySvg(n);
  const prize = photo(`prize${n}`) ? `<img class="fin-prize" src="${photo(`prize${n}`)}" alt="">` : '';
  return `<div class="slide fin fin-place place-${n}${entering ? ' enter' : ''}">
    <div class="fin-podium">
      <div class="fin-cup">${trophy}<span class="fin-rank">${PLACE[n].toUpperCase()}</span></div>${prize}
    </div>
    <div class="fin-winner${k ? (fresh === 0 ? ' pop' : '') : ' hidden'}">
      ${k && p ? `${avatar(p.id, p.name, 'fin-win-pic')}<span class="fin-win-name">${esc(p.name)}</span>` : '<span class="fin-win-pic q">?</span><span class="fin-win-name">&nbsp;</span>'}
    </div>
    ${n === 1 && k ? '<canvas class="confetti" aria-hidden="true"></canvas>' : ''}
    ${foot}
  </div>`;
}
// Streamers and confetti for the winner, falling for as long as the slide is up
function startConfetti() {
  const c = document.querySelector('#screen canvas.confetti');
  if (!c || c._running) return;
  c._running = true;
  const ctx = c.getContext('2d');
  const colors = ['#ff2d55', '#ffd60a', '#30d158', '#0a84ff', '#bf5af2', '#ff9f0a', '#64d2ff', '#ffffff'];
  let W = 0, H = 0;
  const size = () => { W = c.width = c.clientWidth * devicePixelRatio; H = c.height = c.clientHeight * devicePixelRatio; };
  size();
  const bits = Array.from({ length: 220 }, (_, i) => ({
    x: Math.random(), y: -Math.random() * 1.2, v: 0.12 + Math.random() * 0.22, sway: Math.random() * 6.28, spin: Math.random() * 6.28,
    w: 6 + Math.random() * 8, h: i % 5 === 0 ? 34 + Math.random() * 30 : 10 + Math.random() * 8, color: colors[i % colors.length],
  }));
  let last = performance.now();
  const frame = (now) => {
    if (!c.isConnected) return;
    if (c.clientWidth * devicePixelRatio !== W) size();
    const dt = Math.min(50, now - last) / 1000; last = now;
    ctx.clearRect(0, 0, W, H);
    const s = H / 900;
    for (const b of bits) {
      b.y += b.v * dt; b.sway += dt * 2.2; b.spin += dt * 5;
      if (b.y > 1.1) { b.y = -0.1; b.x = Math.random(); }
      ctx.save();
      ctx.translate((b.x + Math.sin(b.sway) * 0.015) * W, b.y * H);
      ctx.rotate(b.spin);
      ctx.scale(Math.cos(b.spin * 1.3), 1);
      ctx.fillStyle = b.color;
      ctx.fillRect(-b.w * s / 2, -b.h * s / 2, b.w * s, b.h * s);
      ctx.restore();
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

// The Music app on the big screen's Mac: what's playing, and smooth fades
function musicRow() {
  const m = musicStatus();
  const note = (t) => `<div class="music-row"><span class="np-mini muted">♪ ${t}</span></div>`;
  if (!m) return note('Music: open the big screen on the Mac to connect.');
  if (!m.helper) return note("Music: the helper isn't running on the big-screen Mac. See Setup → Music on the big screen.");
  if (m.error) return note(`Music: the helper is running but can't read the Music app. ${esc(m.error)}`);
  if (!m.title) return note('Music: connected. Nothing playing in the Music app.');
  return m.playing
    ? `<div class="music-row"><span class="np-mini">♪ <b>${esc(m.title)}</b>${m.artist ? ` · ${esc(m.artist)}` : ''}</span>
      <button class="btn" data-act="music-out"${m.fading ? ' disabled' : ''}>${m.fading ? 'Fading out…' : 'Fade out music'}</button></div>`
    : `<div class="music-row"><span class="np-mini muted">♪ Paused: ${esc(m.title)}</span>
      <button class="btn" data-act="music-in">Fade music in</button></div>`;
}

// ---------------------------------------------------------------- host: Live tab
// Voting timer in seconds, typed like the intermission length; 0 = no timer, the host closes it
const cleanVoteSecs = L.cleanVoteSecs;
const voteTimerText = () => { const n = cleanVoteSecs($('voteSeconds')?.value ?? voteSeconds); return n == null ? 'enter 0–600 seconds' : n ? 'then voting closes itself' : 'no timer: you close it'; };
const timerPick = () => `<span class="break-group"><label class="break-len">Timer <input id="voteSeconds" type="number" inputmode="numeric" min="0" max="600" step="5" value="${voteSeconds}" aria-label="Voting timer in seconds"> sec</label>
      <span class="break-ends" data-vote-timer>${voteTimerText()}</span></span>`;
const ICON_PAUSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="4.5" width="4.2" height="15" rx="1.3"/><rect x="13.8" y="4.5" width="4.2" height="15" rx="1.3"/></svg>';
const ICON_PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 4.8v14.4c0 .9 1 1.4 1.7.9l10.4-7.2c.6-.4.6-1.4 0-1.8L9.7 3.9C9 3.4 8 3.9 8 4.8z"/></svg>';
function preshowControls() {
  const list = cycleList(), on = cycleNow(), paused = !!live.slidePaused;
  const why = (id) => (config.slideOff || []).includes(id) ? 'Switched off in Setup → Pre-show slides' : 'Nothing to show on it yet';
  return `<div class="ps-row">
      <button class="ps-play" data-act="slide-pause" aria-label="${paused ? 'Play the slides' : 'Pause on this slide'}" title="${paused ? 'Play' : 'Pause'}">${paused ? ICON_PLAY : ICON_PAUSE}</button>
      <div class="seg slide-seg" data-seg="slide" role="group" aria-label="Jump to a slide"><span class="seg-pill" aria-hidden="true"><i data-ps-bar></i></span>
        ${SLIDES.map(([id, label]) => {
          const ok = list.some((x) => x.id === id);
          return `<button class="${id === on.id ? 'on' : ''}" data-act="slide-go" data-id="${id}"${ok ? '' : ` disabled title="${why(id)}"`}>${esc(label)}</button>`;
        }).join('')}
      </div>
    </div>`;
}
// A rounded "pill" behind the chosen button of a switch, gliding from the old choice to the new one
const segAt = {};
function placeSegs(root = document) {
  for (const seg of root.querySelectorAll('.seg[data-seg]')) {
    const pill = seg.querySelector('.seg-pill'), on = seg.querySelector('button.on');
    if (!pill) continue;
    if (!on || !seg.offsetWidth) { pill.style.opacity = '0'; continue; }
    const to = { x: on.offsetLeft, y: on.offsetTop, w: on.offsetWidth, h: on.offsetHeight };
    const from = segAt[seg.dataset.seg];
    const put = (r) => { pill.style.transform = `translate(${r.x}px, ${r.y}px)`; pill.style.width = `${r.w}px`; pill.style.height = `${r.h}px`; };
    pill.style.opacity = '1';
    if (from && (from.x !== to.x || from.y !== to.y || from.w !== to.w) && canAnimate) {
      pill.style.transition = 'none'; put(from); void pill.offsetWidth; pill.style.transition = ''; put(to);
    } else { pill.style.transition = 'none'; put(to); void pill.offsetWidth; pill.style.transition = ''; }
    segAt[seg.dataset.seg] = to;
  }
}
// Clicked: the pill moves at once, before the change comes back from the database
function segMove(b) {
  const seg = b.closest('.seg');
  if (!seg) return;
  for (const x of seg.querySelectorAll('button')) x.classList.toggle('on', x === b);
  placeSegs(seg.parentElement);
}
addEventListener('resize', () => placeSegs());
// The host's slide switch follows the big screen round the loop, and its pill fills up as each slide plays
function syncSlideSeg() {
  const seg = document.querySelector('#liveNow .slide-seg');
  if (!seg || !preshowMode()) return;
  const on = cycleNow();
  const cur = seg.querySelector('button.on');
  if (cur?.dataset.id !== on.id) {
    const b = seg.querySelector(`button[data-id="${on.id}"]`);
    if (b) { for (const x of seg.querySelectorAll('button')) x.classList.toggle('on', x === b); placeSegs(seg.parentElement); }
  }
  const bar = seg.querySelector('[data-ps-bar]');
  if (bar) bar.style.width = `${(on.paused ? 0 : on.into) * 100}%`;
}

function renderLive() {
  const el = $('tab-live');
  if (!el.querySelector('#liveNow')) el.innerHTML = '<div id="liveNow"></div><div id="liveStats"></div><div id="liveOrder"></div>';
  const cur = perfById(live.current);
  const phase = live.phase || 'preshow';
  const next = nextPerformer();
  const pre = preshowMode();
  const modeSeg = `<div class="seg mode-seg" data-seg="mode" role="group" aria-label="Big screen mode"><span class="seg-pill" aria-hidden="true"></span>
    <button class="${pre ? 'on' : ''}" data-act="mode-preshow" aria-pressed="${pre}">Pre-show</button><button class="${pre ? '' : 'on'}" data-act="mode-show" aria-pressed="${!pre}">Show</button></div>`;

  let controls = '';
  if (pre) {
    controls = preshowControls();
  } else if (inFinale()) {
    const steps = finaleSteps(), i = live.step || 0, k = live.shown || 0;
    const nxt = finaleNextLabel();
    // Who the next click reveals, so the host can say it out loud (only on this screen)
    const upPid = k < finaleItems(steps[i]) ? finalePid(steps[i], k) : null, up = upPid && perfById(upPid);
    const upCard = up ? `<div class="fin-up">${avatar(up.id, up.name, 'md')}<div><span class="k">Next reveal${/^p\d$/.test(steps[i]) ? ` · ${PLACE[steps[i][1]]} place` : ''}</span>
      <b class="fin-up-name">${esc(up.name)}</b>${up.song || up.artist ? `<span class="fin-up-song">${up.song ? `“${esc(up.song)}”` : ''}${up.artist ? ` by ${esc(up.artist)}` : ''}</span>` : ''}</div></div>` : '';
    controls = `<p class="fin-now">On screen: <b>${esc(finaleStepLabel(steps[i], k))}</b> <span class="muted">(slide ${i + 1} of ${steps.length})</span></p>${upCard}
      ${nxt ? `<button class="btn primary big-btn" data-act="fin-next">${esc(nxt)} ▶</button>` : '<p class="muted">That\'s the end of the finale.</p>'}
      <button class="btn" data-act="fin-back"${i === 0 && k === 0 ? ' disabled' : ''}>◀ Back</button>`;
  } else if (onBreak()) {
    controls = `<span class="countdown big-count" data-resume-clock></span><span class="muted">left on the break</span>
      <button class="btn" data-act="more-break">+1 minute</button>
      <button class="btn" data-act="sound" title="Plays on the big screen">🔊 Play sound again</button>`;
  } else if (onSingers()) {
    controls = `<p class="muted">The big screen is showing all ${performers().length} singers.</p>`;
  } else if (onPrizes()) {
    controls = `<p class="muted">The big screen is showing the prize pool.</p>`;
  } else if (onJudges()) {
    const js = judgeList(), i = Math.min(live.step || 0, js.length), nx = js[i];
    controls = `<p class="fin-now">On screen: <b>${i ? esc(js[i - 1].name) : '"Introducing your judges:" on its own'}</b> <span class="muted">(${i} of ${js.length} judges shown)</span></p>
      ${nx ? `<div class="fin-up">${avatar(nx.id, nx.name, 'md')}<div><span class="k">Next reveal</span><b class="fin-up-name">${esc(nx.name)}</b>${nx.title ? `<span class="fin-up-song">${esc(nx.title)}</span>` : ''}</div></div>
      <button class="btn primary big-btn" data-act="judges-next">Reveal ${esc(nx.name)} ▶</button>` : '<p class="muted">Every judge has been introduced.</p>'}
      <button class="btn" data-act="judges-back"${i ? '' : ' disabled'}>◀ Back</button>`;
  } else if (onBetween()) {
    controls = `<p class="muted">The big screen shows the welcome slide${next ? ` with <b>Next up: ${esc(next.name)}</b>` : ''}.</p>`;
    if (!performers().length) controls = `<p class="muted">Add your performers in <b>Performers</b> first.</p>`;
  } else if (!cur) {
    controls = performers().length
      ? `<p class="muted">Nobody's on stage. Start with the first singer when you're ready.</p><p class="muted small">Until then the big screen cycles through the pre-show slides (Setup → Pre-show slides).</p>`
      : `<p class="muted">Add your performers in <b>Performers</b> first.</p>`;
  } else if (phase === 'performing') {
    controls = `<button class="btn primary big-btn" data-act="open">Song's over: open audience voting</button>${timerPick()}`;
  } else if (phase === 'voting') {
    controls = `<button class="btn danger big-btn" data-act="close">Close voting</button>
      ${live.endsAt ? '<span class="countdown big-count" data-countdown></span>' : ''}`;
  } else if (phase === 'closed') {
    controls = `<button class="btn" data-act="open">Reopen voting</button>${timerPick()}`;
  }
  const nextBtn = next ? `<button class="btn ${cur && phase !== 'closed' ? '' : 'primary'}" data-act="start" data-pid="${next.id}">Next: ${esc(next.name)} ▶</button>` : '';
  const onSlide = onSingers() || onPrizes() || onJudges();
  const started = showStarted();
  const toPreshow = inFinale() ? '<button class="btn ghost" data-act="preshow" title="Back to the pre-show slides">End finale</button>'
    : cur || onBreak() || onSlide ? `<button class="btn ghost" data-act="clear" title="The big screen shows the logo and who's next">${onBreak() ? 'End intermission' : 'Clear stage'}</button>` : '';
  const singersBtn = !cur && !onBreak() && !inFinale() && !onSingers() && performers().length ? `<button class="btn" data-act="singers" title="Every singer's photo around &quot;${performers().length} amazing singers&quot;">Singers slide 🎤</button>` : '';
  const judgesBtn = !cur && !onBreak() && !inFinale() && !onJudges() && judgeList().length ? '<button class="btn" data-act="judges" title="&quot;Introducing your judges&quot;, then one judge per click">Introduce judges 🎙️</button>' : '';
  const prizesBtn = !cur && !onBreak() && !inFinale() && !onPrizes() && prizeList().length ? '<button class="btn" data-act="prizes" title="The prizes for 1st, 2nd and 3rd (set them in Setup → Prize pool)">Prize pool slide 🎁</button>' : '';
  const finaleBtn = inFinale() || phase === 'voting' || !(live.opened || []).length ? '' : '<button class="btn" data-act="finale">Results finale 🏆</button>';
  const breakBtn = onBreak() || inFinale() || phase === 'voting' || !performers().length ? '' : `<span class="break-group"><button class="btn" data-act="intermission">Intermission ☕</button>
      <label class="break-len"><input id="breakMins" type="number" inputmode="numeric" min="1" max="90" step="1" value="${breakMins}" aria-label="Intermission length in minutes"> min</label>
      <span class="break-ends" data-break-ends>${breakEndsText()}</span></span>`;

  setScene($('liveNow'), `<article class="card now">
      <div class="now-head">${modeSeg}
        ${pre ? '' : `<span class="phase phase-${phase}">${cur || onBreak() || inFinale() || onSingers() || onPrizes() || onJudges() || onBetween() ? PHASE_LABEL[phase] : 'Stage empty'}</span>`}${config.testData ? '<span class="phase test-pill">Test data</span>' : ''}
      </div>
      ${pre ? '' : `<div class="now-who">${cur ? avatar(cur.id, cur.name, 'lg') : ''}<h2 class="now-name">${cur ? esc(cur.name) : onBreak() ? 'Intermission time' : inFinale() ? 'The results' : onSingers() ? `${performers().length} amazing singer${performers().length === 1 ? '' : 's'}` : onPrizes() ? esc(prizeTitle().replace(/:$/, '')) : onJudges() ? 'Introducing your judges' : onBetween() && next ? `Next up: ${esc(next.name)}` : '—'}</h2></div>`}
      ${cur && songLine(cur) ? `<p class="now-song">${songLine(cur)}</p>` : ''}
      <div class="actions${pre ? ' ps-actions' : ''}">${controls}</div>
      ${cur ? trackRow() : ''}
      ${pre ? '' : `<div class="actions sub-actions">${inFinale() ? '' : nextBtn}${judgesBtn}${singersBtn}${prizesBtn}${breakBtn}${finaleBtn}${toPreshow}</div>`}
      ${musicRow()}
    </article>`, `${pre ? 'preshow' : inFinale() ? 'finale' : onBreak() ? 'break' : onSingers() ? 'singers' : onPrizes() ? 'prizes' : onJudges() ? 'judges' : cur?.id || 'empty'}|${phase}`, placeSegs);
  placeSegs();

  // Live numbers for whoever's on stage
  if (cur) {
    const s = scoreFor(cur.id);
    setHtml($('liveStats'), `<article class="card">
      <div class="stats">
        <div class="stat"><span class="k">Audience</span><span class="v">${fmt(s.audienceAvg)}</span><span class="d">${s.audienceVotes} of ${audience.length} voted</span></div>
        ${s.judges.map((j) => `<div class="stat"><span class="k">${esc(j.name)}</span><span class="v">${fmtScore(j.score)}</span><span class="d">${j.score == null ? 'not scored yet' : `weight ${j.weight}`}</span></div>`).join('')}
        <div class="stat total"><span class="k">Final</span><span class="v">${fmt(s.final)}</span><span class="d">${s.complete ? 'all in' : 'so far'}</span></div>
      </div>
      ${histogram(cur.id)}
    </article>`);
  } else setHtml($('liveStats'), '');

  setHtml($('liveOrder'), `<article class="card">
    <h3>Running order</h3>
    <ol class="order">${performers().map((p) => {
      const done = (live.opened || []).includes(p.id);
      const now = p.id === live.current;
      const s = done ? scoreFor(p.id) : null;
      return `<li class="${now ? 'now' : done ? 'done' : ''}">
        ${avatar(p.id, p.name, 'sm')}<span class="who-name"><b>${esc(p.name)}</b>${p.song ? `<span class="muted"> · ${esc(p.song)}</span>` : ''}</span>
        <span class="mini">${now ? 'On stage' : done ? `${fmt(s.final)}${s.complete ? '' : '*'}` : ''}</span>
        ${now ? '' : `<button class="btn sm" data-act="start" data-pid="${p.id}">${done ? 'Bring back' : 'Start'}</button>`}
      </li>`;
    }).join('')}</ol>
    <p class="hint">* still waiting on a judge or the audience.</p>
  </article>`);
}

function histogram(pid) {
  const members = voterIds();
  const counts = L.voteCounts(votes, pid, members);
  const max = Math.max(1, ...counts);
  return `<div class="hist" aria-label="Audience votes by score">${counts.slice(1).map((c, i) =>
    `<div class="bar" title="${c} voted ${i + 1}"><span style="height:${(c / max) * 100}%"></span><em>${i + 1}</em></div>`).join('')}</div>`;
}

$('tab-live').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const act = b.dataset.act;
  if (act === 'start') {
    if (live.phase === 'voting' && !confirm('Voting is still open for the current singer. Close it and move on?')) return;
    startPerformer(b.dataset.pid);
  } else if (act === 'open') openVoting();
  else if (act === 'close') closeVoting();
  else if (act === 'singers') setLive({ current: null, phase: 'singers', endsAt: null, resumeAt: null, step: null, shown: null });
  else if (act === 'judges') setLive({ current: null, phase: 'judges', step: 0, endsAt: null, resumeAt: null, shown: null });
  else if (act === 'judges-next') judgesMove(1);
  else if (act === 'judges-back') judgesMove(-1);
  else if (act === 'prizes') setLive({ current: null, phase: 'prizes', endsAt: null, resumeAt: null, step: null, shown: null });
  else if (act === 'clear' || act === 'mode-show') {
    // Show mode with nobody on stage: the logo and who's next
    if (act === 'mode-show' && !preshowMode()) return;
    if (act === 'mode-show') segMove(b);
    setLive({ current: null, phase: 'between', endsAt: null, resumeAt: null, step: null, shown: null });
  } else if (act === 'preshow' || act === 'mode-preshow') {
    if (act === 'mode-preshow') {
      if (preshowMode()) return;
      if (live.phase === 'voting' && !confirm('Voting is still open for the current singer. Close it and go back to the pre-show slides?')) return;
      segMove(b);
    }
    setLive({ current: null, phase: 'preshow', endsAt: null, resumeAt: null, step: null, shown: null, preshowAt: fs.Timestamp.now(), slidePaused: null });
  } else if (act === 'slide-pause') {
    const list = cycleList(), on = cycleNow();
    // Playing again starts the paused slide over, then carries on round the loop
    if (live.slidePaused) setLive({ slidePaused: null, preshowAt: fs.Timestamp.fromMillis(L.cycleStartFor(list, on.id, Date.now(), SLIDE_UNIT)) });
    else setLive({ slidePaused: on.id });
  } else if (act === 'slide-go') {
    segMove(b);
    const id = b.dataset.id;
    if (live.slidePaused) setLive({ slidePaused: id });
    else setLive({ preshowAt: fs.Timestamp.fromMillis(L.cycleStartFor(cycleList(), id, Date.now(), SLIDE_UNIT)) });
  }
  else if (act === 'finale') startFinale();
  else if (act === 'track') setLive({ track: { pid: live.current, cmd: b.dataset.cmd, n: (live.track?.n || 0) + 1, at: fs.Timestamp.now() } });
  else if (act === 'music-out' || act === 'music-in') setLive({ musicCmd: { cmd: act === 'music-out' ? 'fade-out' : 'fade-in', seconds: FADE_SECONDS, at: fs.Timestamp.now() } });
  else if (act === 'fin-next') finaleMove(1);
  else if (act === 'fin-back') finaleMove(-1);
  else if (act === 'intermission') {
    if (live.phase === 'voting' && !confirm('Voting is still open for the current singer. Close it and start the intermission?')) return;
    setLive({ current: null, phase: 'intermission', endsAt: null, resumeAt: fs.Timestamp.fromMillis(Date.now() + breakMins * 60000),
      soundAt: fs.Timestamp.now() });
  } else if (act === 'sound') {
    setLive({ soundAt: fs.Timestamp.now() });
  } else if (act === 'more-break') {
    const base = Math.max(Date.now(), live.resumeAt?.toMillis?.() ?? Date.now());
    setLive({ resumeAt: fs.Timestamp.fromMillis(base + 60000) });
  }
});
$('tab-live').addEventListener('input', (e) => {
  if (e.target.id === 'voteSeconds') {
    const n = cleanVoteSecs(e.target.value);
    if (n != null) voteSeconds = n;
    for (const el of document.querySelectorAll('[data-vote-timer]')) el.textContent = voteTimerText();
    return;
  }
  if (e.target.id !== 'breakMins') return;
  const n = cleanBreakMins(e.target.value);
  if (n) { breakMins = n; localStorage.setItem('voice-break-mins', n); }
  for (const el of document.querySelectorAll('[data-break-ends]')) el.textContent = breakEndsText();
});
$('tab-live').addEventListener('keydown', (e) => {
  if (e.target.id === 'breakMins' && e.key === 'Enter') document.querySelector('[data-act="intermission"]')?.click();
  if (e.target.id === 'voteSeconds' && e.key === 'Enter') { e.target.dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('[data-act="open"]')?.click(); }
});
$('tab-live').addEventListener('change', (e) => {
  if (e.target.id === 'breakMins') {
    const n = cleanBreakMins(e.target.value);
    if (n) e.target.value = n;
    else e.target.value = breakMins;
    for (const el of document.querySelectorAll('[data-break-ends]')) el.textContent = breakEndsText();
    return;
  }
  if (e.target.id !== 'voteSeconds') return;
  const n = cleanVoteSecs(e.target.value);
  if (n != null) voteSeconds = n;
  e.target.value = voteSeconds;
  for (const el of document.querySelectorAll('[data-vote-timer]')) el.textContent = voteTimerText();
});

// ---------------------------------------------------------------- host: Results tab
function renderResults() {
  const rows = performers().map((p) => ({ p, s: scoreFor(p.id), opened: (live.opened || []).includes(p.id) }))
    .filter((r) => r.opened)
    .sort((a, b) => (b.s.final ?? -1) - (a.s.final ?? -1));
  setHtml($('tab-results'), `
    <article class="card">
      <div class="toggles">
        <label class="switch"><input type="checkbox" id="lockToggle"${config.judgingLocked ? ' checked' : ''}> Lock judges' scores</label>
      </div>
      <p class="hint">Final = weighted average of each judge and the audience average (the audience counts as one judge, weight ${esc(config.audienceWeight ?? 1)}). Change weights in Judges.</p>
    </article>
    ${rows.length ? `<div class="table-wrap"><table class="results">
      <thead><tr><th>#</th><th>Singer</th><th>Final</th><th>Audience</th>${judges().map((j) => `<th>${esc(j.name)}</th>`).join('')}</tr></thead>
      <tbody>${rows.map(({ p, s }, i) => `<tr>
        <td>${i + 1}</td><td><b>${esc(p.name)}</b>${p.song ? `<div class="muted small">${esc(p.song)}</div>` : ''}</td>
        <td class="num strong">${fmt(s.final)}${s.complete ? '' : '*'}</td>
        <td class="num">${fmt(s.audienceAvg)} <span class="muted small">(${s.audienceVotes})</span></td>
        ${s.judges.map((j) => `<td class="num" title="${esc(j.note)}">${fmtScore(j.score)}${j.note ? ' 📝' : ''}</td>`).join('')}
      </tr>`).join('')}</tbody></table></div>
      <p class="hint">* still waiting on a judge or the audience. Hover a judge's score to see their note. Only you see these: the room never sees a score.</p>
      <button class="btn" id="csv">Download CSV</button>`
    : '<p class="hint">Scores show up here once singers have been on stage.</p>'}`);
}

$('tab-results').addEventListener('change', (e) => {
  const t = e.target;
  if (t.id === 'lockToggle') setConfig({ judgingLocked: t.checked });
});
$('tab-results').addEventListener('click', (e) => {
  if (e.target.id !== 'csv') return;
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['Singer', 'Song', 'Final', 'Audience average', 'Audience votes', ...judges().flatMap((j) => [j.name, `${j.name} note`])];
  const lines = performers().filter((p) => (live.opened || []).includes(p.id)).map((p) => {
    const s = scoreFor(p.id);
    return [p.name, p.song, r2(s.final), r2(s.audienceAvg), s.audienceVotes, ...s.judges.flatMap((j) => [j.score, j.note])].map(q).join(',');
  });
  const blob = new Blob([[head.map(q).join(','), ...lines].join('\n')], { type: 'text/csv' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: 'the-voice-ubco-results.csv' });
  a.click();
  URL.revokeObjectURL(a.href);
});

// ---------------------------------------------------------------- host: Audience tab
let audFilter = '';
function renderAudience() {
  $('audCount').textContent = audience.length || '';
  const code = secret?.code || '';
  const list = audience
    .filter((a) => !audFilter || `${a.name} ${a.email}`.toLowerCase().includes(audFilter))
    .sort((a, b) => (b.joinedAt?.toMillis?.() || 0) - (a.joinedAt?.toMillis?.() || 0));
  const voteCount = (uid) => votes.filter((v) => v.uid === uid).length;
  const top = `<article class="card">
      <div class="code-row">
        <div><span class="k">Venue code</span><div class="code">${esc(code || '····')}</div>
          ${rotating() ? '<div class="rotate-note">New code in <span data-rotate></span></div>' : ''}</div>
        <div class="actions">
          <button class="btn" id="newCode">New code now</button>
          <label class="switch"><input type="checkbox" id="joinToggle"${config.joinOpen ? ' checked' : ''}> Check-in open</label>
          <label class="switch"><input type="checkbox" id="rotateToggle"${secret?.rotate !== false ? ' checked' : ''}> Change it every minute</label>
        </div>
      </div>
      <p class="hint">The code is only shown on the big screen and here. While check-in is open it changes every minute, so a code or link sent to someone who isn't here stops working in about a minute (the previous code keeps working for 30 seconds after it changes).
      People who already checked in always stay in. The code only changes while this page or the big screen is open.</p>
      <p class="hint">Check-in link (it fills in the code): <a href="${esc(joinUrl(code))}" target="_blank">${esc(joinUrl(code))}</a></p>
    </article>`;
  const body = `${list.length ? `<ul class="people">${list.map((a) => `<li>
        <span class="who-name"><b>${esc(a.name)}</b> <span class="muted small">${esc(a.email)}</span></span>
        <span class="muted small">${voteCount(a.id)} vote${voteCount(a.id) === 1 ? '' : 's'}</span>
        <span class="row-actions">
          <button class="btn sm ghost" data-remove="${a.id}" title="Checks them out. They can check in again with the venue code.">Remove</button>
          <button class="btn sm ghost danger" data-block="${a.id}" title="Checks them out and stops them checking in again">Block</button>
        </span>
      </li>`).join('')}</ul>` : `<p class="hint">${audience.length ? 'Nobody matches.' : 'Nobody has checked in yet.'}</p>`}
    ${blockedList()}`;
  if (!$('audTop')) {
    $('tab-audience').innerHTML = `<div id="audTop"></div><article class="card">
      <div class="filter"><input id="audSearch" placeholder="Search by name or email" aria-label="Search audience by name or email"></div><div id="audBody"></div></article>`;
  }
  setHtml($('audTop'), top);
  setHtml($('audBody'), body);
}

// Blocked people, with a way to let them back in
function blockedList() {
  const ids = secret?.banned || [];
  if (!ids.length) return '';
  const info = secret?.bannedInfo || {};
  return `<div class="blocked"><h4>Blocked (${ids.length})</h4><ul class="people">${ids.map((uid) => `<li>
      <span class="who-name"><b>${esc(info[uid]?.name || 'Unknown')}</b> <span class="muted small">${esc(info[uid]?.email || '')}</span></span>
      <button class="btn sm ghost" data-unblock="${esc(uid)}">Unblock</button></li>`).join('')}</ul></div>`;
}
$('tab-audience').addEventListener('click', async (e) => {
  if (e.target.id === 'newCode') rotateCode(true);
  const { remove, block, unblock } = e.target.dataset || {};
  const uid = remove || block;
  const a = uid && audience.find((x) => x.id === uid);
  if (remove) {
    if (!confirm(`Remove ${a?.name || 'this person'}? They're checked out and their votes stop counting. They can check in again with the venue code, and their votes count again if they do.`)) return;
    try { await fs.deleteDoc(fs.doc(db, 'voiceAudience', uid)); } catch (err) { fail("Couldn't remove them")(err); }
  } else if (block) {
    if (!confirm(`Block ${a?.name || 'this person'}? They're checked out, their votes stop counting, and they can't check in again (you can unblock them below).`)) return;
    try {
      await fs.setDoc(fs.doc(db, 'voice', 'secret'),
        { banned: fs.arrayUnion(uid), bannedInfo: { [uid]: { name: a?.name || '', email: a?.email || '' } } }, { merge: true });
      await fs.deleteDoc(fs.doc(db, 'voiceAudience', uid));
    } catch (err) { fail("Couldn't block them")(err); }
  } else if (unblock) {
    try {
      await fs.updateDoc(fs.doc(db, 'voice', 'secret'), { banned: fs.arrayRemove(unblock), [`bannedInfo.${unblock}`]: fs.deleteField() });
    } catch (err) { fail("Couldn't unblock them")(err); }
  }
});
$('tab-audience').addEventListener('change', (e) => {
  if (e.target.id === 'joinToggle') setConfig({ joinOpen: e.target.checked });
  if (e.target.id === 'rotateToggle') {
    fs.setDoc(fs.doc(db, 'voice', 'secret'), { rotate: e.target.checked }, { merge: true }).catch(fail("Couldn't save"));
  }
});
$('tab-audience').addEventListener('input', (e) => {
  if (e.target.id !== 'audSearch') return;
  audFilter = e.target.value.trim().toLowerCase();
  renderAudience();
});

// ---------------------------------------------------------------- host: Singers, Judges and Setup tabs
let draft = null, draftDirty = false, setupStatus = '';
function draftFromConfig() {
  return {
    performers: performers().map((p) => { const [first, last] = splitName(p.name); return { ...p, first: p.first ?? first, last: p.last ?? last, email: singerAccessLoaded ? singerEmailFor(p.id) : undefined }; }),
    judges: judges().length ? judges().map((j) => ({ ...j, id: judgeId(j) })) : [1, 2, 3, 4].map((n) => ({ id: newId(), name: `Judge ${n}`, email: '', weight: 1 })),
    audienceWeight: config.audienceWeight ?? 1,
    instagram: config.instagram ?? 'karaokeclub_suo',
    prizeTitle: config.prizeTitle ?? '',
    showAt: localInputValue(showMs()),
    prizes: [0, 1, 2].map((k) => ({ name: config.prizes?.[k]?.name || '' })),
    singerInfo: singerInfoText(),
    slideSecs: Object.fromEntries([['all', slideAll()], ...SLIDES.map(([id]) => [id, config.slideSecs?.[id] ?? ''])]),
    slideOff: [...(config.slideOff || [])],
    sponsors: (config.sponsors || []).map((x) => ({ ...x })),
    thanks: (config.thanks || []).map((x) => ({ ...x })),
  };
}
// ---- hosts (main host only): saved straight away, not with Save setup
let hostStatus = '';
async function setHosts(emails, msg) {
  try {
    await fs.setDoc(fs.doc(db, 'voice', 'hosts'), { emails }, { merge: true });
    hostStatus = msg;
  } catch (err) { hostStatus = `Couldn't save hosts: ${err.code || err.message}`; }
  redrawSetup(); render();
}
$('tab-setup').addEventListener('submit', (e) => {
  if (!e.target.matches('[data-host-add]')) return;
  e.preventDefault();
  const em = $('hostEmail').value.trim().toLowerCase();
  const list = hostEmails || [];
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) { hostStatus = 'That doesn\'t look like an email.'; return redrawSetup(), render(); }
  if (em === myEmail() || list.includes(em)) { hostStatus = `${em} is already a host.`; return redrawSetup(), render(); }
  if ((config.judgeEmails || []).includes(em)) { hostStatus = `${em} is a judge. Remove them from the judges first.`; return redrawSetup(), render(); }
  setHosts([...list, em], `✓ ${em} is now a host`);
});
$('tab-setup').addEventListener('click', (e) => {
  const b = e.target.closest('[data-host-del]');
  if (!b) return;
  const em = b.dataset.hostDel;
  if (confirm(`Remove ${em} as a host?`)) setHosts((hostEmails || []).filter((x) => x !== em), `✓ ${em} is no longer a host`);
});

// ---- performers and judges: drag the grip to change the order (mouse or touch), or focus it and use the arrow keys
const GRIP = '<svg viewBox="0 0 12 18" width="12" height="18" aria-hidden="true">' + [3, 9].flatMap((x) => [3, 9, 15].map((y) => `<circle cx="${x}" cy="${y}" r="1.6"/>`)).join('') + '</svg>';
const TRASH = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>';
let dragRow = null; // set while a row is being dragged, so redraws wait
const DRAG_TAB = { performers: 'tab-singers', judges: 'tab-judges' };
function moveRow(kind, from, to) {
  const arr = draft[kind];
  if (from === to || to < 0 || to >= arr.length) return;
  const [p] = arr.splice(from, 1);
  arr.splice(to, 0, p);
  draftDirty = true; setupStatus = '';
  redrawSetup();
  $(DRAG_TAB[kind]).querySelector(`[data-drag="${to}"]`)?.focus();
}
// Only the draggable rows (the judges list ends with the fixed Audience row)
const dragRows = (list) => [...list.children].filter((r) => r.hasAttribute('data-row'));
function renumberRows(list) { dragRows(list).forEach((li, k) => { const n = li.querySelector('.order-num'); if (n) n.textContent = k + 1; }); }
function startRowDrag(e, handle) {
  const li = handle.closest('li'), list = li.parentElement, kind = handle.dataset.kind || 'performers';
  const rows = dragRows(list);
  const from = rows.indexOf(li);
  const startY = e.clientY;
  const rects = rows.map((r) => r.getBoundingClientRect());
  let to = from;
  dragRow = li;
  li.classList.add('dragging');
  handle.setPointerCapture(e.pointerId);
  const move = (ev) => {
    const dy = ev.clientY - startY;
    li.style.transform = `translateY(${dy}px)`;
    // Where the row's centre now sits among the others
    const mid = rects[from].top + rects[from].height / 2 + dy;
    to = rects.filter((rc, k) => k !== from && mid > rc.top + rc.height / 2).length;
    const h = rects[from].height + 8;
    rows.forEach((r, k) => {
      if (k === from) return;
      const shift = from < to && k > from && k <= to ? -h : from > to && k >= to && k < from ? h : 0;
      r.style.transform = shift ? `translateY(${shift}px)` : '';
    });
    rows.forEach((r, k) => { const n = r.querySelector('.order-num'); if (!n) return;
      n.textContent = k === from ? to + 1 : (from < to && k > from && k <= to ? k : from > to && k >= to && k < from ? k + 2 : k + 1); });
  };
  const end = () => {
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', end);
    handle.removeEventListener('pointercancel', end);
    rows.forEach((r) => { r.style.transform = ''; });
    li.classList.remove('dragging');
    dragRow = null;
    if (to !== from) moveRow(kind, from, to); else renumberRows(list);
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
}
for (const tab of Object.values(DRAG_TAB)) {
  $(tab).addEventListener('pointerdown', (e) => {
    const h = e.target.closest('[data-drag]');
    if (!h || e.button !== 0) return;
    e.preventDefault();
    startRowDrag(e, h);
  });
  $(tab).addEventListener('keydown', (e) => {
    const h = e.target.closest('[data-drag]');
    if (!h || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    const i = Number(h.dataset.drag);
    moveRow(h.dataset.kind || 'performers', i, i + (e.key === 'ArrowUp' ? -1 : 1));
  });
}

function flagButton(p, i) {
  const f = performerFlag(p);
  const tip = p.flag === 'none' ? 'No flag' : p.flag ? countries().find((c) => c.code === p.flag)?.name || p.flag : f ? 'Flag guessed from the hometown' : 'Pick a flag';
  return `<button class="flag-btn${p.flag ? '' : ' auto'}" data-flag-pick="${i}" title="${esc(tip)}" aria-label="Flag: ${esc(tip)}">${f || '<span>Flag</span>'}</button>`;
}
function renderSetup() {
  if (!draft || !draftDirty) draft = draftFromConfig();
  const totalW = draft.judges.reduce((s, j) => s + (Number(j.weight) || 0), 0) + (Number(draft.audienceWeight) || 0);
  const pct = (w) => (totalW ? `${Math.round(((Number(w) || 0) / totalW) * 100)}%` : '–');
  const saveBar = `<div class="actions sticky-save">
      <button class="btn primary" data-setup="save">Save setup</button>
      ${draftDirty ? '<button class="btn ghost" data-setup="discard">Discard changes</button>' : ''}
      <span class="save-status" role="status">${esc(setupStatus)}</span>
    </div>`;
  const changes = notes.filter((n) => n.from === 'singer' && !n.seen).sort((a, b) => noteMs(b) - noteMs(a));
  const who = (pid) => { const p = perfById(pid), d = singerDetails[pid]; return p?.name || `${d?.first || ''} ${d?.last || ''}`.trim() || 'A singer'; };
  const lk = lockAt(), localVal = lk ? new Date(lk - new Date(lk).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '';
  setHtml($('tab-singers'), `
    ${changes.length ? `<article class="card changes-card">
      <h3>🔔 Singer changes <span class="muted small">${changes.length} new</span></h3>
      <ul class="change-list">${changes.map((n) => `<li>
        <span class="change-what"><b>${esc(who(n.pid))}</b> changed ${esc(listLabels(n.fields || []))}</span>
        <span class="muted small">${esc(whenText(noteMs(n)))}</span>
        ${singerDetails[n.pid] ? `<button class="btn sm" data-details="${esc(n.pid)}" data-hl="${esc((n.fields || []).join(','))}">Details</button>` : ''}
        <button class="btn sm ghost" data-note-dismiss="${esc(n.id)}">Dismiss</button></li>`).join('')}</ul>
      ${changes.length > 1 ? '<button class="btn sm ghost" data-note-dismiss="all">Dismiss all</button>' : ''}
    </article>` : ''}
    <article class="card">
      <h3>Performers <span class="muted small">in running order</span></h3>
      <div class="lock-row">
        <label>Singers can change their details until <input type="datetime-local" id="singerLock" value="${localVal}"></label>
        <button class="btn sm" data-lock="save">Save date</button>${lk ? '<button class="btn sm ghost" data-lock="clear">No deadline</button>' : ''}
        <span class="muted small">${lk ? (singerLocked() ? `🔒 Locked since ${esc(whenText(lk))}` : `Open until ${esc(whenText(lk))}`) : 'No deadline: singers can change their details any time.'}</span>
      </div>
      <p class="hint">Tap <b>+ Photo</b> to add a picture. Photos save right away and show on the big screen, on phones and for the judges.
        Add a singer's Google email and they can sign in, fill in the sign-up form and vote on the other singers. <b>✓ Details</b> shows what they filled in.</p>
      ${singerAccessErr ? `<p class="notice">Singer emails can't load (${esc(singerAccessErr)}). Have the new Firestore rules been published?</p>` : ''}
      <ol class="edit-list perf-list">${draft.performers.map((p, i) => `<li data-row="${i}">
        <button class="drag-handle" data-drag="${i}" data-kind="performers" title="Drag to reorder (or use the arrow keys)" aria-label="Move ${esc(p.name || 'performer')}: drag, or press the up and down arrow keys">${GRIP}</button>
        <span class="order-num" aria-hidden="true">${i + 1}</span>
        <span class="photo-slot"><button class="photo-btn" data-photo="${p.id}" title="${photo(p.id) ? 'Change photo' : 'Add a photo'}">${photo(p.id) ? `<img src="${photo(p.id)}" alt="">` : '<span>+ Photo</span>'}</button>${photo(p.id) ? `<button class="photo-del" data-photo-del="${p.id}" title="Remove photo" aria-label="Remove photo">✕</button>` : ''}</span>
        <div class="perf-fields">
          <div class="perf-line">
            <input data-k="performers" data-i="${i}" data-f="first" value="${esc(p.first || '')}" placeholder="First name" maxlength="30" aria-label="First name">
            <input data-k="performers" data-i="${i}" data-f="last" value="${esc(p.last || '')}" placeholder="Last name" maxlength="30" aria-label="Last name">
            <input class="perf-email" data-k="performers" data-i="${i}" data-f="email" value="${esc(p.email || '')}" type="email" placeholder="Google email (lets them sign in)" maxlength="120" aria-label="Singer's Google email"${p.email === undefined ? ' disabled' : ''} title="Optional. With an email, the singer can sign in, fill in their details and vote on the other singers.">
            ${detailsChip(p)}
          </div>
          <div class="perf-line">
            <input data-k="performers" data-i="${i}" data-f="song" value="${esc(p.song || '')}" placeholder="Song" maxlength="80" aria-label="Song">
            <input data-k="performers" data-i="${i}" data-f="artist" value="${esc(p.artist || '')}" placeholder="Original artist" maxlength="60" aria-label="Original artist">
            <input data-k="performers" data-i="${i}" data-f="hometown" value="${esc(p.hometown || '')}" placeholder="Hometown, e.g. Penticton, BC" maxlength="60" aria-label="Hometown">
            ${flagButton(p, i)}
          </div>
        </div>
        <button class="btn sm ghost trash" data-del="performers" data-i="${i}" title="Delete" aria-label="Delete ${esc(p.name || 'performer')}">${TRASH}</button>
      </li>`).join('')}</ol>
      <div class="actions"><button class="btn" data-add="performers">+ Add performer</button>
        <button class="btn" data-setup="import"${singerAccessLoaded ? '' : ' disabled title="Singer emails haven\'t loaded"'}>Import emails</button></div>
    </article>
    ${saveBar}`);
  setHtml($('tab-judges'), `
    <article class="card">
      <h3>Judges and weights</h3>
      <p class="hint">Judges sign in with Google using the email you put here. Weight is how much each one counts. The audience's average counts as one more judge. Title and logo are for the "Introducing your judges" slides.</p>
      <ol class="edit-list judges perf-list">${draft.judges.map((j, i) => `<li data-row="${i}">
        <button class="drag-handle" data-drag="${i}" data-kind="judges" title="Drag to reorder (or use the arrow keys). This is the order they're introduced in." aria-label="Move ${esc(j.name || 'judge')}: drag, or press the up and down arrow keys">${GRIP}</button>
        <span class="order-num" aria-hidden="true">${i + 1}</span>
        <span class="photo-slot"><button class="photo-btn" data-photo="${j.id}" title="${photo(j.id) ? 'Change photo' : 'Add a photo'}">${photo(j.id) ? `<img src="${photo(j.id)}" alt="">` : '<span>+ Photo</span>'}</button>${photo(j.id) ? `<button class="photo-del" data-photo-del="${j.id}" title="Remove photo" aria-label="Remove photo">✕</button>` : ''}</span>
        <input data-k="judges" data-i="${i}" data-f="name" value="${esc(j.name)}" placeholder="Name" maxlength="40" aria-label="Judge ${i + 1} name">
        <input data-k="judges" data-i="${i}" data-f="email" value="${esc(j.email)}" placeholder="Google email" type="email" maxlength="120" aria-label="Judge ${i + 1} email">
        <input data-k="judges" data-i="${i}" data-f="title" value="${esc(j.title || '')}" placeholder="Title, e.g. VP Events, SUO Music Club" maxlength="60" title="Shown under their name when they're introduced" aria-label="Judge ${i + 1} title">
        <span class="photo-slot"><button class="photo-btn logo jlogo" data-photo="${j.id}-logo" title="${photo(`${j.id}-logo`) ? 'Change logo' : 'Add a logo shown next to their name when they are introduced (optional)'}">${photo(`${j.id}-logo`) ? `<img src="${photo(`${j.id}-logo`)}" alt="">` : '<span>+ Logo</span>'}</button>${photo(`${j.id}-logo`) ? `<button class="photo-del" data-photo-del="${j.id}-logo" title="Remove logo" aria-label="Remove logo">✕</button>` : ''}</span>
        <span class="walkon-slot">${walkonButtons(j.id)}</span>
        <label class="w">Weight <input data-k="judges" data-i="${i}" data-f="weight" value="${esc(j.weight)}" type="number" min="0" step="0.5"></label>
        <span class="pct">${pct(j.weight)}</span>
        <button class="btn sm ghost trash" data-del="judges" data-i="${i}" title="Delete" aria-label="Delete ${esc(j.name || 'judge')}">${TRASH}</button>
      </li>`).join('')}
      <li class="aud-row"><span class="who-name"><b>Audience</b> <span class="muted small">average of every vote</span></span>
        <label class="w">Weight <input data-k="audienceWeight" value="${esc(draft.audienceWeight)}" type="number" min="0" step="0.5"></label>
        <span class="pct">${pct(draft.audienceWeight)}</span><span class="spacer"></span></li>
      </ol>
      <button class="btn" data-add="judges">+ Add judge</button>
    </article>
    ${saveBar}`);
  setHtml($('tab-setup'), `
    ${isMainHost() ? `<article class="card">
      <h3>Hosts</h3>
      <p class="hint">People who can run the show with you: everything you can do here, from the Live tab to the big screen, except change this list. They sign in with Google using this email.</p>
      <ul class="edit-list host-list">${(hostEmails || []).map((em) => `<li><span class="host-email">${esc(em)}</span>
        <button class="btn sm ghost trash" data-host-del="${esc(em)}" title="Remove host" aria-label="Remove ${esc(em)} as a host">${TRASH}</button></li>`).join('')
        || '<li class="muted small">No other hosts yet.</li>'}</ul>
      <form class="host-add" data-host-add><input type="email" id="hostEmail" placeholder="name@gmail.com" maxlength="120" aria-label="New host's email"><button class="btn">+ Add host</button></form>
      ${hostStatus ? `<p class="small muted">${esc(hostStatus)}</p>` : ''}
    </article>` : ''}
    <article class="card">
      <h3>The show</h3>
      <p class="hint">When the show starts. Before then, singers, judges and the audience see a countdown when they sign in, and so does the big screen.</p>
      <label class="w show-at">Show starts <input type="datetime-local" data-k="showAt" value="${esc(draft.showAt || '')}"></label>
    </article>
    <article class="card">
      <h3>Pre-show slides</h3>
      <p class="hint">Before the show (when nobody's on stage), the big screen cycles through these slides in this order, with the check-in QR code always in the corner. A slide with nothing on it yet is skipped. Leave a slide's seconds empty to use the usual length.</p>
      <label class="w slide-all">Each slide shows for <input type="number" inputmode="numeric" min="3" max="600" data-k="slideAll" value="${esc(draft.slideSecs.all)}" aria-label="Usual slide length in seconds"> seconds</label>
      <ul class="edit-list slide-list">${SLIDES.map(([id, label], i) => `<li>
        <label class="switch"><input type="checkbox" data-k="slideOn" data-f="${id}"${draft.slideOff.includes(id) ? '' : ' checked'}> <span>${i + 1}. ${esc(label)}</span></label>
        <span class="muted small slide-note">${esc(slideNote(id))}</span>
        <label class="w slide-secs"><input type="number" inputmode="numeric" min="3" max="600" data-k="slideSecs" data-f="${id}" value="${esc(draft.slideSecs[id] ?? '')}" placeholder="${esc(draft.slideSecs.all)}" aria-label="${esc(label)}: seconds"> s</label>
      </li>`).join('')}</ul>
      <h4 class="sub-head">Brought to you by</h4>
      <p class="hint">Sponsor logos for slide 2, each cropped to a circle. The name is only for you.</p>
      <ul class="edit-list">${draft.sponsors.map((x, i) => `<li>${photoSlot(`sp-${x.id}`, 'Logo')}
        <input data-k="sponsors" data-i="${i}" data-f="name" value="${esc(x.name || '')}" placeholder="Sponsor name" maxlength="60" aria-label="Sponsor name">
        <button class="btn sm ghost trash" data-del="sponsors" data-i="${i}" title="Remove" aria-label="Remove this sponsor">${TRASH}</button></li>`).join('')}</ul>
      <div class="actions"><button class="btn sm" data-add="sponsors">+ Add a sponsor logo</button></div>
      <h4 class="sub-head">Special thanks</h4>
      <p class="hint">Slide 6: a column each, like "PRIZES · Provided by: [logo]". Picture and logo are cropped to circles.</p>
      <ul class="edit-list">${draft.thanks.map((x, i) => `<li>${photoSlot(`th-${x.id}`, 'Picture')}
        <input data-k="thanks" data-i="${i}" data-f="what" value="${esc(x.what || '')}" placeholder="${['Prizes', 'Food', 'Drinks'][i % 3]}" maxlength="24" aria-label="What they provided">
        ${photoSlot(`th-${x.id}-logo`, 'Logo')}
        <input data-k="thanks" data-i="${i}" data-f="by" value="${esc(x.by || '')}" placeholder="Who (only for you)" maxlength="60" aria-label="Who provided it">
        <button class="btn sm ghost trash" data-del="thanks" data-i="${i}" title="Remove" aria-label="Remove this thank-you">${TRASH}</button></li>`).join('')}</ul>
      <div class="actions"><button class="btn sm" data-add="thanks">+ Add a thank-you</button></div>
    </article>
    <article class="card">
      <h3>Big screen</h3>
      <p class="hint">Shown along the bottom of each singer's slide: "FOLLOW [logo] : @handle". The SUO Karaoke Club logo is built in; upload a different one here only if you want to replace it.</p>
      <ul class="edit-list"><li class="screen-row">
        <span class="photo-slot"><button class="photo-btn logo" data-photo="logo" title="${photo('logo') ? 'Change logo' : 'Replace the club logo'}">${photo('logo') ? `<img src="${photo('logo')}" alt="">` : '<img src="img/kc-logo-wide-red.png" alt="">'}</button>${photo('logo') ? '<button class="photo-del" data-photo-del="logo" title="Remove logo" aria-label="Remove logo">✕</button>' : ''}</span>
        <label class="w grow">Instagram @<input data-k="instagram" value="${esc(draft.instagram)}" placeholder="karaokeclub_suo" maxlength="40"></label>
      </li></ul>
    </article>
    <article class="card">
      <h3>Prize pool</h3>
      <p class="hint">The prizes for the <b>Prize pool slide</b> (a button on the Live tab), and the pictures on the 3rd, 2nd and 1st place slides of the results finale. Everything is optional: without a trophy picture the screen draws a gold, silver or bronze one. PNGs with see-through backgrounds look best.</p>
      <label class="w prize-title">Slide title<input data-k="prizeTitle" value="${esc(draft.prizeTitle)}" placeholder="Prize pool:" maxlength="40"></label>
      <ul class="edit-list">${[1, 2, 3].map((n) => `<li class="screen-row prize-row"><b class="place-k">${PLACE[n]}</b>
        <input data-k="prizes" data-i="${n - 1}" data-f="name" value="${esc(draft.prizes[n - 1].name)}" placeholder="${['Nintendo Switch 2', 'AirPods Pro', 'Soundcore speaker'][n - 1]}" maxlength="50" aria-label="${PLACE[n]} place prize">
        ${[['trophy', 'Trophy'], ['prize', 'Prize']].map(([kind, label]) => { const id = `${kind}${n}`; return `<span class="photo-slot"><button class="photo-btn logo" data-photo="${id}" title="${photo(id) ? `Change ${label.toLowerCase()} picture` : `Add a ${label.toLowerCase()} picture`}">${photo(id) ? `<img src="${photo(id)}" alt="">` : `<span>+ ${label}</span>`}</button>${photo(id) ? `<button class="photo-del" data-photo-del="${id}" title="Remove" aria-label="Remove">✕</button>` : ''}</span>`; }).join('')}
      </li>`).join('')}</ul>
    </article>
    <article class="card">
      <h3>Singer sign-up form</h3>
      <p class="hint">The info at the top of the form singers fill in the first time they sign in. A line that's just <code>[judges]</code> becomes the list of judges and their titles; <code>## </code> starts a heading, <code>- </code> a bullet, <code>**bold**</code> is bold and <code>__underline__</code> is underlined.</p>
      <textarea data-k="singerInfo" rows="14" aria-label="Sign-up form info">${esc(draft.singerInfo)}</textarea>
      <div class="actions"><button class="btn sm" data-setup="form-preview">Preview the sign-up form</button><button class="btn sm ghost" data-setup="info-reset">Put back the original text</button></div>
    </article>
    <article class="card">
      <h3>Page version</h3>
      <p class="hint">Shows which version of this page your browser is running, under Host and Sign out. If it's lower than the one Claude says a change is in, reload. Only you see it, and only on this browser.</p>
      <label class="switch"><input type="checkbox" id="showVersion"${versionOn() ? ' checked' : ''}> Show "Current Version: V${esc(PAGE_VERSION)}"</label>
    </article>
    <article class="card">
      <h3>Music on the big screen</h3>
      <p class="hint">Plays from the Music app on the Mac that runs the big screen. While a song is playing, the screen shows a "Now playing" card, and the Live tab gets a <b>Fade out music</b> button. Before the show, open Terminal on that Mac and paste:</p>
      <pre class="cmd"><code>cd ~/Downloads && curl -fsSLO ${esc(`${location.origin}${location.pathname}`)}tools/now-playing.py && python3 now-playing.py</code></pre>
      <p class="hint">Leave that window open during the show. The first time, macOS asks to let Terminal control Music (click OK), and the browser may ask to allow access to your local network or apps on this device (allow it). In Brave, if it never asks: click the lion icon in the address bar on the big screen and turn Shields off for this site, then reload.</p>
      <p class="music-status">${(() => { const m = musicStatus(); return !m ? 'Status: open the big screen on that Mac to check.' : m.helper ? `Status: ✓ connected${m.playing ? `, playing “${esc(m.title)}”` : ''}` : "Status: the big screen is open, but the helper isn't running."; })()}</p>
    </article>
    ${saveBar}
    <article class="card danger-zone">
      <h3>Reset</h3>
      ${config.testData ? '<p class="notice">Test data is loaded: test singers, judges, check-ins and scores.</p>' : ''}
      <p class="hint">Use this after a rehearsal. It deletes every audience vote and judge score, and clears the stage and the results finale. Performers and judges stay.</p>
      <label class="switch"><input type="checkbox" id="resetAudience"> Also remove everyone who checked in</label>
      <div class="actions"><button class="btn danger" id="resetAll">Reset votes and scores</button></div>
      <p class="hint">To practise the show: <b>Load test data</b> swaps in ${TEST_SINGERS.length} test singers (each with a made-up email and a filled-in sign-up; ${TEST_OPENED} already sung and scored, the rest still to go), 4 test judges, ${TEST_SPONSORS.length} sponsors and ${TEST_THANKS.length} special thanks for the pre-show slides, and ${TEST_FANS} checked-in test fans with votes. Your own singers and judges are saved first, and <b>Put my setup back</b> restores them.</p>
      <div class="actions"><button class="btn" id="loadTest">${config.testData ? 'Reload test data' : 'Load test data'}</button>
        ${secret?.setupBackup ? '<button class="btn" id="restoreSetup">Put my setup back</button>' : ''}</div>
    </article>`);
}

function photoSlot(id, label) {
  const src = photo(id);
  return `<span class="photo-slot"><button class="photo-btn" data-photo="${id}" title="${src ? `Change ${label.toLowerCase()}` : `Add a ${label.toLowerCase()}`}">${src ? `<img src="${src}" alt="">` : `<span>+ ${label}</span>`}</button>${src ? `<button class="photo-del" data-photo-del="${id}" title="Remove" aria-label="Remove">✕</button>` : ''}</span>`;
}
// Singers, Judges and Setup all edit the same draft, saved together by any of their Save setup buttons
const SETUP_PANES = ['tab-singers', 'tab-judges', 'tab-setup'];
const inSetup = (el) => SETUP_PANES.some((id) => $(id).contains(el));
const redrawSetup = () => { for (const id of SETUP_PANES) $(id)._html = null; renderSetup(); };
const onSetup = (type, fn) => { for (const id of SETUP_PANES) $(id).addEventListener(type, fn); };
onSetup('change', (e) => {
  if (e.target.id !== 'showVersion') return;
  localStorage.setItem('voice-show-version', e.target.checked ? '1' : '0');
  showPageVersion();
});
onSetup('input', (e) => {
  const t = e.target;
  if (!t.dataset.k) return;
  if (t.dataset.k === 'audienceWeight') draft.audienceWeight = t.value;
  else if (t.dataset.k === 'instagram') draft.instagram = t.value;
  else if (t.dataset.k === 'prizeTitle') draft.prizeTitle = t.value;
  else if (t.dataset.k === 'showAt') draft.showAt = t.value;
  else if (t.dataset.k === 'singerInfo') draft.singerInfo = t.value;
  else if (t.dataset.k === 'slideAll') draft.slideSecs.all = t.value;
  else if (t.dataset.k === 'slideSecs') draft.slideSecs[t.dataset.f] = t.value;
  else if (t.dataset.k === 'slideOn') draft.slideOff = t.checked ? draft.slideOff.filter((x) => x !== t.dataset.f) : [...new Set([...draft.slideOff, t.dataset.f])];
  else draft[t.dataset.k][t.dataset.i][t.dataset.f] = t.value;
  draftDirty = true;
  setupStatus = '';
  if (t.dataset.f === 'weight' || t.dataset.k === 'audienceWeight') { // refresh the % column without losing focus
    const totalW = draft.judges.reduce((s, j) => s + (Number(j.weight) || 0), 0) + (Number(draft.audienceWeight) || 0);
    const pcts = $('tab-judges').querySelectorAll('.judges .pct');
    [...draft.judges.map((j) => j.weight), draft.audienceWeight].forEach((w, i) => {
      if (pcts[i]) pcts[i].textContent = totalW ? `${Math.round(((Number(w) || 0) / totalW) * 100)}%` : '–';
    });
  }
});
onSetup('click', async (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  if (t.dataset.flagPick) { openFlagPicker(t, Number(t.dataset.flagPick)); return; }
  if (t.dataset.photo) { pickPhoto(t.dataset.photo); return; }
  if (t.dataset.walkon) { walkonFor = t.dataset.walkon; walkonInput.value = ''; walkonInput.click(); return; }
  if (t.dataset.walkonPlay) { playWalkon(t.dataset.walkonPlay); return; }
  if (t.dataset.walkonDel) {
    if (confirm('Remove this walk-on clip?')) fs.deleteDoc(fs.doc(db, 'voicePhotos', `${t.dataset.walkonDel}-walkon`)).catch(fail("Couldn't remove the clip"));
    return;
  }
  if (t.dataset.photoDel) {
    if (confirm('Remove this photo?')) fs.deleteDoc(fs.doc(db, 'voicePhotos', t.dataset.photoDel)).catch(fail("Couldn't remove the photo"));
    return;
  }
  if (t.dataset.add === 'performers') { draft.performers.push({ id: newId(), name: '', first: '', last: '', email: singerAccessLoaded ? '' : undefined, song: '', artist: '', hometown: '' }); draftDirty = true; renderSetup(); $('tab-singers').querySelector('.edit-list li:last-child input')?.focus(); }
  else if (t.dataset.add === 'sponsors' || t.dataset.add === 'thanks') { draft[t.dataset.add].push({ id: newId() }); draftDirty = true; renderSetup(); }
  else if (t.dataset.add === 'judges') { draft.judges.push({ id: newId(), name: '', email: '', weight: 1 }); draftDirty = true; renderSetup(); }
  else if (t.dataset.del) {
    const item = draft[t.dataset.del][t.dataset.i];
    if (t.dataset.del === 'performers' && (live.opened || []).includes(item.id) && !confirm(`${item.name} has already been on stage. Delete them and hide their scores?`)) return;
    draft[t.dataset.del].splice(Number(t.dataset.i), 1); draftDirty = true; renderSetup();
  } else if (t.dataset.setup === 'discard') { draftDirty = false; setupStatus = ''; renderSetup(); }
  else if (t.dataset.setup === 'save') saveSetup();
  else if (t.dataset.setup === 'info-reset') { if (confirm('Put back the original sign-up form text?')) { draft.singerInfo = DEFAULT_SINGER_INFO; draftDirty = true; renderSetup(); } }
  else if (t.dataset.details) openDetails(t.dataset.details, (t.dataset.hl || '').split(',').filter(Boolean));
  else if (t.dataset.noteDismiss) {
    const ids = t.dataset.noteDismiss === 'all' ? notes.filter((n) => n.from === 'singer' && !n.seen).map((n) => n.id) : [t.dataset.noteDismiss];
    for (const id of ids) { const n = notes.find((x) => x.id === id); if (n) n.seen = true; fs.updateDoc(fs.doc(db, 'voiceNotes', id), { seen: true }).catch(fail("Couldn't dismiss it")); }
    redrawSetup(); scheduleRender();
  } else if (t.dataset.lock) {
    const v = $('singerLock')?.value;
    if (t.dataset.lock === 'save' && !v) { notice('Pick a date and time first.', 'err'); return; }
    const at = t.dataset.lock === 'save' ? fs.Timestamp.fromDate(new Date(v)) : null;
    fs.setDoc(fs.doc(db, 'voice', 'config'), { singerLockAt: at }, { merge: true })
      .then(() => notice(at ? `Singers can change their details until ${esc(whenText(at.toMillis()))}.` : 'No deadline: singers can change their details any time.', '', 4000))
      .catch(fail("Couldn't save the date"));
  }
  else if (t.dataset.setup === 'import') openImport();
  else if (t.dataset.setup === 'form-preview') { formPreview = true; $('sform')._for = null; for (const k of Object.keys(myPhotos)) delete myPhotos[k]; render(); scrollTo(0, 0); }
  else if (t.id === 'resetAll') resetAll();
  else if (t.id === 'loadTest') loadTestData();
  else if (t.id === 'restoreSetup') restoreSetup();
});

// Flag picker: click the flag next to a hometown, type a country, pick it
function openFlagPicker(btn, i, opts) {
  document.querySelector('.flag-pop')?.remove();
  const p = opts ? opts.target : draft.performers[i];
  const pop = document.createElement('div');
  pop.className = 'flag-pop';
  pop.innerHTML = `<input type="text" placeholder="Type a country…" aria-label="Country" autocomplete="off" spellcheck="false"><ul role="listbox"></ul>`;
  const input = pop.querySelector('input'), list = pop.querySelector('ul');
  let items = [], sel = 0;
  const pick = (flag) => {
    p.flag = flag;
    if (opts) { close(); opts.onPick(); return; }
    draftDirty = true; setupStatus = '';
    close();
    btn.outerHTML = flagButton(p, i);
    $('tab-singers').querySelector(`[data-flag-pick="${i}"]`)?.focus();
  };
  const draw = () => {
    const q = input.value;
    items = [...(q.trim() ? [] : [{ code: '', name: 'Auto (from the hometown)', flag: flagFor(p.hometown) || '✨' }, { code: 'none', name: 'No flag', flag: '🚫' }]), ...searchCountries(q)];
    sel = Math.min(sel, Math.max(0, items.length - 1));
    list.innerHTML = items.length ? items.map((c, k) => `<li role="option" data-k="${k}"${k === sel ? ' class="on" aria-selected="true"' : ''}${c.code === (p.flag || '') && !q ? ' data-cur' : ''}><span class="f">${c.flag}</span>${esc(c.name)}</li>`).join('')
      : '<li class="empty">No country found</li>';
    list.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  };
  const place = () => {
    const r = btn.getBoundingClientRect();
    pop.style.top = `${window.scrollY + r.bottom + 6}px`;
    pop.style.left = `${Math.max(8, Math.min(window.scrollX + r.right - 260, window.scrollX + document.documentElement.clientWidth - 268))}px`;
  };
  const outside = (e) => { if (!pop.contains(e.target) && e.target !== btn) close(); };
  const close = () => { pop.remove(); document.removeEventListener('mousedown', outside, true); window.removeEventListener('resize', place); };
  input.addEventListener('input', () => { sel = 0; draw(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % Math.max(1, items.length); draw(); }
    else if (e.key === 'Enter') { e.preventDefault(); if (items[sel]) pick(items[sel].code); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); btn.focus(); }
    else if (e.key === 'Tab') close();
  });
  list.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus in the box
  list.addEventListener('click', (e) => { const li = e.target.closest('li[data-k]'); if (li) pick(items[Number(li.dataset.k)].code); });
  document.body.append(pop);
  place(); draw(); input.focus();
  document.addEventListener('mousedown', outside, true);
  window.addEventListener('resize', place);
}

// Photo upload: one hidden file picker, reused for every row
let photoFor = null;
const photoInput = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*', hidden: true });
document.body.append(photoInput);
// ---- judge walk-on clips: pick any song, choose where the clip starts and how long it runs, and it's trimmed
// here (mono, 22 kHz WAV, faded out at the end) so it fits in a document. The big screen plays it as the judge appears.
const WALKON_RATE = 22050, WALKON_MAX = 10;
let walkonFor = '';
const walkonInput = Object.assign(document.createElement('input'), { type: 'file', accept: 'audio/*,.mp3,.m4a,.wav,.aac,.ogg,.flac,.aif,.aiff', hidden: true });
document.body.append(walkonInput);
function walkonButtons(id) {
  const has = !!photo(`${id}-walkon`);
  return has
    ? `<button class="btn sm ghost" data-walkon-play="${id}" title="Play the walk-on clip" aria-label="Play the walk-on clip">▶</button><button class="btn sm" data-walkon="${id}" title="Change the clip played when they're revealed">♪ Walk-on</button><button class="photo-del walkon-del" data-walkon-del="${id}" title="Remove the walk-on clip" aria-label="Remove the walk-on clip">✕</button>`
    : `<button class="btn sm ghost" data-walkon="${id}" title="Pick a song: a few seconds of it play on the big screen when they're revealed (optional)">+ Walk-on</button>`;
}
// ---- Audio balance: every clip the big screen plays is measured and turned down to a common level,
// then each has its own volume slider (Audio balance tab, saved in voice/config audioVolumes).
const TARGET_DB = -20; // average loudness (dBFS, quiet parts ignored) that every clip is brought down to
const levels = new Map(); // clip address -> measured loudness in dB (null = can't be measured)
async function measureDb(buf) {
  const AC = window.AudioContext || window.webkitAudioContext, ctx = new AC();
  try {
    const a = await ctx.decodeAudioData(buf);
    const chans = Array.from({ length: a.numberOfChannels }, (_, i) => a.getChannelData(i));
    const block = Math.floor(a.sampleRate * 0.4), step = 4;
    let sum = 0, n = 0;
    for (let i = 0; i + block <= a.length; i += block) {
      let e = 0, k = 0;
      for (const c of chans) for (let j = i; j < i + block; j += step) { e += c[j] * c[j]; k++; }
      e /= k;
      if (e > 1e-5) { sum += e; n++; } // skip near-silence (below about −50 dB)
    }
    return n ? Math.round(100 * Math.log10(sum / n)) / 10 : null;
  } finally { ctx.close?.(); }
}
async function measureSrc(src) {
  if (!src || levels.has(src)) return levels.get(src);
  levels.set(src, undefined);
  try { levels.set(src, await measureDb(await (await fetch(src)).arrayBuffer())); } catch { levels.set(src, null); }
  return levels.get(src);
}
const levelGain = (db) => L.levelGain(db, TARGET_DB);
const manualVol = (key) => L.manualVol(config.audioVolumes, key);
function clipLevel(key, src) {
  if (key.startsWith('track:')) { const v = singerDetails[key.slice(6)]?.trackDb; if (v !== '' && v != null) return Number(v); }
  return levels.get(src) ?? null;
}
const volumeFor = (key, src) => levelGain(clipLevel(key, src)) * manualVol(key);

const walkonPlayer = new Audio();
function playWalkon(id) {
  const clip = photo(`${id}-walkon`);
  if (!clip) return;
  if (!walkonPlayer.paused && walkonPlayer.src === clip) { walkonPlayer.pause(); return; }
  walkonPlayer.src = clip; walkonPlayer.volume = volumeFor(`walkon:${id}`, clip); walkonPlayer.currentTime = 0; walkonPlayer.play().catch(() => {});
}
// Mono 16-bit WAV as a data URL
function wavDataUrl(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2), v = new DataView(buf);
  const str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 0x7fff, true);
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return `data:audio/wav;base64,${btoa(bin)}`;
}
async function cutWalkon(buffer, start, len) {
  const off = new OfflineAudioContext(1, Math.ceil(len * WALKON_RATE), WALKON_RATE);
  const src = off.createBufferSource(), g = off.createGain();
  src.buffer = buffer; src.connect(g); g.connect(off.destination);
  const fade = Math.min(0.6, len / 4);
  g.gain.setValueAtTime(0, 0); g.gain.linearRampToValueAtTime(1, 0.03);
  g.gain.setValueAtTime(1, len - fade); g.gain.linearRampToValueAtTime(0, len);
  src.start(0, start, len);
  return wavDataUrl((await off.startRendering()).getChannelData(0), WALKON_RATE);
}
const mss = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
// Resolves to the clip's data URL, or null if cancelled
function walkonEditor(file, name) {
  return new Promise((resolve, reject) => {
    const ac = new (window.AudioContext || window.webkitAudioContext)();
    file.arrayBuffer().then((b) => ac.decodeAudioData(b)).then((buffer) => {
      const dur = buffer.duration;
      const wrap = document.createElement('div');
      wrap.className = 'crop-modal';
      wrap.innerHTML = `<div class="crop-box walkon-box" role="dialog" aria-modal="true" aria-label="Walk-on clip">
        <h3>Walk-on clip <span class="muted small">${esc(name)}</span></h3>
        <p class="muted small">${esc(file.name)} · ${mss(dur)}</p>
        <label class="field"><span>Starts at <b data-w="startTxt">0:00.0</b></span><input type="range" data-w="start" min="0" step="0.1" value="0"></label>
        <label class="field"><span>Length (seconds)</span><input type="number" data-w="len" min="1" max="${WALKON_MAX}" step="0.5" value="5"></label>
        <p class="hint">Plays on the big screen the moment they're revealed. It fades out at the end.</p>
        <div class="actions"><button class="btn sm ghost" data-w="play">▶ Preview</button><span class="spacer"></span><button class="btn ghost" data-w="cancel">Cancel</button><button class="btn primary" data-w="save">Save</button></div>
      </div>`;
      document.body.append(wrap);
      const q = (k) => wrap.querySelector(`[data-w="${k}"]`);
      const len = () => Math.max(1, Math.min(WALKON_MAX, Number(q('len').value) || 5, dur));
      const sync = () => { q('start').max = Math.max(0, dur - len()).toFixed(1); if (Number(q('start').value) > Number(q('start').max)) q('start').value = q('start').max; q('startTxt').textContent = mss(Number(q('start').value)); };
      sync();
      let playing = null;
      const stop = () => { try { playing?.stop(); } catch { /* already stopped */ } playing = null; q('play').textContent = '▶ Preview'; };
      const close = (v) => { stop(); wrap.remove(); ac.close(); resolve(v); };
      q('start').addEventListener('input', () => { sync(); if (playing) { stop(); q('play').click(); } });
      q('len').addEventListener('input', sync);
      q('play').addEventListener('click', () => {
        if (playing) return stop();
        const src = ac.createBufferSource(), g = ac.createGain(), t = ac.currentTime, L = len(), fade = Math.min(0.6, L / 4);
        src.buffer = buffer; src.connect(g); g.connect(ac.destination);
        g.gain.setValueAtTime(1, t + L - fade); g.gain.linearRampToValueAtTime(0, t + L);
        src.start(0, Number(q('start').value), L);
        src.onended = () => { if (playing === src) stop(); };
        playing = src; q('play').textContent = '■ Stop';
      });
      q('cancel').addEventListener('click', () => close(null));
      wrap.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(null); });
      q('save').addEventListener('click', async () => {
        q('save').disabled = true; q('save').textContent = 'Saving…';
        try { const data = await cutWalkon(buffer, Number(q('start').value), len()); close(data); } catch (err) { stop(); wrap.remove(); ac.close(); reject(err); }
      });
      q('start').focus();
    }).catch((err) => { ac.close(); reject(err); });
  });
}
walkonInput.addEventListener('change', async () => {
  const file = walkonInput.files[0], id = walkonFor;
  if (!file || !id) return;
  const j = judgeList().find((x) => x.id === id) || draft?.judges?.find((x) => x.id === id);
  try {
    const data = await walkonEditor(file, j?.name || 'Judge');
    if (!data) return;
    setupStatus = 'Saving walk-on clip…'; redrawSetup();
    await fs.setDoc(fs.doc(db, 'voicePhotos', `${id}-walkon`), { data, updatedAt: fs.serverTimestamp() });
    setupStatus = '✓ Walk-on clip saved';
  } catch (err) {
    setupStatus = err?.code ? `Couldn't save the clip: ${err.code}` : "Couldn't read that file. Try an MP3, M4A or WAV.";
  }
  redrawSetup();
});

function pickPhoto(id) {
  photoFor = id;
  photoInput.value = '';
  photoInput.click();
}
photoInput.addEventListener('change', async () => {
  const file = photoInput.files[0];
  if (!file || !photoFor) return;
  setupStatus = 'Uploading photo…'; redrawSetup();
  try {
    const id = photoFor;
    // Profile photos crop to a circle; everything else (logos, trophies, prizes) is a freeform crop
    const kind = /^sp-/.test(id) ? { aspect: 1, round: true, title: 'Sponsor logo' }
      : /^th-.*-logo$/.test(id) ? { aspect: 1, round: true, title: 'Logo (who provided it)' }
      : /^th-/.test(id) ? { aspect: 1, round: true, title: 'Picture' }
      : id === 'logo' ? { free: true, title: 'Club logo' }
      : /-logo$/.test(id) ? { free: true, title: 'Judge logo' }
      : /^(trophy|prize)/.test(id) ? { free: true, title: id.startsWith('trophy') ? 'Trophy picture' : 'Prize picture' }
      : { aspect: 1, round: true, title: 'Photo' };
    const data = kind.free ? await freeCrop(file, kind) : await cropImage(file, kind);
    if (!data) { setupStatus = ''; redrawSetup(); return; }
    await fs.setDoc(fs.doc(db, 'voicePhotos', id), { data, updatedAt: fs.serverTimestamp() });
    setupStatus = '✓ Photo saved';
  } catch (err) {
    setupStatus = err?.code ? `Couldn't save the photo: ${err.code}` : "Couldn't read that image. Try a JPG or PNG.";
  }
  redrawSetup();
});

// "Move and scale": drag to move, zoom with the slider, scroll wheel or a pinch, then save the framed part.
// Singer and judge photos get a circle guide (that's how they're shown). Logos, trophies and prizes may also be
// zoomed out to fit, keeping see-through edges. Resolves to a data URL, or null if cancelled.
// A canvas as a data URL small enough for Firestore: PNG (shrunk if needed) when it has see-through parts, else JPEG
function encodeCanvas(c, alpha) {
  let data;
  if (alpha) {
    data = c.toDataURL('image/png');
    while (data.length > 900000 && c.width > 200) {
      const t = document.createElement('canvas');
      t.width = Math.round(c.width * 0.8); t.height = Math.round(c.height * 0.8);
      t.getContext('2d').drawImage(c, 0, 0, t.width, t.height);
      c.width = t.width; c.height = t.height; c.getContext('2d').drawImage(t, 0, 0);
      data = c.toDataURL('image/png');
    }
  } else {
    let q = 0.85; data = c.toDataURL('image/jpeg', q);
    while (data.length > 700000 && q > 0.35) { q -= 0.1; data = c.toDataURL('image/jpeg', q); }
  }
  return data;
}

// Freeform crop for logos, trophies and prizes: the whole picture with a box you drag and resize to any shape.
// A picture with a see-through background starts with the box hugging what's visible, so empty space is already gone.
function freeCrop(file, { alpha = true, title = 'Picture' } = {}) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('unreadable')); };
    img.onload = () => {
      const iw = img.naturalWidth, ih = img.naturalHeight;
      // The visible part's bounds (pixels that aren't fully see-through), from a small copy
      const trimmed = () => {
        const k = Math.min(1, 600 / Math.max(iw, ih)), w = Math.max(1, Math.round(iw * k)), h = Math.max(1, Math.round(ih * k));
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0, w, h);
        const d = g.getImageData(0, 0, w, h).data;
        let x0 = w, y0 = h, x1 = -1, y1 = -1;
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (d[(y * w + x) * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        if (x1 < 0) return { x: 0, y: 0, w: iw, h: ih };
        const X0 = Math.max(0, Math.floor(x0 / k) - 2), Y0 = Math.max(0, Math.floor(y0 / k) - 2);
        return { x: X0, y: Y0, w: Math.min(iw, Math.ceil((x1 + 1) / k) + 2) - X0, h: Math.min(ih, Math.ceil((y1 + 1) / k) + 2) - Y0 };
      };
      const whole = { x: 0, y: 0, w: iw, h: ih };
      let rect = alpha ? trimmed() : { ...whole };
      const wrap = document.createElement('div');
      wrap.className = 'crop-modal';
      wrap.innerHTML = `<div class="crop-box" role="dialog" aria-modal="true" aria-label="Crop">
        <h3>Crop <span class="muted small">${esc(title)}</span></h3>
        <div class="free-stage"><img alt="" draggable="false"><div class="free-clip"><div class="free-shade"></div></div><div class="free-rect">${['n', 'e', 's', 'w', 'ne', 'nw', 'se', 'sw'].map((h) => `<span class="free-h ${h}" data-h="${h}"></span>`).join('')}</div></div>
        <p class="hint">Drag the box to move it and its edges or corners to crop to any shape.</p>
        <div class="actions"><button class="btn sm ghost" data-crop="trim"${alpha ? '' : ' hidden'}>Trim empty space</button><button class="btn sm ghost" data-crop="all">Whole picture</button><span class="spacer"></span><button class="btn ghost" data-crop="cancel">Cancel</button><button class="btn primary" data-crop="save">Save</button></div>
      </div>`;
      document.body.append(wrap);
      const stage = wrap.querySelector('.free-stage'), pic = stage.querySelector('img'), box = stage.querySelector('.free-rect'), shade = stage.querySelector('.free-shade');
      pic.src = url;
      let d = 1; // screen pixels per picture pixel
      const draw = () => { box.style.cssText = shade.style.cssText = `left:${rect.x * d}px;top:${rect.y * d}px;width:${rect.w * d}px;height:${rect.h * d}px`; };
      const layout = () => {
        const maxW = wrap.querySelector('.crop-box').clientWidth - 36, maxH = innerHeight * 0.6;
        d = Math.min(maxW / iw, maxH / ih);
        stage.style.width = `${iw * d}px`; stage.style.height = `${ih * d}px`;
        draw();
      };
      layout();
      addEventListener('resize', layout);
      let drag = null;
      stage.addEventListener('pointerdown', (e) => {
        const h = e.target.dataset?.h || (e.target.closest('.free-rect') ? 'move' : null);
        if (!h) return;
        e.preventDefault(); stage.setPointerCapture(e.pointerId);
        drag = { h, sx: e.clientX, sy: e.clientY, r: { ...rect } };
      });
      stage.addEventListener('pointermove', (e) => {
        if (!drag) return;
        const dx = (e.clientX - drag.sx) / d, dy = (e.clientY - drag.sy) / d, o = drag.r, min = 12 / d;
        let { x, y, w, h } = o;
        if (drag.h === 'move') { x = Math.min(Math.max(0, o.x + dx), iw - o.w); y = Math.min(Math.max(0, o.y + dy), ih - o.h); } else {
          if (drag.h.includes('w')) { x = Math.min(Math.max(0, o.x + dx), o.x + o.w - min); w = o.x + o.w - x; }
          if (drag.h.includes('e')) w = Math.min(Math.max(min, o.w + dx), iw - o.x);
          if (drag.h.includes('n')) { y = Math.min(Math.max(0, o.y + dy), o.y + o.h - min); h = o.y + o.h - y; }
          if (drag.h.includes('s')) h = Math.min(Math.max(min, o.h + dy), ih - o.y);
        }
        rect = { x, y, w, h }; draw();
      });
      const up = () => { drag = null; };
      stage.addEventListener('pointerup', up);
      stage.addEventListener('pointercancel', up);
      const done = (result) => { removeEventListener('resize', layout); removeEventListener('keydown', keys); wrap.remove(); URL.revokeObjectURL(url); resolve(result); };
      const save = () => {
        // The boxed part at its own resolution, at most 900px on its long side
        const sw = Math.max(1, Math.round(rect.w)), sh = Math.max(1, Math.round(rect.h)), k = Math.min(1, 900 / Math.max(sw, sh));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(sw * k)); c.height = Math.max(1, Math.round(sh * k));
        const ctx = c.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        if (!alpha) { ctx.fillStyle = '#140b10'; ctx.fillRect(0, 0, c.width, c.height); }
        ctx.drawImage(img, Math.round(rect.x), Math.round(rect.y), sw, sh, 0, 0, c.width, c.height);
        done(encodeCanvas(c, alpha));
      };
      const keys = (e) => { if (e.key === 'Escape') done(null); else if (e.key === 'Enter') save(); };
      addEventListener('keydown', keys);
      // A drag that ends outside the box mustn't count as a click on the backdrop
      let downOnBackdrop = false;
      wrap.addEventListener('pointerdown', (e) => { downOnBackdrop = e.target === wrap; });
      wrap.addEventListener('click', (e) => {
        const b = e.target.closest('[data-crop]');
        if (!b) { if (e.target === wrap && downOnBackdrop) done(null); return; }
        const a = b.dataset.crop;
        if (a === 'save') save(); else if (a === 'cancel') done(null);
        else { rect = a === 'trim' ? trimmed() : { ...whole }; draw(); }
      });
      wrap.querySelector('[data-crop=save]').focus();
    };
    img.src = url;
  });
}

function cropImage(file, { aspect = 1, round = false, alpha = false, shrink = false, title = 'Photo' } = {}) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('unreadable')); };
    img.onload = () => {
      const iw = img.naturalWidth, ih = img.naturalHeight;
      const wrap = document.createElement('div');
      wrap.className = 'crop-modal';
      wrap.innerHTML = `<div class="crop-box" role="dialog" aria-modal="true" aria-label="Move and scale">
        <h3>Move and scale <span class="muted small">${esc(title)}</span></h3>
        <div class="crop-frame${round ? ' round' : ''}" style="aspect-ratio:${aspect}"><img alt="" draggable="false"><span class="crop-guide"></span></div>
        <label class="crop-zoom"><span aria-hidden="true">−</span><input type="range" min="0" max="1000" value="0" aria-label="Zoom"><span aria-hidden="true">+</span></label>
        <p class="hint">Drag to move. Zoom with the slider, the scroll wheel or two fingers.</p>
        <div class="actions"><button class="btn ghost" data-crop="cancel">Cancel</button><button class="btn primary" data-crop="save">Save</button></div>
      </div>`;
      document.body.append(wrap);
      const frame = wrap.querySelector('.crop-frame'), pic = frame.querySelector('img'), range = wrap.querySelector('input[type=range]');
      pic.src = url;
      pic.style.width = `${iw}px`; pic.style.height = `${ih}px`;
      let W = 0, H = 0, sMin = 1, sMax = 1, s = 1, x = 0, y = 0;
      const clamp = () => {
        const w = iw * s, h = ih * s;
        x = Math.min(Math.max(x, Math.min(0, W - w)), Math.max(0, W - w));
        y = Math.min(Math.max(y, Math.min(0, H - h)), Math.max(0, H - h));
      };
      const draw = () => { clamp(); pic.style.transform = `translate(${x}px, ${y}px) scale(${s})`; range.value = Math.round(Math.log(s / sMin) / Math.log(sMax / sMin) * 1000) || 0; };
      // zoom to a new scale, keeping the point (cx, cy) in the frame still
      const zoomTo = (ns, cx = W / 2, cy = H / 2) => { ns = Math.min(sMax, Math.max(sMin, ns)); x = cx - (cx - x) * (ns / s); y = cy - (cy - y) * (ns / s); s = ns; draw(); };
      const layout = () => {
        const old = W;
        W = frame.clientWidth; H = frame.clientHeight;
        const cover = Math.max(W / iw, H / ih), contain = Math.min(W / iw, H / ih);
        sMin = shrink ? contain : cover;
        sMax = Math.max(cover * 5, sMin * 1.01);
        if (!old) { s = cover; x = (W - iw * s) / 2; y = (H - ih * s) / 2; } else { const k = W / old; s *= k; x *= k; y *= k; }
        draw();
      };
      layout();
      addEventListener('resize', layout);
      range.addEventListener('input', () => zoomTo(sMin * (sMax / sMin) ** (range.value / 1000)));
      frame.addEventListener('wheel', (e) => { e.preventDefault(); const r = frame.getBoundingClientRect(); zoomTo(s * Math.exp(-e.deltaY / 400), e.clientX - r.left, e.clientY - r.top); }, { passive: false });
      const pts = new Map();
      let last = null;
      frame.addEventListener('pointerdown', (e) => { frame.setPointerCapture(e.pointerId); pts.set(e.pointerId, [e.clientX, e.clientY]); last = null; });
      frame.addEventListener('pointermove', (e) => {
        if (!pts.has(e.pointerId)) return;
        pts.set(e.pointerId, [e.clientX, e.clientY]);
        const r = frame.getBoundingClientRect(), p = [...pts.values()];
        const cx = p.reduce((a, q) => a + q[0], 0) / p.length - r.left, cy = p.reduce((a, q) => a + q[1], 0) / p.length - r.top;
        const dist = p.length > 1 ? Math.hypot(p[0][0] - p[1][0], p[0][1] - p[1][1]) : 0;
        if (last && last.n === p.length) {
          x += cx - last.cx; y += cy - last.cy;
          if (dist && last.dist) zoomTo(s * dist / last.dist, cx, cy); else draw();
        }
        last = { cx, cy, dist, n: p.length };
      });
      const up = (e) => { pts.delete(e.pointerId); last = null; };
      frame.addEventListener('pointerup', up);
      frame.addEventListener('pointercancel', up);
      const done = (result) => { removeEventListener('resize', layout); removeEventListener('keydown', keys); wrap.remove(); URL.revokeObjectURL(url); resolve(result); };
      const save = () => {
        // The framed part, at up to 900px on its long side
        const outW = Math.round(aspect >= 1 ? 900 : 900 * aspect), outH = Math.round(outW / aspect);
        const c = document.createElement('canvas');
        c.width = outW; c.height = outH;
        const ctx = c.getContext('2d'), k = outW / W;
        ctx.imageSmoothingQuality = 'high';
        if (!alpha) { ctx.fillStyle = '#140b10'; ctx.fillRect(0, 0, outW, outH); }
        ctx.drawImage(img, x * k, y * k, iw * s * k, ih * s * k);
        const data = encodeCanvas(c, alpha);
        done(data);
      };
      const keys = (e) => { if (e.key === 'Escape') done(null); else if (e.key === 'Enter') save(); };
      addEventListener('keydown', keys);
      // A drag that ends outside the box mustn't count as a click on the backdrop
      let downOnBackdrop = false;
      wrap.addEventListener('pointerdown', (e) => { downOnBackdrop = e.target === wrap; });
      wrap.addEventListener('click', (e) => {
        const b = e.target.closest('[data-crop]');
        if (b) b.dataset.crop === 'save' ? save() : done(null);
        else if (e.target === wrap && downOnBackdrop) done(null);
      });
      wrap.querySelector('[data-crop=save]').focus();
    };
    img.src = url;
  });
}

async function saveSetup() {
  const ps = draft.performers.map((p) => {
    let first = String(p.first ?? '').trim(), last = String(p.last ?? '').trim();
    if (!first && !last && singerDetails[p.id]) { first = singerDetails[p.id].first || ''; last = singerDetails[p.id].last || ''; }
    return { id: p.id || newId(), name: `${first} ${last}`.trim(), first, last, song: (p.song || '').trim(), artist: (p.artist || '').trim(), hometown: (p.hometown || '').trim(), flag: p.flag || '',
      email: p.email === undefined ? undefined : String(p.email).trim().toLowerCase() };
  }).filter((p) => p.name || p.email);
  const badSinger = ps.find((p) => p.email && !/^[^@\s/]+@[^@\s/]+\.[^@\s/]+$/.test(p.email));
  if (badSinger) { setupStatus = `${badSinger.name || badSinger.email}: that email doesn't look right.`; return renderSetup(); }
  const sEmails = ps.map((p) => p.email).filter(Boolean);
  if (new Set(sEmails).size !== sEmails.length) { setupStatus = 'Two singers have the same email.'; return renderSetup(); }
  const js = draft.judges.map((j) => ({ id: judgeId(j), name: j.name.trim(), email: j.email.trim().toLowerCase(), weight: Math.max(0, Number(j.weight) || 0), title: (j.title || '').trim() }))
    .filter((j) => j.name || j.email);
  const bad = js.find((j) => !j.name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(j.email));
  if (bad) { setupStatus = `Each judge needs a name and a valid email (check "${bad.name || bad.email}").`; return renderSetup(); }
  const emails = js.map((j) => j.email);
  if (new Set(emails).size !== emails.length) { setupStatus = 'Two judges have the same email.'; return renderSetup(); }
  const both = ps.find((p) => p.email && emails.includes(p.email));
  if (both) { setupStatus = `${both.email} is both a singer and a judge. Use a different email for one of them.`; return renderSetup(); }
  const clash = audience.find((a) => emails.includes(a.email));
  if (clash && !confirm(`${clash.name} (${clash.email}) is checked in as an audience member. Their audience votes stop counting once they're a judge. Continue?`)) return;
  setupStatus = 'Saving…'; renderSetup();
  try {
    for (const p of ps) {
      const d = singerDetails[p.id];
      if (!d?.submittedAt) continue;
      const ch = {};
      for (const k of SYNC_FIELDS) if (p[k] && p[k] !== String(d[k] ?? '').trim()) ch[k] = p[k];
      if (!Object.keys(ch).length) continue;
      await fs.setDoc(fs.doc(db, 'voiceSingers', p.id), { ...ch, updatedAt: fs.serverTimestamp() }, { merge: true });
      Object.assign(d, ch);
      addNote(p.id, 'host', Object.keys(ch)); emailSinger(p.id, Object.keys(ch));
    }
    await fs.setDoc(fs.doc(db, 'voice', 'config'), {
      performers: ps.map(({ email, ...p }) => p), judges: js, judgeEmails: emails, singerInfo: draft.singerInfo === DEFAULT_SINGER_INFO ? null : String(draft.singerInfo ?? ''), instagram: String(draft.instagram || '').trim().replace(/^@/, ''),
      ...slideSave(), prizeTitle: String(draft.prizeTitle || '').trim(), showAt: draft.showAt ? fs.Timestamp.fromDate(new Date(draft.showAt)) : null, prizes: draft.prizes.map((p) => ({ name: String(p.name || '').trim() })), audienceWeight: Math.max(0, Number(draft.audienceWeight) || 0),
    }, { merge: true });
    if (clash) await fs.deleteDoc(fs.doc(db, 'voiceAudience', clash.id));
    draftDirty = false;
    const nameless = ps.filter((p) => !p.name).length;
    setupStatus = nameless ? `✓ Saved. ${nameless} singer${nameless === 1 ? ' has' : 's have'} no name yet: it fills in when they send the sign-up form (or type one).` : '✓ Saved';
    // Singer sign-in: one private doc per singer email (skipped if the emails never loaded, so nothing is lost)
    if (singerAccessLoaded) {
      const want = new Map(ps.filter((p) => p.email).map((p) => [p.email, { pid: p.id, first: p.first, last: p.last }]));
      const same = (a, d) => a && a.pid === d.pid && a.first === d.first && a.last === d.last;
      try {
        await Promise.all([
          ...[...want].filter(([em, d]) => !same(singerAccess.find((a) => a.email === em), d)).map(([em, d]) => fs.setDoc(fs.doc(db, 'voiceSingerAccess', em), d)),
          ...singerAccess.filter((a) => !want.has(a.email)).map((a) => fs.deleteDoc(fs.doc(db, 'voiceSingerAccess', a.email))),
        ]);
      } catch (err) { setupStatus = `Saved, but singer emails didn't save (${err.code || err.message}). Have the new Firestore rules been published?`; }
    }
  } catch (err) { setupStatus = `Couldn't save: ${err.code || err.message}`; }
  renderSetup();
}

// The pre-show slide settings, logos and thank-yous, as saved in voice/config
function slideSave() {
  const secs = (v) => (String(v ?? '').trim() === '' ? null : Math.max(3, Math.min(600, Math.round(Number(v)) || 10)));
  return {
    slideSecs: Object.fromEntries([['all', secs(draft.slideSecs.all) ?? 10], ...SLIDES.map(([id]) => [id, secs(draft.slideSecs[id])])]),
    slideOff: draft.slideOff.filter((id) => SLIDES.some(([x]) => x === id)),
    sponsors: draft.sponsors.map((x) => ({ id: x.id, name: String(x.name || '').trim() })).filter((x) => x.name || photo(`sp-${x.id}`)),
    thanks: draft.thanks.map((x) => ({ id: x.id, what: String(x.what || '').trim(), by: String(x.by || '').trim() }))
      .filter((x) => x.what || x.by || photo(`th-${x.id}`) || photo(`th-${x.id}-logo`)),
  };
}

// Delete every document in these collections
async function wipe(cols) {
  for (const c of cols) {
    const snap = await fs.getDocs(fs.collection(db, c));
    for (let i = 0; i < snap.docs.length; i += 400) {
      const b = fs.writeBatch(db);
      snap.docs.slice(i, i + 400).forEach((d) => b.delete(d.ref));
      await b.commit();
    }
  }
}
// Back to an empty stage: no singer up, nobody sung yet, no finale
async function clearStage(opened = []) {
  await fs.setDoc(fs.doc(db, 'voice', 'live'), { current: null, phase: 'preshow', opened, endsAt: null });
  await fs.setDoc(fs.doc(db, 'voice', 'results'), {}); // left over from when scores were revealed; keep it empty
  await fs.updateDoc(fs.doc(db, 'voice', 'secret'), { finale: fs.deleteField() }).catch(() => {});
}
async function resetAll() {
  const alsoAud = $('resetAudience').checked;
  if (!confirm(`Delete all ${votes.length} audience votes and ${jscores.length} judge scores${alsoAud ? `, and remove all ${audience.length} checked-in people` : ''}? This can't be undone.`)) return;
  // Asked three times on purpose: this wipes the show's results
  if (!confirm("Are you sure you want to delete all votes and scores? Again, this CAN'T be undone.")) return;
  if (!confirm('Final warning! ONCE YOU DELETE THE VOTES, THEY CANNOT BE RECOVERED. Continue?')) return;
  try {
    await wipe(['voiceVotes', 'voiceJudgeScores', ...(alsoAud ? ['voiceAudience'] : [])]);
    await clearStage();
    if (alsoAud) await fs.setDoc(fs.doc(db, 'voice', 'secret'), { banned: [], bannedInfo: {} }, { merge: true });
    setupStatus = '✓ Reset done';
  } catch (err) { setupStatus = `Reset failed partway: ${err.code || err.message}`; }
  renderSetup();
}

// ---- test data, for practising the show. Test check-ins, votes and judge scores have ids with "test-" in them:
// the rules let the host write those (and only those) without being a judge or audience member.
const TEST_SINGERS = [
  ['Singer 1', 'Rolling in the Deep', 'Adele', 'Kelowna, BC'], ['Singer 2', 'Uptown Funk', 'Bruno Mars', 'Vancouver, BC'],
  ['Singer 3', 'Valerie', 'Amy Winehouse', 'Punjab, India'], ['Singer 4', 'Mr. Brightside', 'The Killers', 'Calgary, AB'],
  ['Singer 5', 'Dreams', 'Fleetwood Mac', 'Mexico City, Mexico'], ['Singer 6', 'Valerie', 'Mark Ronson', 'Dublin, Ireland'],
  ['Singer 7', 'Someone Like You', 'Adele', 'Seoul, South Korea'], ['Singer 8', 'Shallow', 'Lady Gaga & Bradley Cooper', 'Montreal, QC'],
  ['Singer 9', 'Halo', 'Beyoncé', 'Toronto, ON'], ['Singer 10', 'Take On Me', 'a-ha', 'Penticton, BC'],
  ['Singer 11', 'Bohemian Rhapsody', 'Queen', 'Edmonton, AB'], ['Singer 12', 'Lucky', 'Jason Mraz & Colbie Caillat', 'Honolulu, USA'],
  ['Singer 13', 'Jolene', 'Dolly Parton', 'Nashville, USA'], ['Singer 14', 'Bad Guy', 'Billie Eilish', 'Surrey, BC'],
  ['Singer 15', 'Shake It Off', 'Taylor Swift', 'Victoria, BC'], ['Singer 16', 'Hallelujah', 'Leonard Cohen', 'Halifax, NS'],
  ['Singer 17', 'Respect', 'Aretha Franklin', 'Lagos, Nigeria'], ['Singer 18', 'Viva la Vida', 'Coldplay', 'London, UK'],
  ['Singer 19', 'Driver\'s License', 'Olivia Rodrigo', 'Kamloops, BC'], ['Singer 20', 'Love Story', 'Taylor Swift', 'Manila, Philippines'],
  ['Singer 21', 'Wonderwall', 'Oasis', 'Manchester, UK'], ['Singer 22', 'Stay With Me', 'Sam Smith', 'Saskatoon, SK'],
  ['Singer 23', 'Thinking Out Loud', 'Ed Sheeran', 'Winnipeg, MB'], ['Singer 24', 'Ironic', 'Alanis Morissette', 'Ottawa, ON'],
  ['Singer 25', 'Before He Cheats', 'Carrie Underwood', 'Vernon, BC'], ['Singer 26', 'Rolling in the Deep', 'Adele', 'Nairobi, Kenya'],
  ['Singer 27', 'Hotel California', 'Eagles', 'Los Angeles, USA'], ['Singer 28', 'Fix You', 'Coldplay', 'Regina, SK'],
  ['Singer 29', 'Bennie and the Jets', 'Elton John', 'Sydney, Australia'], ['Singer 30', 'Wrecking Ball', 'Miley Cyrus', 'Prince George, BC'],
  ['Singer 31', 'All of Me', 'John Legend', 'Kingston, Jamaica'], ['Singer 32', 'Total Eclipse of the Heart', 'Bonnie Tyler', 'Cardiff, Wales'],
];
// Each test singer signs in with a made-up email and has filled in the sign-up form, so their details can be opened and edited
const testSingerEmail = (i) => `singer${i + 1}.test@example.com`;
const TEST_JUDGES = [['Judge Maya', 'maya.test@example.com'], ['Judge Theo', 'theo.test@example.com'], ['Judge Sam', 'sam.test@example.com'], ['Judge Riley', 'riley.test@example.com']];
const TEST_OPENED = 10, TEST_FANS = 24;
// Pre-show slides: 4 "Brought to you by" logos and 3 "Special thanks" (made-up names; pictures drawn below)
const TEST_SPONSORS = [['ts1', 'Northside Pizza', '#e8513d'], ['ts2', 'Lakeview Coffee', '#7a4a2a'], ['ts3', 'Summit Sound Co.', '#2a6fdb'], ['ts4', 'Campus Print Shop', '#1f9d6b']];
const TEST_THANKS = [['tt1', 'Food', 'Northside Pizza', '#f5a623', '#e8513d'], ['tt2', 'Drinks', 'Lakeview Coffee', '#c2185b', '#7a4a2a'], ['tt3', 'Sound', 'Summit Sound Co.', '#00a3c4', null]];
// A square picture with words on a coloured background (shown cropped to a circle)
function testPicture(text, bg) {
  const c = document.createElement('canvas'); c.width = c.height = 240;
  const x = c.getContext('2d');
  x.fillStyle = bg; x.fillRect(0, 0, 240, 240);
  const words = text.toUpperCase().split(' ');
  x.font = '900 40px Montserrat, Arial, sans-serif';
  const size = Math.min(40, Math.floor(40 * 170 / Math.max(...words.map((w) => x.measureText(w).width))));
  x.font = `900 ${size}px Montserrat, Arial, sans-serif`;
  x.fillStyle = '#fff'; x.textAlign = 'center'; x.textBaseline = 'middle';
  words.forEach((w, i) => x.fillText(w, 120, 120 + (i - (words.length - 1) / 2) * size * 1.15));
  return c.toDataURL('image/jpeg', 0.85);
}
async function loadTestData() {
  if (!confirm(`Load test data? This deletes every vote, judge score and check-in, and swaps in ${TEST_SINGERS.length} test singers, 4 test judges, ${TEST_SPONSORS.length} sponsors and ${TEST_THANKS.length} special thanks.${config.testData ? '' : ' Your own singers, judges, sponsors and thanks are saved first; "Put my setup back" restores them.'}`)) return;
  setupStatus = 'Loading test data…'; renderSetup();
  try {
    await wipe(['voiceVotes', 'voiceJudgeScores', 'voiceAudience']);
    if (!config.testData) {
      await fs.setDoc(fs.doc(db, 'voice', 'secret'), { setupBackup: { performers: performers(), judges: judges(), audienceWeight: config.audienceWeight ?? 1, sponsors: config.sponsors || [], thanks: config.thanks || [] } }, { merge: true });
    }
    const ps = TEST_SINGERS.map(([name, song, artist, hometown], i) => ({ id: `t${String(i + 1).padStart(2, '0')}`, name, song, artist, hometown }));
    const js = TEST_JUDGES.map(([name, email], i) => ({ id: `tj${i + 1}`, name, email, weight: 1 }));
    const sponsors = TEST_SPONSORS.map(([id, name]) => ({ id, name }));
    const thanks = TEST_THANKS.map(([id, what, by]) => ({ id, what, by }));
    await fs.setDoc(fs.doc(db, 'voice', 'config'), { performers: ps, judges: js, judgeEmails: js.map((j) => j.email), audienceWeight: 1, testData: true, judgingLocked: false, sponsors, thanks }, { merge: true });
    const pic = (id, data) => fs.setDoc(fs.doc(db, 'voicePhotos', id), { data, updatedAt: fs.serverTimestamp() });
    await Promise.all([
      ...TEST_SPONSORS.map(([id, name, bg]) => pic(`sp-${id}`, testPicture(name, bg))),
      ...TEST_THANKS.flatMap(([id, what, by, bg, logoBg]) => [pic(`th-${id}`, testPicture(what, bg)), ...(logoBg ? [pic(`th-${id}-logo`, testPicture(by, logoBg))] : [])]),
    ]);
    const opened = ps.slice(0, TEST_OPENED).map((p) => p.id);
    await clearStage(opened);
    const signups = ps.flatMap((p, i) => {
      const email = testSingerEmail(i), [first, last] = splitName(p.name);
      return [[fs.doc(db, 'voiceSingerAccess', email), { pid: p.id, first, last }],
        [fs.doc(db, 'voiceSingers', p.id), { pid: p.id, uid: `test-s${String(i + 1).padStart(2, '0')}`, loginEmail: email, email, groupSize: '1 Person (solo)',
          first, last, pronouns: ['She/Her', 'He/Him', 'They/Them'][i % 3], hometown: p.hometown, studentNumber: String(30000000 + i * 1379),
          song: p.song, artist: p.artist, karafun: 'Yes, I would like to play the KaraFun version.', kfFound: 'yes', key: '0 (Original Key)',
          about: `Test singer ${i + 1}. Loves ${p.artist}.`, instagram: `testsinger${i + 1}`, consentShare: true, consentRules: true,
          submittedAt: fs.serverTimestamp(), updatedAt: fs.serverTimestamp() }]];
    });
    // Each singer gets a "true" level; judges and fans score around it
    const docs = [...signups];
    const fans = Array.from({ length: TEST_FANS }, (_, i) => `test-f${String(i + 1).padStart(2, '0')}`);
    fans.forEach((uid, i) => docs.push([fs.doc(db, 'voiceAudience', uid), { name: `Test fan ${i + 1}`, email: `fan${i + 1}.test@example.com`, code: 'TEST', joinedAt: fs.serverTimestamp() }]));
    const jitter = (n) => (Math.random() + Math.random() + Math.random() - 1.5) * n;
    for (const pid of opened) {
      const level = 5.5 + Math.random() * 3.5;
      js.forEach((j, i) => docs.push([fs.doc(db, 'voiceJudgeScores', `${pid}_test-j${i + 1}`),
        { pid, uid: `test-j${i + 1}`, email: j.email, score: Math.min(10, Math.max(0, Math.round((level + jitter(1.6)) * 2) / 2)), note: '', at: fs.serverTimestamp() }]));
      fans.forEach((uid) => { if (Math.random() < 0.85) docs.push([fs.doc(db, 'voiceVotes', `${pid}_${uid}`),
        { pid, uid, score: Math.min(10, Math.max(1, Math.round(level + 0.4 + jitter(2.4)))), at: fs.serverTimestamp() }]); });
    }
    for (let i = 0; i < docs.length; i += 400) {
      const b = fs.writeBatch(db);
      docs.slice(i, i + 400).forEach(([ref, data]) => b.set(ref, data));
      await b.commit();
    }
    draftDirty = false;
    setupStatus = `✓ Test data loaded: ${ps.length} singers (${TEST_OPENED} scored), ${TEST_FANS} fans, ${sponsors.length} sponsors, ${thanks.length} special thanks`;
  } catch (err) {
    setupStatus = err.code === 'permission-denied'
      ? "Couldn't load test data: publish the latest misc/firestore.rules in the Firebase console first."
      : `Couldn't load test data: ${err.code || err.message}`;
  }
  renderSetup();
}
async function restoreSetup() {
  const b = secret?.setupBackup;
  if (!b || !confirm(`Put your own setup back (${(b.performers || []).length} singers, ${(b.judges || []).length} judges, ${(b.sponsors || []).length} sponsors, ${(b.thanks || []).length} special thanks)? This deletes the test data: every vote, judge score and check-in.`)) return;
  setupStatus = 'Restoring…'; renderSetup();
  try {
    await wipe(['voiceVotes', 'voiceJudgeScores', 'voiceAudience']);
    await clearStage();
    const js = b.judges || [];
    await fs.setDoc(fs.doc(db, 'voice', 'config'), { performers: b.performers || [], judges: js, judgeEmails: js.map((j) => j.email), audienceWeight: b.audienceWeight ?? 1, testData: false,
      sponsors: b.sponsors || [], thanks: b.thanks || [] }, { merge: true });
    // The test singers' sign-ups and the test pictures go too
    await Promise.all(TEST_SINGERS.flatMap((_, i) => [fs.doc(db, 'voiceSingerAccess', testSingerEmail(i)), fs.doc(db, 'voiceSingers', `t${String(i + 1).padStart(2, '0')}`)])
      .map((ref) => fs.deleteDoc(ref).catch(() => {})));
    await Promise.all([...TEST_SPONSORS.map(([id]) => `sp-${id}`), ...TEST_THANKS.flatMap(([id]) => [`th-${id}`, `th-${id}-logo`])]
      .map((id) => fs.deleteDoc(fs.doc(db, 'voicePhotos', id)).catch(() => {})));
    await fs.updateDoc(fs.doc(db, 'voice', 'secret'), { setupBackup: fs.deleteField() });
    draftDirty = false;
    setupStatus = '✓ Your setup is back';
  } catch (err) { setupStatus = `Couldn't restore: ${err.code || err.message}`; }
  renderSetup();
}

// Host tabs: the open tab is remembered, so a reload comes back to it
const HOST_TABS = ['live', 'results', 'audience', 'singers', 'judges', 'audio', 'setup'];
function showTab(name) {
  tab = HOST_TABS.includes(name) ? name : 'live';
  localStorage.setItem('voice-host-tab', tab);
  for (const x of $('host').querySelectorAll('.tabs button[data-tab]')) {
    const on = x.dataset.tab === tab;
    x.classList.toggle('on', on);
    x.setAttribute('aria-selected', String(on));
  }
  for (const t of HOST_TABS) $(`tab-${t}`).hidden = t !== tab;
}
showTab(localStorage.getItem('voice-host-tab'));
$('host').querySelector('.tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  showTab(b.dataset.tab);
  render();
});

function renderHost() {
  $('singCount').textContent = performers().length || '';
  const unseen = notes.filter((n) => n.from === 'singer' && !n.seen).length;
  $('changeCount').textContent = unseen ? `🔔 ${unseen}` : ''; // saved singers and judges, like the audience count
  $('judgeCount').textContent = judges().length || '';
  renderLive();
  renderResults();
  renderAudience();
  renderAudio();
  // Don't rebuild the setup form while someone is typing in it (a focused button, like a photo's ✕, doesn't count)
  const a = document.activeElement;
  if (!dragRow && !(inSetup(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName))) renderSetup();
}

// ---------------------------------------------------------------- audio balance (host)
function audioClips() {
  const out = [{ key: 'intermission', src: INTERMISSION_SRC, name: 'Intermission sound', group: 'Sounds' }];
  for (const j of judgeList()) { const c = photo(`${j.id}-walkon`); if (c) out.push({ key: `walkon:${j.id}`, src: c, name: j.name, group: 'Judges\' walk-on clips' }); }
  for (const p of performers()) {
    const d = singerDetails[p.id];
    if (d && /^https?:\/\//i.test(d.trackLink || '')) out.push({ key: `track:${p.id}`, src: d.trackLink, name: p.name, sub: d.trackName || '', group: 'Singers\' backing tracks', track: true });
  }
  return out;
}
const previewPlayer = new Audio();
let previewKey = '';
function renderAudio() {
  const el = $('tab-audio');
  if (!el || (el.contains(document.activeElement) && document.activeElement.type === 'range')) return; // don't redraw under a moving slider
  const clips = audioClips();
  for (const c of clips) if (!c.track) measureSrc(c.src).then((v) => { if (v !== undefined && el._lv?.[c.src] !== v) { (el._lv ||= {})[c.src] = v; scheduleRender(); } });
  const groups = [...new Set(clips.map((c) => c.group))];
  const lvText = (c) => {
    const db = clipLevel(c.key, c.src);
    if (db == null) return c.track ? '<span class="muted">Not measured</span> <button class="btn sm ghost" data-measure="' + esc(c.key) + '">Measure</button>' : `<span class="muted">${levels.has(c.src) && levels.get(c.src) === undefined ? 'Measuring…' : 'Not measured'}</span>`;
    const g = levelGain(db);
    return `<span class="muted">Level ${db.toFixed(1)} dB · ${g < 0.999 ? `turned down ${(-20 * Math.log10(g)).toFixed(1)} dB` : 'already at the common level'}</span>`;
  };
  setHtml(el, `<article class="card">
    <h3>Audio balance</h3>
    <p class="hint">Everything the big screen plays is measured and loud clips are turned down so they all sound about the same.
      Fine-tune any of them with its slider (100% = the balanced level). Changes apply on the big screen straight away. ▶ plays it here so you can compare.</p>
    ${groups.map((g) => `<h4 class="aud-group">${esc(g)}</h4><ul class="aud-list">${clips.filter((c) => c.group === g).map((c) => `<li>
      <div class="aud-name"><b>${esc(c.name)}</b>${c.sub ? ` <span class="muted small">${esc(c.sub)}</span>` : ''}<div class="small">${lvText(c)}</div></div>
      <button class="btn sm" data-preview="${esc(c.key)}" aria-label="Play ${esc(c.name)} here">${previewKey === c.key && !previewPlayer.paused ? '⏸' : '▶'}</button>
      <input type="range" min="0" max="100" step="1" value="${Math.round(manualVol(c.key) * 100)}" data-vol="${esc(c.key)}" aria-label="${esc(c.name)} volume">
      <output class="aud-pct">${Math.round(manualVol(c.key) * 100)}%</output></li>`).join('')}</ul>`).join('')}
    ${clips.some((c) => c.track) ? '' : '<p class="muted small">Singers\' backing tracks show up here once they upload one on their sign-up form.</p>'}
  </article>`);
}
$('tab-audio').addEventListener('input', (e) => {
  const r = e.target.closest('input[data-vol]');
  if (!r) return;
  r.nextElementSibling.textContent = `${r.value}%`;
  if (previewKey === r.dataset.vol) { const c = audioClips().find((x) => x.key === previewKey); if (c) previewPlayer.volume = levelGain(clipLevel(c.key, c.src)) * (r.value / 100); }
});
$('tab-audio').addEventListener('change', (e) => {
  const r = e.target.closest('input[data-vol]');
  if (!r) return;
  fs.setDoc(fs.doc(db, 'voice', 'config'), { audioVolumes: { [r.dataset.vol]: Number(r.value) / 100 } }, { merge: true }).catch(fail("Couldn't save the volume"));
  r.blur();
});
$('tab-audio').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const c = audioClips().find((x) => x.key === (b.dataset.preview || b.dataset.measure));
  if (!c) return;
  if (b.dataset.preview) {
    if (previewKey === c.key && !previewPlayer.paused) previewPlayer.pause();
    else { previewKey = c.key; previewPlayer.src = c.src; previewPlayer.volume = volumeFor(c.key, c.src); previewPlayer.currentTime = 0; previewPlayer.play().catch(() => {}); }
    $('tab-audio')._html = null; renderAudio();
  } else if (b.dataset.measure) {
    b.disabled = true; b.textContent = 'Measuring…';
    levels.delete(c.src);
    const v = await measureSrc(c.src);
    if (v == null) { notice("Couldn't measure that track here (the file server doesn't allow it). Set its volume by ear with the slider.", 'err'); b.disabled = false; b.textContent = 'Measure'; return; }
    await fs.setDoc(fs.doc(db, 'voiceSingers', c.key.slice(6)), { trackDb: String(v) }, { merge: true }).catch(fail("Couldn't save the level"));
  }
});
previewPlayer.addEventListener('ended', () => { $('tab-audio')._html = null; renderAudio(); });

// ---------------------------------------------------------------- judges
// Scores are picked on a sideways wheel (swipe or scroll it, like the iPhone time picker turned on its side),
// or typed into the box next to it.
const SCORES = Array.from({ length: 21 }, (_, i) => i / 2); // 0, 0.5, … 10
const ITEM_W = 56; // px, keep in step with .pick in voice.css
const saveTimers = {};
const dirtyScores = new Set();
const judgeName = () => judges().find((j) => j.email === judgeEmail())?.name || user?.displayName || '';

function renderJudge() {
  const me = judges().find((j) => j.email === judgeEmail());
  setHtml($('judgeHello'), `${me ? avatar(judgeId(me), me.name, 'md') : ''}<span>${esc(`Hello ${judgeName()}`.trim())}</span>`);
  const opened = performers().filter((p) => (live.opened || []).includes(p.id));
  // Newest first, with whoever's on stage at the top
  const order = [...opened].reverse().sort((a, b) => (b.id === live.current) - (a.id === live.current));
  const upcoming = performers().length - opened.length;
  const locked = !!config.judgingLocked;
  const sig = JSON.stringify([order.map((p) => [p.id, p.name, p.song, photo(p.id).length]), live.current, locked]);
  const list = $('judgeList');
  if (list._sig !== sig) {
    list._sig = sig;
    list.innerHTML = `${locked ? '<p class="notice">The host has locked scoring. Your scores are final.</p>' : ''}
      ${order.length ? '' : `<article class="card center"><h3>${showMs() && !showStarted() ? waitingHeadline(false) : 'Nobody has performed yet.'}</h3>${showMs() && !showStarted() ? `<p class="show-when">📅 ${esc(showWhenText())}</p>` : ''}<p class="muted">Each singer appears here as they take the stage.</p></article>`}
      ${order.map((p) => `<article class="card jcard${p.id === live.current ? ' live' : ''}${locked ? ' locked' : ''}" data-pid="${p.id}">
        <div class="jhead">${avatar(p.id, p.name, 'md')}<div class="jname"><h3>${esc(p.name)}</h3>${songLine(p) ? `<p class="muted">${songLine(p)}</p>` : ''}</div>
          ${p.id === live.current ? '<span class="phase phase-performing">On stage</span>' : ''}</div>
        <div class="picker-row">
          <div class="picker-wrap">
            <div class="picker" tabindex="${locked ? -1 : 0}" role="slider" aria-valuemin="0" aria-valuemax="10" aria-label="Score for ${esc(p.name)}">
              ${SCORES.map((v) => `<button type="button" class="pick" data-v="${v}" tabindex="-1">${fmtScore(v)}</button>`).join('')}
            </div>
          </div>
          <input class="jscore-input" type="number" min="0" max="10" step="0.5" inputmode="decimal" placeholder="–"
            aria-label="Type a score for ${esc(p.name)}"${locked ? ' disabled' : ''}>
        </div>
        <textarea maxlength="500" rows="2" placeholder="Private notes (optional)"${locked ? ' disabled' : ''}></textarea>
        <span class="save-status" role="status"></span>
      </article>`).join('')}
      ${upcoming ? `<p class="hint center-text">${upcoming} more singer${upcoming === 1 ? '' : 's'} to come.</p>` : ''}`;
    for (const card of list.querySelectorAll('.jcard')) setupPicker(card);
  }
  // Fill in saved values, except in cards with an unsaved edit
  for (const card of list.querySelectorAll('.jcard')) {
    const pid = card.dataset.pid;
    if (dirtyScores.has(pid)) continue;
    const s = judgeScores()[pid];
    showScore(card, s ? s.score : null, false);
    const ta = card.querySelector('textarea');
    if (document.activeElement !== ta) ta.value = s?.note || '';
  }
}

// Put the wheel and the box on a score (null = not scored yet: wheel rests on 5, dimmed).
function showScore(card, score, smooth) {
  card._score = score;
  card.classList.toggle('unscored', score == null);
  const input = card.querySelector('.jscore-input');
  if (document.activeElement !== input) input.value = score == null ? '' : String(score);
  const picker = card.querySelector('.picker');
  picker.setAttribute('aria-valuenow', score ?? '');
  picker.setAttribute('aria-valuetext', score == null ? 'Not scored' : `${fmtScore(score)} out of 10`);
  const left = SCORES.indexOf(score ?? 5) * ITEM_W;
  if (Math.abs(picker.scrollLeft - left) > 1) {
    card._settingWheel = true; // scrolling we did ourselves, not the judge
    picker.scrollTo({ left, behavior: smooth ? 'smooth' : 'instant' });
  }
  paintWheel(picker);
}

// Numbers fade and shrink away from the middle, like a picker wheel.
function paintWheel(picker) {
  const mid = picker.scrollLeft / ITEM_W;
  picker.querySelectorAll('.pick').forEach((el, i) => {
    const d = Math.min(Math.abs(i - mid), 4);
    el.style.opacity = String(1 - d * 0.22);
    el.style.transform = `scale(${1.25 - d * 0.12})`;
    el.classList.toggle('mid', d < 0.5);
  });
}

function setupPicker(card) {
  const picker = card.querySelector('.picker');
  let settle = 0, frame = 0;
  const userMoving = () => { card._settingWheel = false; dirtyScores.add(card.dataset.pid); };
  for (const ev of ['pointerdown', 'touchstart', 'wheel']) picker.addEventListener(ev, userMoving, { passive: true });
  picker.addEventListener('scroll', () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => paintWheel(picker));
    clearTimeout(settle);
    // Once it stops moving (momentum included), the number in the middle is the score
    settle = setTimeout(() => {
      if (card._settingWheel) { card._settingWheel = false; return; }
      const v = SCORES[Math.max(0, Math.min(SCORES.length - 1, Math.round(picker.scrollLeft / ITEM_W)))];
      if (v !== card._score || card.classList.contains('unscored')) queueScore(card, v);
      else dirtyScores.delete(card.dataset.pid);
    }, 140);
  }, { passive: true });
}

function queueScore(card, score) {
  const pid = card.dataset.pid;
  if (card.classList.contains('locked')) return;
  dirtyScores.add(pid);
  if (score !== undefined) showScore(card, score, true);
  if (card._score == null) { // a note before any score: wait for the score
    card.querySelector('.save-status').textContent = 'Pick a score to save your note.';
    dirtyScores.delete(pid);
    return;
  }
  if (viewRole()) { // host preview: keep it on this screen only
    previewScores[pid] = { pid, score: card._score, note: card.querySelector('textarea').value.slice(0, 500) };
    card.querySelector('.save-status').textContent = 'Preview: not saved';
    dirtyScores.delete(pid);
    return;
  }
  card.querySelector('.save-status').textContent = 'Saving…';
  clearTimeout(saveTimers[pid]);
  saveTimers[pid] = setTimeout(async () => {
    const note = card.querySelector('textarea').value.slice(0, 500);
    const value = card._score;
    try {
      await fs.setDoc(fs.doc(db, 'voiceJudgeScores', `${pid}_${user.uid}`),
        { pid, uid: user.uid, email: myEmail(), score: value, note, at: fs.serverTimestamp() });
      card.querySelector('.save-status').textContent = '✓ Saved';
    } catch (err) {
      card.querySelector('.save-status').textContent = `Not saved: ${err.code === 'permission-denied' ? 'scoring is locked or you are not a judge' : err.code || err.message}`;
    }
    dirtyScores.delete(pid);
  }, 500);
}

// Typed scores: 0 to 10, rounded to the nearest half
function typedScore(input) {
  const n = parseFloat(String(input.value).replace(',', '.'));
  return Number.isFinite(n) ? Math.min(10, Math.max(0, Math.round(n * 2) / 2)) : null;
}
$('judgeList').addEventListener('input', (e) => {
  const card = e.target.closest('.jcard');
  if (!card) return;
  if (e.target.tagName === 'TEXTAREA') queueScore(card);
  else if (e.target.matches('.jscore-input')) {
    const v = typedScore(e.target);
    if (v != null) queueScore(card, v);
  }
});
$('judgeList').addEventListener('change', (e) => {
  if (!e.target.matches('.jscore-input')) return;
  const card = e.target.closest('.jcard');
  const v = typedScore(e.target);
  e.target.value = v == null ? (card._score ?? '') : String(v); // tidy what's in the box
});
$('judgeList').addEventListener('keydown', (e) => {
  const card = e.target.closest('.jcard');
  if (!card) return;
  if (e.target.matches('.jscore-input') && e.key === 'Enter') e.target.blur();
  if (!e.target.matches('.picker')) return;
  const step = { ArrowRight: 0.5, ArrowUp: 0.5, ArrowLeft: -0.5, ArrowDown: -0.5 }[e.key];
  if (step == null && e.key !== 'Home' && e.key !== 'End') return;
  e.preventDefault();
  const cur = card._score ?? 5;
  const v = e.key === 'Home' ? 0 : e.key === 'End' ? 10 : card._score == null ? 5 : Math.min(10, Math.max(0, cur + step));
  queueScore(card, v);
});
$('judgeList').addEventListener('click', (e) => {
  const b = e.target.closest('.pick');
  if (b) queueScore(b.closest('.jcard'), Number(b.dataset.v));
});

// ---------------------------------------------------------------- audience
let pendingVote = null; // optimistic score while saving
function renderAudienceStage() {
  const cur = perfById(live.current);
  const phase = cur ? live.phase : 'preshow';
  const mine = cur ? (pendingVote?.pid === cur.id ? pendingVote.score : votesMine()[cur.id]) : null;
  let html;
  const upNext = nextPerformer();
  if (inFinale()) {
    html = `<p class="eyebrow">Results 🏆</p>
      <h2>Eyes on the big screen!</h2>
      <p class="muted">The results are being revealed up front. Thanks for voting!</p>`;
  } else if (onBreak()) {
    html = `<p class="eyebrow">Intermission ☕</p>
      <h2>Intermission time</h2>
      <p class="muted">We'll resume the show <b data-resume>${resumeText()}</b>. Keep this page open.</p>
      ${upNext ? `<p class="up-next">Up next: ${avatar(upNext.id, upNext.name, 'sm')} <b>${esc(upNext.name)}</b></p>` : ''}`;
  } else if (!cur && myPid()) {
    const me = perfById(myPid());
    html = `${avatar(me.id, me.name, 'lg')}<p class="eyebrow">You're singing ${esc(showDayWord())}${me.first ? `, ${esc(me.first)}` : ''} 🎤</p>
      <h2>${waitingHeadline(Object.keys(votesMine()).length)}</h2>
      ${showMs() && !showStarted() ? `<p class="show-when">📅 ${esc(showWhenText())}</p>` : ''}
      <p class="muted">You're number <b>${perfNumber(me.id)}</b> of ${performers().length} in the running order. Keep this page open: you can vote on every other singer as soon as their song ends.</p>`;
  } else if (cur && cur.id === myPid()) {
    html = `${avatar(cur.id, cur.name, 'xl')}<p class="eyebrow">${phase === 'performing' ? "You're on!" : phase === 'voting' ? 'Voting is open for you' : 'Voting closed'}</p>
      <h2 class="stage-name">${esc(cur.name)}</h2>
      ${songLine(cur) ? `<p class="now-song">${songLine(cur)}</p>` : ''}
      <p class="muted">${phase === 'performing' ? 'Break a leg! 🎤' : phase === 'voting' ? "You can't vote on your own song. The audience and judges are scoring you now." : 'Nice job! Your scores are revealed at the end of the show.'}</p>`;
  } else if (!cur) {
    html = `<p class="eyebrow">You're checked in${myJoin?.name ? `, ${esc(myJoin.name.split(' ')[0])}` : ''} 🎤</p>
      <h2>${waitingHeadline(Object.keys(votesMine()).length)}</h2>
      ${showMs() && !showStarted() ? `<p class="show-when">📅 ${esc(showWhenText())}</p>` : ''}
      <p class="muted">Keep this page open. Voting shows up here as soon as each song ends.</p>`;
  } else if (phase === 'performing') {
    html = `${avatar(cur.id, cur.name, 'xl')}<p class="eyebrow">Now performing</p><h2 class="stage-name">${esc(cur.name)}</h2>
      ${songLine(cur) ? `<p class="now-song">${songLine(cur)}</p>` : ''}
      ${cur.hometown ? `<p class="hometown">📍 ${esc(placeWithFlag(cur))}</p>` : ''}
      <p class="muted">Enjoy the song! Voting opens when it ends.</p>`;
  } else if (phase === 'voting') {
    const timeUp = secondsLeft() === 0;
    html = `${avatar(cur.id, cur.name, 'lg')}<p class="eyebrow">Vote now${live.endsAt ? ` · <span data-countdown></span>` : ''}</p>
      <h2 class="stage-name">${esc(cur.name)}</h2>
      ${songLine(cur) ? `<p class="now-song">${songLine(cur)}</p>` : ''}
      ${cur.hometown ? `<p class="hometown">📍 ${esc(placeWithFlag(cur))}</p>` : ''}
      <div class="vote-grid" role="group" aria-label="Your score from 1 to 10">
        ${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => `<button class="vote${mine === n ? ' on' : ''}" data-vote="${n}"${timeUp ? ' disabled' : ''}>${n}</button>`).join('')}
      </div>
      <p class="muted vote-msg">${mine ? `You gave <b>${mine}</b>. Tap another number to change it until voting closes.` : 'Tap a number. 10 is amazing.'}</p>`;
  } else {
    html = `${avatar(cur.id, cur.name, 'lg')}<p class="eyebrow">Voting closed</p><h2 class="stage-name">${esc(cur.name)}</h2>
      <p class="muted">${mine ? `You gave <b>${mine}</b>. Thanks for voting!` : "You didn't vote for this one."}</p>`;
  }
  setScene($('stage'), html, `${inFinale() ? 'finale' : onBreak() ? 'break' : cur?.id || 'pre'}|${phase}`, tick);

}

$('stage').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-vote]');
  if (!b || !live.current || live.current === myPid()) return;
  const score = Number(b.dataset.vote);
  const pid = live.current;
  if (viewRole()) { previewVotes[pid] = score; return renderAudienceStage(); } // host preview: nothing saved
  pendingVote = { pid, score };
  renderAudienceStage();
  try {
    await fs.setDoc(fs.doc(db, 'voiceVotes', `${pid}_${user.uid}`), { pid, uid: user.uid, score, at: fs.serverTimestamp() });
    myVotes[pid] = score;
    notice('');
  } catch (err) {
    notice(err.code === 'permission-denied' ? "That vote didn't count: voting for this singer has closed." : `Your vote didn't go through: ${esc(err.code || err.message)}. Try again.`, 'err');
  }
  if (pendingVote?.pid === pid && pendingVote.score === score) pendingVote = null;
  renderAudienceStage();
});

$('joinForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('joinName').value.trim().replace(/\s+/g, ' ').slice(0, 40);
  const code = $('joinCode').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!name || !code) return;
  $('joinBtn').disabled = true;
  try {
    await fs.setDoc(fs.doc(db, 'voiceAudience', user.uid), { name, email: myEmail(), code, joinedAt: fs.serverTimestamp() });
    localStorage.setItem('voice-name', name);
    notice('');
    history.replaceState(null, '', location.pathname);
  } catch (err) {
    notice(err.code === 'permission-denied'
      ? (config.joinOpen ? "That code didn't work. The code changes every minute, so enter the one on the big screen right now. If it keeps happening, find the host." : 'Check-in is closed right now.')
      : `Couldn't check in: ${esc(err.code || err.message)}`, 'err');
  }
  $('joinBtn').disabled = false;
});


// ---------------------------------------------------------------- singers: sign-up form (first sign-in) + host's view
const DEFAULT_SINGER_INFO = `Fill out this form if you are competing in **THE VOICE UBCO**!
Note that this survey is **not anonymous** (obviously) and if this survey is **not filled out before March 27th, 2027 at 11:59PM PDT, you will be disqualified** from the competition!

This survey will take approximately **5-10 minutes** to fill out (or quicker, if you read fast!)

## ‼️‼️ Competition Information (Please read!)

Here's all the info you will need as a competitor for THE VOICE UBCO: 🎤

**Event Timing:** ⏱️
- **Thursday, April 1st, 2027**
- **6:30PM** doors open, **7:00PM** showtime
- Singing will run until **10:45**, we reveal winners and wrap up by **11:00**

**Disclaimers:** 🚨
- You **must be a current UBCO student**, registered in UBC's **2026/27 Winter Session** (September 2026 to April 2027). You cannot enter this competition otherwise.
- You can enter as a **duo**, however, you must decide on **one person, and one person only** to be your "**team captain**". Only one person on the team needs to pay for entry (which, if you're seeing this, you've already done), and **only the team captain will be eligible to win the prize**. Your partner will have to **fill this out individually**, and they will have to register for the **free audience ticket on Rubric**. Please share this survey with them if they don't have it already.
- In the event where we decide we are missing important information from you, we will email you and request this info. If we do **not receive a response within 24 hours** of sending our message, or before the event starts (whichever comes first), **you will be disqualified** from the competition.

**How the competition works:** ❓
- This is a good-old-fashioned singing competition! We will introduce you, you'll sing your song, and our judges will give your performance a score (which **won't be revealed until the end**), and the **top 3 singers** with the highest total will win one of our prizes!
- **The audience votes too.** After each song, everyone checked in at the show rates it from **1 to 10** on their phone. The audience's **average score counts toward your total**, alongside the judges'.
- **You can vote too!** Sign in on this page at the show and you can vote on **every other singer**, just **not on your own song**.
- Before the event starts, we will be providing you an **event order**, letting you know approximately when you perform.
- We can play any song, and we will also have a monitor that can show the **lyrics** of your song!

**Our judges:** ⭐️
- **TBA**

**Competition rules:** 📖
- You **cannot choose a song that is hateful or controversial** in any way. Swears are fine. If your song chosen will not work for the event, we will let you know beforehand.
- Your song can be played using **KaraFun**, and we can show the lyrics for your song on our on-stage monitor, or you can provide us with an **audio file** if you would like to use that instead.
- Your song **can not be more than 4 minutes long**. We are doing this for time's sake! If you want to sing a song that is over this limit, you can try and find or make a shortened version for it!
- If you are **not present for the end of our event**, you will be **ineligible to receive a prize**.
- **Any form of misconduct will immediately disqualify you** from the competition. Examples include: hateful speech, not following instructions of event coordinators, etc.
- If this survey is **not filled out by March 27th, 2027 at 11:59PM PDT**, you will be **disqualified** from the competition and refunded. Please try and complete this survey **ASAP**, so that we can send out our event order as soon as possible.`;
// The text saved before 10 Dec counts as "not changed" (it was the old default), so it picks up this new one
const singerInfoText = () => (config.singerInfo == null || isOldDefault(config.singerInfo) ? DEFAULT_SINGER_INFO : config.singerInfo);

// On My details (form already sent): drop the "fill this out" intro and the first heading, keep the info and rules
function rulesOnly(text) {
  const m = String(text || '').match(/^##\s.*$/m);
  return m ? text.slice(m.index + m[0].length) : text;
}

// The info text: blank lines split paragraphs, "## " headings, "- " bullets, **bold**, and [judges]
function infoHtml(text) {
  const inline = (t) => esc(t).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/__(.+?)__/g, '<u>$1</u>');
  const judgeLines = judgeList().map((j) => `- **${j.name}**${j.title ? `: ${j.title}` : ''}`);
  const lines = String(text || '').split('\n').flatMap((l) => (l.trim() === '[judges]' ? (judgeLines.length ? judgeLines : ['- To be announced']) : [l]));
  let out = '', list = false, para = [];
  const flush = () => { if (para.length) out += `<p>${para.map(inline).join('<br>')}</p>`; para = []; if (list) { out += '</ul>'; list = false; } };
  for (const l of lines) {
    if (!l.trim()) { flush(); continue; }
    if (/^##\s/.test(l)) { flush(); out += `<h3>${inline(l.replace(/^##\s+/, ''))}</h3>`; continue; }
    if (/^-\s/.test(l)) { if (para.length) { out += `<p>${para.map(inline).join('<br>')}</p>`; para = []; } if (!list) { out += '<ul>'; list = true; } out += `<li>${inline(l.replace(/^-\s+/, ''))}</li>`; continue; }
    if (list) { out += '</ul>'; list = false; }
    para.push(l);
  }
  flush();
  return out;
}

const SQ = {
  groupSize: ['1 Person (solo)', '2 People (duo)'],
  pronouns: ['He/Him', 'She/Her', 'They/Them'],
  captain: ["Yes, I'm the team captain who paid for the ticket", 'No'],
  karafun: ['Yes, I would like to play the KaraFun version.', 'No, I will provide an audio file for my backing track below.'],
  key: ['0 (Original Key)', '+1', '+2', '+3', '+4', '+5', '+6', '-1', '-2', '-3', '-4', '-5', '-6'],
  timing: ['Near the beginning of the event', 'In the middle of the event', 'Near the end of the event', "I don't care"],
};
const SFIELDS = ['email', 'groupSize', 'first', 'last', 'pronouns', 'hometown', 'flag', 'studentNumber', 'captain', 'captainName', 'karafun', 'song', 'artist',
  'kfFound', 'key', 'tempo', 'trackLink', 'trackName', 'about', 'timing', 'instagram', 'consentShare', 'consentRules'];
// Labels for the host's view, in form order
const SLABELS = { email: 'Email', groupSize: 'How many people are singing?', first: 'First name', last: 'Last name', pronouns: 'Pronouns', hometown: 'Where are you from?',
  flag: 'Flag', studentNumber: 'UBC student number', captain: 'Team captain?', captainName: 'Their team captain', song: 'Song', artist: 'Original artist',
  karafun: 'KaraFun?', kfFound: 'Song found on KaraFun', key: 'Key', tempo: 'Tempo change', trackLink: 'Backing track', trackName: 'Backing track file', about: 'About them', timing: 'When they want to perform', instagram: 'Instagram',
  consentShare: 'OK to share their info', consentRules: 'Read and agreed to the rules' };

const formKey = () => `voice-signup-${myPid()}`;
function radios(name, opts, val, other) {
  const isOther = other && val && !opts.includes(val);
  return `<div class="opts">${opts.map((o) => `<label class="opt"><input type="radio" name="${name}" value="${esc(o)}"${val === o ? ' checked' : ''}> <span>${esc(o)}</span></label>`).join('')}
    ${other ? `<label class="opt opt-other"><input type="radio" name="${name}" value="__other"${isOther ? ' checked' : ''}> <span>Other:</span> <input name="${name}Other" value="${isOther ? esc(val) : ''}" maxlength="60" aria-label="Other"></label>` : ''}</div>`;
}
const sq = (id, label, inner, { req = false, hint = '' } = {}) => `<div class="q" data-q="${id}"><p class="q-label">${label}${req ? ' <span class="req" aria-label="required">*</span>' : ''}</p>${hint ? `<p class="hint">${hint}</p>` : ''}${inner}</div>`;

// The two agreements: once a singer has agreed and saved, it's locked (withdrawing means they can't compete)
const AGREED_NOTE = "You've agreed, so this can't be undone here. If you no longer agree, contact the hosts: you won't be able to compete.";
const agreeBox = (name, label, on, locked) => locked
  ? `<label class="opt agreed-lock"><input type="checkbox" name="${name}" checked disabled> <span>${label}</span></label><p class="hint locked-note">🔒 ${AGREED_NOTE}</p>`
  : `<label class="opt"><input type="checkbox" name="${name}"${on ? ' checked' : ''}> <span>${label}</span></label>`;
const previewing = () => isOwner() && formPreview;

// ---- Changes to a singer's details: notices, emails, syncing with the lineup, and the hosts' lock date
const SYNC_FIELDS = ['first', 'last', 'song', 'artist', 'hometown']; // the singer's answers that also show in the Performers list
const fieldLabel = (k) => ({ first: 'First name', last: 'Last name', photos: 'Photos', trackLink: 'Backing track' })[k] || SLABELS[k] || k;
const listLabels = (fields) => [...new Set(fields.map(fieldLabel))].join(', ');
const whenText = (ms) => new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const noteMs = (n) => n.at?.toMillis?.() ?? Date.now();
// The date after which singers can't change their details (set by a host on the Performers tab)
const lockAt = () => config.singerLockAt?.toMillis?.() ?? null;
const singerLocked = () => lockAt() != null && Date.now() >= lockAt();
function addNote(pid, from, fields) {
  if (!fields.length) return Promise.resolve();
  return fs.addDoc(fs.collection(db, 'voiceNotes'), { pid, from, fields: [...new Set(fields)].slice(0, 40), at: fs.serverTimestamp(), seen: false }).catch(() => {});
}
// A singer changed their own details after signing up: tell the hosts (on the page) and Brady (by email)
function singerChanged(fields) {
  if (!myDetails || !fields.length || previewing()) return;
  addNote(myPid(), 'singer', fields);
  emailOwner(`${myDetails.first || ''} ${myDetails.last || ''}`.trim() || 'A singer', fields);
}
// Email the singer that a host changed their details. Off until the mail worker is deployed (misc/voice-mailer): then put its address here.
const MAILER_URL = 'https://voice-mailer.study-plan-notifier.workers.dev';
async function emailSinger(pid, fields) {
  if (!MAILER_URL || params.has('emulator') || !user) return;
  try {
    await fetch(MAILER_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await user.getIdToken()}` }, body: JSON.stringify({ pid, fields }) });
  } catch { /* the notice on the page still tells them */ }
}
// Email Brady when a singer changes their details. Web3Forms only sends to him (same key as the Family Feud survey).
const NOTIFY_KEY = 'ea8cdc97-08e4-4901-82ea-15febb297aac';
function emailOwner(name, fields) {
  if (params.has('emulator')) return;
  fetch('https://api.web3forms.com/submit', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ access_key: NOTIFY_KEY, subject: `The Voice: ${name} changed their details`, from_name: 'The Voice UBCO',
      message: `${name} changed: ${listLabels(fields)}.\n\nSee the Performers tab: ${location.origin}${location.pathname}` }),
  }).catch(() => {});
}
// Host: whenever a singer's name, song, artist or hometown differs from the lineup, the lineup follows their answers
let syncBusy = false;
async function syncLineup() {
  if (!isOwner() || syncBusy || !config.performers) return;
  let changed = false;
  const next = performers().map((p) => {
    const d = singerDetails[p.id];
    if (!d?.submittedAt) return p;
    const [f0, l0] = splitName(p.name);
    const cur = { first: p.first ?? f0, last: p.last ?? l0, song: p.song || '', artist: p.artist || '', hometown: p.hometown || '' };
    const want = {};
    for (const k of SYNC_FIELDS) { const v = String(d[k] ?? '').trim(); if (v && v !== cur[k]) want[k] = v; }
    if (!Object.keys(want).length) return p;
    changed = true;
    const q = { ...p, ...cur, ...want };
    q.name = `${q.first} ${q.last}`.trim();
    return q;
  });
  if (!changed) return;
  syncBusy = true;
  try { await fs.updateDoc(fs.doc(db, 'voice', 'config'), { performers: next }); } catch { /* another host may have done it */ }
  syncBusy = false;
}
// When a singer's answers change, the unsaved Performers list (if any) follows too
function syncDraft(before) {
  let touched = false;
  for (const row of draft?.performers || []) {
    const d = singerDetails[row.id], old = before[row.id];
    if (!d?.submittedAt) continue;
    for (const k of SYNC_FIELDS) {
      const v = String(d[k] ?? '').trim();
      if (v && v !== String(old?.[k] ?? '').trim() && row[k] !== v) { row[k] = v; touched = true; }
    }
  }
  return touched;
}
function renderSingerForm() {
  const pv = previewing();
  const pid = pv ? performers()[0]?.id : myPid(), me = perfById(pid), f = $('sform');
  const acc = pv ? { first: me?.first, last: me?.last } : singerDoc;
  const details = pv ? null : myDetails;
  const locked = !!details && !pv && singerLocked();
  const key = `${pv ? 'preview' : pid}|${editingDetails}|${!!details}|${locked}|${lockAt()}|${[...formHighlight]}`;
  if (f._for === key) return drawMyPhotos(); // keep what they're typing
  f._for = key;
  let saved = {};
  if (!pv) try { saved = JSON.parse(localStorage.getItem(formKey()) || '{}'); } catch { saved = {}; }
  // Pre-filled from what the host entered (they can change it)
  const v = { first: acc?.first || me?.first || splitName(me?.name)[0], last: acc?.last || me?.last || splitName(me?.name)[1], email: pv ? (singerEmailFor(pid) || 'singer@example.com') : myEmail(), ...(details || {}), ...(details ? {} : saved) };
  const text = (name, { max = 80, type = 'text', ph = '' } = {}) => `<input name="${name}" type="${type}" value="${esc(v[name] || '')}" maxlength="${max}" placeholder="${esc(ph)}">`;
  f.innerHTML = `
    ${pv ? `<p class="notice">Preview: this is what a singer sees the first time they sign in, filled in for ${esc(me?.name || 'your first singer')}. Nothing you do here is saved. <button class="btn sm" type="button" id="sCancel">Close preview</button></p>` : ''}
    <header class="sform-head">
      <p class="eyebrow">${details ? 'Your details' : `Welcome${v.first ? `, ${esc(v.first)}` : ''}! 🎤`}</p>
      <h2>THE VOICE UBCO: Competitor Survey</h2>
    </header>
    ${details && !pv ? (locked
      ? `<div class="change-warn locked" role="note">🔒 <b>Changes are closed</b> (since ${esc(whenText(lockAt()))}). If something needs fixing, contact the SUO Karaoke Club.</div>`
      : `<div class="change-warn" role="note">⚠️ <b>WARNING:</b> Any changes to your information must be approved by the SUO Karaoke Club beforehand.${lockAt() ? `<br><span class="small">You can change your details until ${esc(whenText(lockAt()))}.</span>` : ''}</div>`) : ''}
    ${details ? `<details class="sform-info sform-fold"><summary>Information and rules</summary>${infoHtml(rulesOnly(singerInfoText()))}</details>` : `<div class="sform-info">${infoHtml(singerInfoText())}</div>`}
    ${sq('email', 'Email', text('email', { max: 120, type: 'email' }), { req: true, hint: 'Please provide the same email you used to buy your ticket!' })}
    ${sq('groupSize', 'How many people are singing?', radios('groupSize', SQ.groupSize, v.groupSize), { req: true })}
    ${sq('name', 'Your full name', `<div class="two">${text('first', { max: 30, ph: 'First name' })}${text('last', { max: 30, ph: 'Last name' })}</div>`, { req: true })}
    ${sq('pronouns', 'What are your pronouns?', radios('pronouns', SQ.pronouns, v.pronouns, true), { req: true })}
    ${sq('hometown', 'Where are you from?', `<div class="with-flag">${text('hometown', { max: 60, ph: 'e.g. Penticton, BC' })}<input type="hidden" name="flag" value="${esc(v.flag || '')}"><button type="button" class="flag-btn" id="sFlag"></button></div><p class="hint flag-note" id="sFlagNote"></p>`,
      { req: true, hint: 'We will use this when we introduce you to the audience!' })}
    ${sq('studentNumber', 'What is your UBC Student Number?', text('studentNumber', { max: 12 }), { req: true })}
    <div class="group-only">
      ${sq('captain', "If you're in a group, are you the Team Captain?", radios('captain', SQ.captain, v.captain))}
      <div class="captain-no">${sq('captainName', 'If you selected No to the question above, who is your Team Captain?', `<input name="captainName" list="sCaptains" value="${esc(v.captainName || '')}" maxlength="60" placeholder="Start typing their name" autocomplete="off"><datalist id="sCaptains">${performers().filter((x) => x.id !== pid && x.name).map((x) => `<option value="${esc(x.name)}">`).join('')}</datalist>`)}</div>
    </div>
    ${sq('karafun', 'Would you like to play your song through our service, KaraFun?', radios('karafun', SQ.karafun, v.karafun), { req: true })}
    ${sq('song', 'What song will you be singing?', `<div class="two song-pair"><div class="song-box">${text('song', { max: 80, ph: 'Song' })}<ul class="kf-suggest" id="kfSuggest" role="listbox" hidden></ul></div>${text('artist', { max: 60, ph: 'Original artist' })}</div>
      <input type="hidden" name="kfFound" value="${esc(v.kfFound ?? '')}"><div class="kf-status" id="kfStatus" role="status"></div><div class="kf-length" id="kfLength" role="status"></div>`,
      { req: true, hint: 'Reminder: It must not contain hateful language and be <b>less than 4 minutes</b>.' })}
    <div class="kf-yes">
      ${sq('key', 'What would you like the key of your song to be?', slider('key', -6, 6, 1, keyNum(v.key), ['−6', 'Original', '+6']),
        { hint: 'In semitones, or half steps: +1 is 1 semitone higher than the original key. When you shift a song\'s key a lot, it ends up sounding either really high or really low, so keep this in mind.' })}
      ${sq('tempo', 'Would you like to increase or decrease the tempo of the song?', slider('tempo', -50, 50, 5, tempoNum(v.tempo), ['−50%', 'Original', '+50%']),
        { hint: 'Leave it in the middle if you don\'t want to change the tempo.' })}
    </div>
    <div class="kf-no">
      ${sq('trackLink', 'Your backing track', `<div class="track-box"><input type="hidden" name="trackLink" value="${esc(v.trackLink || '')}"><input type="hidden" name="trackDb" value="${esc(v.trackDb ?? '')}"><input type="hidden" name="trackName" value="${esc(v.trackName || '')}">
        <button type="button" class="btn" id="sTrackPick"></button><div id="sTrackStatus" class="track-status" role="status"></div></div>`,
        { req: true, hint: `Upload the audio file of your song, without vocals: an MP3, M4A or WAV, up to ${TRACK_MAX_MB} MB.` })}
    </div>
    ${sq('about', 'Please tell us something (or things) about yourself that we can use to introduce you.', `<textarea name="about" rows="5" maxlength="2000">${esc(v.about || '')}</textarea>`,
      { req: true, hint: 'We may pick only some of your response to use for your introduction. Some ideas: your singing experience, what you\'re studying, a random fun fact, why you want to win. Please also include why you chose your song!' })}
    ${sq('photos', 'Please upload photo(s) of yourself that we can use for your introduction.', '<div id="sPhotos" class="s-photos"></div>',
      { req: true, hint: 'Your face should be in frame, have your body from your head to your chest in frame, and have decent lighting. Please do not crop the image you submit. Also, the higher resolution the image is, the better. If we deem the photo not appropriate, we will email and ask for a different one. Up to 3 photos; they save as soon as you pick them.' })}
    ${sq('timing', "What's your preference on when you perform?", radios('timing', SQ.timing, v.timing, true), { req: true })}
    ${sq('instagram', "What's your Instagram?", `<div class="ig-box"><span class="ig-at">@</span>${text('instagram', { max: 31, ph: 'yourname' })}</div><p class="ig-status" id="igStatus" role="status"></p>`,
      { hint: 'We will use this to <b>tag you in a post with our event order</b> before the event starts. This is not required if you don\'t want to share.' })}
    ${sq('consentShare', 'Sharing your info', agreeBox('consentShare', 'I agree', v.consentShare, details?.consentShare),
      { req: true, hint: 'Your response information will be shared with others through our Social Media and the event itself. By checking this box and submitting this survey, you allow the Karaoke Club to share this information.' })}
    ${sq('consentRules', 'The rules', agreeBox('consentRules', 'I acknowledge and agree', v.consentRules, details?.consentRules),
      { req: true, hint: 'By submitting this form, you acknowledge that you have read the Competitor Information and Rules and agree to follow them. You also acknowledge that if we have further questions for you, you will respond promptly via email.' })}
    <div class="actions">
      <button class="btn primary big-btn" type="submit" id="sSubmit">${details ? 'Save changes' : 'Submit'}</button>
      ${details || pv ? `<button class="btn ghost" type="button" id="sCancel">${pv ? 'Close preview' : 'Discard changes'}</button>` : ''}
    </div>`;
  syncSingerForm();
  drawMyPhotos();
  drawFormFlag();
  drawTrack();
  checkSong();
  checkInstagram();
  for (const sl of f.querySelectorAll('input[type=range]')) paintSlider(sl);
  // What the form showed when it opened, so only what they actually change counts as a change
  f._initial = details && !pv ? readSingerForm() : null;
  // After the lock date their answers are view-only
  if (locked) {
    for (const el of f.querySelectorAll('input, textarea, select, button')) if (el.id !== 'sCancel') el.disabled = true;
    $('sSubmit').hidden = true;
    if ($('sCancel')) $('sCancel').textContent = 'Back';
  }
  // "View details" on a change notice: mark what the hosts changed
  const marked = [...formHighlight].map((k) => f.querySelector(`[data-q="${k === 'first' || k === 'last' ? 'name' : k}"]`)).filter(Boolean);
  for (const q of marked) q.classList.add('changed');
  if (marked.length) setTimeout(() => marked[0].scrollIntoView({ behavior: 'smooth', block: 'center' }), 80);
}

// ---- key and tempo sliders: 0 in the middle, slide left or right
const slider = (name, min, max, step, val, [lo, mid, hi]) => `<div class="slider-row"><output class="slider-val" data-for="${name}"></output>
  <input type="range" name="${name}" min="${min}" max="${max}" step="${step}" value="${val}" aria-label="${name === 'key' ? 'Key change in semitones' : 'Tempo change'}">
  <div class="slider-ticks"><span>${lo}</span><span>${mid}</span><span>${hi}</span></div></div>`;
function paintSlider(sl) {
  const n = Number(sl.value), min = Number(sl.min), max = Number(sl.max);
  const pos = ((n - min) / (max - min)) * 100, zero = ((0 - min) / (max - min)) * 100;
  // Fill from the middle (0) to the thumb
  sl.style.setProperty('--from', `${Math.min(pos, zero)}%`); sl.style.setProperty('--to', `${Math.max(pos, zero)}%`);
  const out = sl.closest('.slider-row').querySelector('.slider-val');
  out.textContent = sl.name === 'key' ? (n === 0 ? 'Original key' : `${n > 0 ? '+' : ''}${n} semitone${Math.abs(n) === 1 ? '' : 's'} ${n > 0 ? 'higher' : 'lower'}`)
    : n === 0 ? 'Original tempo' : `${n > 0 ? '+' : ''}${n}% ${n > 0 ? 'faster' : 'slower'}`;
  out.classList.toggle('changed', n !== 0);
}

// ---- flag next to "Where are you from?": guessed from the hometown, and they can pick another
function drawFormFlag() {
  const f = $('sform'), btn = $('sFlag');
  if (!btn) return;
  const code = f.elements.flag.value, home = f.elements.hometown.value;
  const shown = code === 'none' ? '' : code ? codeToFlag(code) : flagFor(home);
  btn.innerHTML = shown || '<span>Flag</span>';
  btn.classList.toggle('auto', !code);
  btn.title = code === 'none' ? 'No flag' : code ? 'Your pick. Tap to change' : shown ? 'Guessed from where you\'re from. Tap to change' : 'Pick a flag';
  $('sFlagNote').textContent = code === 'none' ? 'No flag will be shown with your name.' : code ? 'This flag shows next to your hometown when you\'re introduced. Tap it to change.'
    : shown ? 'We guessed this flag from your hometown. If it\'s wrong, tap it to pick the right one.' : home.trim() ? "We couldn't guess a flag from that. Tap Flag to pick one." : '';
}

// ---- KaraFun: the song list (karafun-songs.txt, "Title<TAB>Artist" per line) loads the first time it's needed
let kfList = null, kfLoading = null;
function loadKaraFun() {
  kfLoading ||= fetch('karafun-songs.txt').then((res) => (res.ok ? res.text() : Promise.reject(new Error(res.status)))).then((t) => {
    kfList = parseSongList(t);
    checkSong();
  }).catch(() => { kfList = []; checkSong(); });
  return kfLoading;
}
const CUSTOM_KARAOKE_FORM = 'https://docs.google.com/forms/d/e/1FAIpQLSfNx6Iey9J3-B__FzZ6ZHE-TPu_eW8oH0pbSeYwyVjs4jBxHw/viewform';
// ---- song length: the original recording's length from MusicBrainz, a warning when it's over 4 minutes (KaraFun only)
const lengthCache = new Map(); // "song|artist" -> seconds or null
let lengthTimer = 0, lengthLastAt = 0;
function scheduleLength() {
  clearTimeout(lengthTimer);
  const f = $('sform'), out = $('kfLength');
  if (!out || !f.elements.song) return;
  const yes = f.querySelector('input[name="karafun"]:checked')?.value === SQ.karafun[0];
  const song = f.elements.song.value.trim(), artist = f.elements.artist.value.trim(), key = `${song}|${artist}`.toLowerCase();
  if (!yes || !song || !artist) { out.textContent = ''; return; }
  if (lengthCache.has(key)) { out.textContent = lengthWarning(lengthCache.get(key)); return; }
  out.textContent = '';
  lengthTimer = setTimeout(() => lookUpLength(song, artist, key), 900); // wait until they stop typing
}
async function lookUpLength(song, artist, key) {
  let sec = null;
  for (let tries = 0; tries < 3; tries++) {
    const wait = lengthLastAt + 1100 - Date.now(); // MusicBrainz allows about one lookup a second
    if (wait > 0) await new Promise((res) => setTimeout(res, wait));
    lengthLastAt = Date.now();
    try {
      const res = await fetch(musicBrainzUrl(song, artist), { headers: { Accept: 'application/json' } });
      if (res.status === 503) { await new Promise((r2) => setTimeout(r2, 1500)); continue; }
      if (!res.ok) break;
      sec = pickLength((await res.json()).recordings, song, artist);
      lengthCache.set(key, sec);
      break;
    } catch { break; } // offline or blocked: say nothing
  }
  const f = $('sform');
  if (f.elements.song && `${f.elements.song.value.trim()}|${f.elements.artist.value.trim()}`.toLowerCase() === key) $('kfLength').textContent = lengthWarning(sec);
}

function checkSong() {
  scheduleLength();
  const f = $('sform'), box = $('kfStatus');
  if (!box || !f.elements.song) return;
  const yes = f.querySelector('input[name="karafun"]:checked')?.value === SQ.karafun[0];
  const song = f.elements.song.value.trim(), artist = f.elements.artist.value.trim();
  if (!yes || !song) { box.innerHTML = ''; box.className = 'kf-status'; f.elements.kfFound.value = ''; return; }
  if (!kfList) { box.textContent = 'Checking KaraFun…'; box.className = 'kf-status'; loadKaraFun(); return; }
  if (!kfList.length) { // the song list isn't there: let them check by hand
    box.innerHTML = `<a href="https://www.karafun.com/search/?query=${encodeURIComponent(`${song} ${artist}`.trim())}" target="_blank" rel="noopener noreferrer">Check that it's on KaraFun ↗</a>`;
    box.className = 'kf-status'; f.elements.kfFound.value = ''; return;
  }
  const hit = findSong(kfList, song, artist);
  f.elements.kfFound.value = hit && artist ? 'yes' : artist ? 'no' : '';
  if (hit && artist) { box.innerHTML = `✓ <b>${esc(hit.title)}</b> by ${esc(hit.artist)} is on KaraFun.`; box.className = 'kf-status ok'; }
  else if (!artist) { box.textContent = hit ? `KaraFun has “${hit.title}” by ${hit.artist}. Add the artist to check it's the right one.` : 'Add the original artist to check it’s on KaraFun.'; box.className = 'kf-status'; }
  else {
    box.innerHTML = `Your selected song "${esc(song)} - ${esc(artist)}" is not available on KaraFun. Please fill out our <a href="${CUSTOM_KARAOKE_FORM}" target="_blank" rel="noopener noreferrer"><i>custom karaoke request form</i></a> or select "No, I will provide an audio file for my backing track below."`;
    box.className = 'kf-status bad';
  }
}
// Suggestions under the song box while they type (KaraFun only)
function suggestSongs() {
  const f = $('sform'), ul = $('kfSuggest');
  const yes = f.querySelector('input[name="karafun"]:checked')?.value === SQ.karafun[0];
  const list = yes && kfList?.length && document.activeElement === f.elements.song ? suggestFor(kfList, f.elements.song.value) : [];
  if (!list.length) { ul.hidden = true; return; }
  ul.innerHTML = list.map((x, k) => `<li role="option" data-k="${k}"><b>${esc(x.title)}</b> <span>${esc(x.artist)}</span></li>`).join('');
  ul._items = list;
  ul.hidden = !list.length;
}

// ---- Instagram: check the username's shape as they type (Instagram itself can't be asked from here)
function checkInstagram() {
  const f = $('sform'), out = $('igStatus');
  if (!out || !f.elements.instagram) return true;
  const c = igCheck(f.elements.instagram.value);
  out.textContent = c.msg;
  out.className = `ig-status${c.empty ? '' : c.ok ? ' ok' : ' bad'}`;
  return c.ok;
}

// Show the follow-up questions that apply
function syncSingerForm() {
  const f = $('sform');
  if (!f.elements.groupSize) return;
  const val = (n) => f.querySelector(`input[name="${n}"]:checked`)?.value || '';
  f.querySelector('.group-only').hidden = !val('groupSize') || val('groupSize') === SQ.groupSize[0];
  f.querySelector('.captain-no').hidden = val('captain') !== 'No';
  f.querySelector('.kf-yes').hidden = val('karafun') !== SQ.karafun[0];
  f.querySelector('.kf-no').hidden = val('karafun') !== SQ.karafun[1];
}

function readSingerForm() {
  const f = $('sform'), out = {};
  for (const n of SFIELDS) {
    const el = f.elements[n];
    if (!el) continue;
    if (el instanceof RadioNodeList || el.type === 'radio') {
      const picked = f.querySelector(`input[name="${n}"]:checked`)?.value || '';
      out[n] = picked === '__other' ? (f.elements[`${n}Other`]?.value || '').trim() : picked;
    } else if (el.type === 'checkbox') out[n] = el.checked;
    else if (el.type === 'range') out[n] = n === 'key' ? keyText(Number(el.value)) : tempoText(Number(el.value));
    else out[n] = String(el.value || '').trim();
  }
  out.email = out.email.toLowerCase();
  out.instagram = igClean(out.instagram);
  // Only sent when there's a measured track (older database rules refuse fields they don't know)
  const tdb = out.trackLink ? String(f.elements.trackDb?.value || '') : '';
  if (tdb) out.trackDb = tdb;
  // Answers to questions that don't apply are dropped
  if (!out.groupSize || out.groupSize === SQ.groupSize[0]) { out.captain = ''; out.captainName = ''; }
  if (out.captain !== 'No') out.captainName = '';
  if (out.karafun !== SQ.karafun[0]) { out.key = ''; out.tempo = ''; out.kfFound = ''; }
  if (out.karafun !== SQ.karafun[1]) { out.trackLink = ''; out.trackName = ''; }
  return out;
}

function drawMyPhotos() {
  const box = $('sPhotos');
  if (!box) return;
  const have = [1, 2, 3].filter((n) => /^data:image\/(jpeg|png|webp);base64,/i.test(myPhotos[n] || ''));
  const ro = !!myDetails && !previewing() && singerLocked();
  const free = ro ? 0 : [1, 2, 3].find((n) => !myPhotos[n]);
  const html = ro ? have.map((n) => `<span class="s-photo"><img src="${esc(myPhotos[n])}" alt="Photo ${n}"></span>`).join('') : `${have.map((n) => `<span class="s-photo"><img src="${esc(myPhotos[n])}" alt="Photo ${n}"><button type="button" class="photo-del" data-sphoto-del="${n}" title="Remove photo" aria-label="Remove photo ${n}">✕</button></span>`).join('')}
    ${free ? `<button type="button" class="s-photo-add" data-sphoto-add="${free}">${sPhotoBusy ? 'Uploading…' : '+ Add photo'}</button>` : ''}`;
  if (box._html !== html) { box._html = html; box.innerHTML = html; }
}

// Shrink a picked photo (not cropped, as the form asks) to a JPEG small enough for Firestore
async function shrinkPhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = url; });
    for (const [side, q] of [[1600, 0.86], [1400, 0.8], [1200, 0.75], [1000, 0.7], [800, 0.65]]) {
      const k = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      const data = c.toDataURL('image/jpeg', q);
      if (data.length < 950000) return data;
    }
    throw new Error('too big');
  } finally { URL.revokeObjectURL(url); }
}
let sPhotoBusy = false, sPhotoFor = 0;
// ---- backing track: uploaded to Firebase Storage at voiceTracks/{pid}/track as soon as it's picked
let trackBusy = false, trackPct = 0, trackErr = '', trackLocal = null, storageMod = null;
async function storageApi() {
  storageMod ||= await import(`${SDK}/firebase-storage.js`);
  return { st: storageMod, bucket: storageMod.getStorage(fbApp) };
}
function drawTrack() {
  const f = $('sform'), btn = $('sTrackPick'), out = $('sTrackStatus');
  if (!btn) return;
  const link = f.elements.trackLink.value, name = f.elements.trackName.value;
  btn.textContent = trackBusy ? 'Uploading…' : link ? 'Replace the file' : 'Choose an audio file';
  btn.disabled = trackBusy;
  const src = trackLocal || (link && link !== 'preview' ? link : '');
  out.innerHTML = trackBusy ? `<div class="track-bar"><span style="width:${trackPct}%"></span></div><span class="muted small">${esc(name)} · ${trackPct}%</span>`
    : trackErr ? `<span class="bad">${esc(trackErr)}</span>`
    : link ? `<span class="ok">✓ ${esc(name || 'Uploaded')}</span>${src ? `<audio controls preload="none" src="${esc(src)}"></audio>` : ''}` : '';
}
const sTrackInput = Object.assign(document.createElement('input'), { type: 'file', accept: 'audio/*,.mp3,.m4a,.wav,.aac,.ogg,.flac,.aif,.aiff', hidden: true });
document.body.append(sTrackInput);
sTrackInput.addEventListener('change', async () => {
  const file = sTrackInput.files[0], f = $('sform');
  if (!file || !f.elements.trackLink) return;
  const c = checkTrackFile(file);
  trackErr = c.ok ? '' : c.msg;
  if (!c.ok) return drawTrack();
  const label = `${file.name} (${fileSize(file.size)})`;
  if (trackLocal) URL.revokeObjectURL(trackLocal);
  trackLocal = URL.createObjectURL(file);
  if (previewing()) { // the preview never uploads
    f.elements.trackLink.value = 'preview'; f.elements.trackName.value = label; drawTrack(); return;
  }
  trackBusy = true; trackPct = 0; f.elements.trackName.value = label; drawTrack();
  try {
    const { st, bucket } = await storageApi();
    const ref = st.ref(bucket, `voiceTracks/${myPid()}/track`);
    const task = st.uploadBytesResumable(ref, file, { contentType: c.contentType, customMetadata: { name: file.name } });
    task.on('state_changed', (snap) => { trackPct = Math.floor((snap.bytesTransferred / snap.totalBytes) * 100); drawTrack(); });
    await task;
    f.elements.trackLink.value = await st.getDownloadURL(ref);
    // How loud it is, so the big screen can play every singer's track at about the same volume
    try { f.elements.trackDb.value = String(await measureDb(await file.arrayBuffer()) ?? ''); } catch { f.elements.trackDb.value = ''; }
    f.dispatchEvent(new Event('input')); // remembered with the rest of their answers
  } catch (err) {
    f.elements.trackLink.value = ''; f.elements.trackName.value = '';
    trackErr = err.code === 'storage/unauthorized' ? "Couldn't upload: you don't have permission yet. Tell the host (the upload rules may not be published)." : `Couldn't upload: ${err.code || err.message}`;
  }
  trackBusy = false; drawTrack();
});

const sPhotoInput = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*', hidden: true });
document.body.append(sPhotoInput);
sPhotoInput.addEventListener('change', async () => {
  const file = sPhotoInput.files[0];
  if (!file || !sPhotoFor || !(myPid() || previewing())) return;
  sPhotoBusy = true; drawMyPhotos();
  try {
    const data = await shrinkPhoto(file);
    if (previewing()) { myPhotos[sPhotoFor] = data; sPhotoBusy = false; return drawMyPhotos(); }
    await fs.setDoc(fs.doc(db, 'voiceSingerPhotos', `${myPid()}-${sPhotoFor}`), { data, updatedAt: fs.serverTimestamp() });
    singerChanged(['photos']);
    $('sform').querySelector('[data-q="photos"]')?.classList.remove('bad');
  } catch (err) {
    notice(err?.code ? `Couldn't save the photo: ${esc(err.code)}` : "Couldn't read that image. Try a JPG or PNG.", 'err');
  }
  sPhotoBusy = false; drawMyPhotos();
});

$('sform').addEventListener('change', (e) => {
  syncSingerForm();
  if (e.target.name === 'karafun') { if (e.target.value === SQ.karafun[0]) loadKaraFun(); checkSong(); }
});
$('sform').addEventListener('input', (e) => {
  const t = e.target;
  if (t.type === 'range') paintSlider(t);
  if (t.name === 'hometown') drawFormFlag();
  if (t.name === 'song' || t.name === 'artist') { checkSong(); if (t.name === 'song') suggestSongs(); }
  if (t.name === 'instagram') checkInstagram();
});
$('sform').addEventListener('focusout', (e) => { if (e.target.name === 'song') setTimeout(() => { if ($('kfSuggest')) $('kfSuggest').hidden = true; }, 150); });
$('sform').addEventListener('mousedown', (e) => { if (e.target.closest('#kfSuggest')) e.preventDefault(); }); // keep focus in the box
$('sform').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && e.target.name === 'song') $('kfSuggest').hidden = true;
});
$('sform').addEventListener('input', () => {
  if (myDetails || !myPid() || previewing()) return; // the first time through, keep their progress if they leave and come back
  try { localStorage.setItem(formKey(), JSON.stringify(readSingerForm())); } catch { /* full or blocked */ }
});
$('sform').addEventListener('click', (e) => {
  const li = e.target.closest('#kfSuggest li[data-k]');
  if (li) {
    const x = $('kfSuggest')._items[Number(li.dataset.k)], f = $('sform');
    f.elements.song.value = x.title; f.elements.artist.value = x.artist;
    $('kfSuggest').hidden = true; checkSong(); f.dispatchEvent(new Event('input'));
    return;
  }
  const b = e.target.closest('button');
  if (!b) return;
  if (b.id === 'sFlag') {
    const f = $('sform'), target = { get hometown() { return f.elements.hometown.value; }, flag: f.elements.flag.value };
    openFlagPicker(b, -1, { target, onPick: () => { f.elements.flag.value = target.flag; drawFormFlag(); b.focus(); f.dispatchEvent(new Event('input')); } });
    return;
  }
  if (b.id === 'sTrackPick') { if (!trackBusy) { sTrackInput.value = ''; sTrackInput.click(); } return; }
  if ((b.dataset.sphotoAdd || b.dataset.sphotoDel || b.id === 'sTrackPick') && myDetails && !previewing() && singerLocked()) { notice('Changes are closed. Contact the SUO Karaoke Club if something needs fixing.', 'err'); return; }
  if (b.dataset.sphotoAdd) { if (sPhotoBusy) return; sPhotoFor = Number(b.dataset.sphotoAdd); sPhotoInput.value = ''; sPhotoInput.click(); }
  else if (b.dataset.sphotoDel && previewing()) { delete myPhotos[b.dataset.sphotoDel]; drawMyPhotos(); }
  else if (b.dataset.sphotoDel) {
    if (confirm('Remove this photo?')) fs.deleteDoc(fs.doc(db, 'voiceSingerPhotos', `${myPid()}-${b.dataset.sphotoDel}`)).then(() => singerChanged(['photos'])).catch(fail("Couldn't remove the photo"));
  }
  else if (b.id === 'sCancel') { formHighlight = new Set(); editingDetails = false; formPreview = false; $('sform')._for = null; for (const id of SETUP_PANES) $(id)._html = null; render(); scrollTo(0, 0); }
});
$('sform').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = $('sform'), a = readSingerForm();
  f.querySelectorAll('.q.bad').forEach((q) => q.classList.remove('bad'));
  const missing = [];
  const need = (q, ok) => { if (!ok) missing.push(q); };
  need('email', /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a.email));
  need('groupSize', a.groupSize); need('name', a.first && a.last); need('pronouns', a.pronouns); need('hometown', a.hometown);
  if (a.groupSize === SQ.groupSize[1]) { need('captain', a.captain); if (a.captain === 'No') need('captainName', a.captainName); }
  need('studentNumber', a.studentNumber); need('song', a.song); need('karafun', a.karafun);
  if (a.karafun === SQ.karafun[1]) need('trackLink', !trackBusy && (/^https?:\/\/\S+$/.test(a.trackLink) || (previewing() && a.trackLink === 'preview')));
  need('about', a.about); need('photos', [1, 2, 3].some((n) => myPhotos[n])); need('timing', a.timing);
  need('consentShare', a.consentShare); need('consentRules', a.consentRules);
  need('instagram', checkInstagram());
  if (missing.length) {
    for (const q of missing) f.querySelector(`[data-q="${q}"]`)?.classList.add('bad');
    notice(`Please answer ${missing.length === 1 ? 'the question' : `the ${missing.length} questions`} marked in red.`, 'err');
    // After the notice's own scroll, go to the first question that needs an answer
    setTimeout(() => f.querySelector('.q.bad')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 80);
    return;
  }
  if (previewing()) { notice('Preview: every answer checks out, so a singer could submit this. Nothing was saved.'); return; }
  if (myDetails && singerLocked()) { notice('Changes are closed. Contact the SUO Karaoke Club if something needs fixing.', 'err'); return; }
  const was = f._initial || myDetails || {};
  const changedKeys = myDetails ? SFIELDS.filter((k) => String(a[k] ?? '') !== String(was[k] ?? '') && k !== 'trackName') : [];
  $('sSubmit').disabled = true;
  try {
    await fs.setDoc(fs.doc(db, 'voiceSingers', myPid()), {
      ...a, pid: myPid(), uid: user.uid, loginEmail: myEmail(), photos: [1, 2, 3].filter((n) => myPhotos[n]).length,
      submittedAt: myDetails?.submittedAt || fs.serverTimestamp(), updatedAt: fs.serverTimestamp(),
    });
    localStorage.removeItem(formKey());
    singerChanged(changedKeys);
    formHighlight = new Set(); editingDetails = false; f._for = null;
    notice(myDetails ? '✓ Your details are saved.' : "✓ Thanks! You're all signed up. Keep this page for the show: you'll vote on the other singers here.", '', myDetails ? 4000 : 10000);
    scrollTo(0, 0);
  } catch (err) {
    notice(`Couldn't save your details: ${esc(err.code || err.message)}. Try again.`, 'err');
  }
  if ($('sSubmit')) $('sSubmit').disabled = false;
});
// Singer: a banner when a host changed their details, with "View details" (highlights what changed) and "Got it"
function drawSingerNotes(show) {
  const box = $('singerNotes'), mine = show ? notes.filter((n) => n.from === 'host' && !n.seen) : [];
  box.hidden = !mine.length;
  if (!mine.length) { box.innerHTML = ''; box._html = ''; return; }
  const fields = mine.flatMap((n) => n.fields || []), last = Math.max(...mine.map(noteMs));
  const html = `<p>📝 <b>The hosts updated your details:</b> ${esc(listLabels(fields))} <span class="muted small">(${esc(whenText(last))})</span></p>
    <div class="note-actions"><button class="btn sm" type="button" data-note="view">View details</button><button class="btn sm primary" type="button" data-note="ok">Got it</button></div>`;
  if (box._html !== html) { box._html = html; box.innerHTML = html; }
}
$('singerNotes').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-note]');
  if (!b) return;
  const mine = notes.filter((n) => n.from === 'host' && !n.seen);
  if (b.dataset.note === 'view') {
    formHighlight = new Set(mine.flatMap((n) => n.fields || []));
    editingDetails = true; $('sform')._for = null;
  }
  for (const n of mine) { n.seen = true; fs.updateDoc(fs.doc(db, 'voiceNotes', n.id), { seen: true }).catch(() => {}); }
  render();
  if (b.dataset.note === 'ok') notice('Thanks!', '', 2000);
});
// Singers' two tabs: Live (the stage, like the audience) and My details (their sign-up form)
$('singerTabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-stab]');
  if (!b) return;
  const want = b.dataset.stab === 'details';
  if (want === editingDetails) return;
  editingDetails = want; formHighlight = new Set(); $('sform')._for = null; render(); scrollTo(0, 0);
});


// Host: paste a list of emails (with or without names, e.g. copied from a spreadsheet) to add singers in one go
function parseImport(text) {
  return parseImportText(text, new Set((draft?.performers || []).map((p) => String(p.email || '').toLowerCase()).filter(Boolean)));
}
function openImport() {
  if (!draft || !draftDirty) draft = draftFromConfig();
  const wrap = document.createElement('div');
  wrap.className = 'crop-modal';
  wrap.innerHTML = `<div class="crop-box details-box" role="dialog" aria-modal="true" aria-label="Import emails">
    <h3>Import emails</h3>
    <p class="hint">Paste singers' Google emails, one per line. Names are optional: <code>jane@gmail.com</code>, <code>Jane Doe, jane@gmail.com</code> or rows copied from a spreadsheet all work. Each one becomes a performer at the end of the list, and anyone without a name gets theirs from the sign-up form.</p>
    <textarea id="impText" rows="9" placeholder="Jane Doe, jane@gmail.com&#10;sam.lee@gmail.com" aria-label="Paste singer names and emails"></textarea>
    <p class="small muted" id="impSum" role="status">Nothing pasted yet.</p>
    <div class="actions"><span class="spacer"></span><button class="btn ghost" data-imp="cancel">Cancel</button><button class="btn primary" data-imp="add" disabled>Add singers</button></div>
  </div>`;
  document.body.append(wrap);
  const ta = wrap.querySelector('#impText'), sum = wrap.querySelector('#impSum'), add = wrap.querySelector('[data-imp="add"]');
  ta.focus();
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  ta.addEventListener('input', () => {
    const rows = parseImport(ta.value), fresh = rows.filter((x) => !x.dup), dups = rows.length - fresh.length;
    sum.innerHTML = !rows.length ? (ta.value.trim() ? 'No emails found.' : 'Nothing pasted yet.')
      : `${fresh.length} new singer${fresh.length === 1 ? '' : 's'}${fresh.filter((x) => x.first).length ? `, ${fresh.filter((x) => x.first).length} with names` : ''}${dups ? ` · ${dups} already in the list (skipped)` : ''}`
        + (fresh.length ? `<br>${fresh.slice(0, 6).map((x) => esc(`${x.first} ${x.last}`.trim() ? `${`${x.first} ${x.last}`.trim()} · ${x.email}` : x.email)).join('<br>')}${fresh.length > 6 ? `<br>…and ${fresh.length - 6} more` : ''}` : '');
    add.disabled = !fresh.length;
    add.textContent = fresh.length ? `Add ${fresh.length} singer${fresh.length === 1 ? '' : 's'}` : 'Add singers';
  });
  let downOnBackdrop = false;
  wrap.addEventListener('pointerdown', (e) => { downOnBackdrop = e.target === wrap; });
  wrap.addEventListener('click', (e) => {
    if (e.target === wrap && downOnBackdrop) return close();
    const b = e.target.closest('button');
    if (b?.dataset.imp === 'cancel') close();
    else if (b?.dataset.imp === 'add') {
      const fresh = parseImport(ta.value).filter((x) => !x.dup);
      // Replace a single empty row (a brand-new list) instead of leaving it above the imports
      draft.performers = draft.performers.filter((p) => p.first || p.last || p.email || p.song || p.name);
      for (const x of fresh) draft.performers.push({ id: newId(), name: `${x.first} ${x.last}`.trim(), first: x.first, last: x.last, email: x.email, song: '', artist: '', hometown: '' });
      draftDirty = true; setupStatus = `Added ${fresh.length} singer${fresh.length === 1 ? '' : 's'}. Save setup to let them sign in.`;
      close(); redrawSetup();
    }
  });
}

// Host: a singer's row in Performers says whether they've filled in the form
function detailsChip(p) {
  if (singerDetails[p.id]?.submittedAt) return `<button class="btn sm details-btn" data-details="${esc(p.id)}" title="See what they filled in">✓ Details</button>`;
  if (p.email) return '<span class="details-chip" title="They haven\'t signed in and filled in the sign-up form yet">No details yet</span>';
  return '';
}
const showAnswer = (k, v) => (k === 'flag' ? (v === 'none' ? 'No flag' : `${codeToFlag(v)} ${countries().find((c) => c.code === v)?.name || v}`)
  : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : k === 'kfFound' ? ({ yes: 'Yes', no: 'No' }[v] || v) : k === 'instagram' && v ? `@${v}` : v);
// Host: every answer can be changed in the Details window. Flag and backing track are changed elsewhere (row / upload).
const DETAIL_READONLY = new Set(['flag', 'trackLink', 'trackName']);
const DETAIL_BOOL = new Set(['consentShare', 'consentRules']);
// What the singer agreed to in order to compete: shown, but only the singer can change it
const DETAIL_CONSENT = new Set(['consentShare', 'consentRules']);
const DETAIL_MAX = { about: 2000, email: 120, studentNumber: 20, instagram: 40, song: 80, artist: 60, hometown: 60, first: 30, last: 30 };
const DETAIL_OTHER = new Set(['pronouns', 'timing']); // like the sign-up form, these take an "Other" answer
function detailField(k, v) {
  // Choices are radio buttons, as on the sign-up form
  const radioSet = (opts, cur, other) => {
    const known = opts.some(([val]) => val === cur);
    const isOther = other && cur && !known;
    if (cur && !known && !other) opts = [...opts, [cur, cur]]; // keep an answer that isn't one of today's choices
    return `<div class="opts d-opts${k === 'key' || k === 'tempo' ? ' inline' : ''}" data-dk="${k}" data-kind="radio" role="radiogroup" aria-label="${esc(SLABELS[k])}">
      ${opts.map(([val, label]) => `<label class="opt"><input type="radio" name="d-${k}" value="${esc(val)}"${cur === val ? ' checked' : ''}> <span>${esc(label)}</span></label>`).join('')}
      ${other ? `<label class="opt opt-other"><input type="radio" name="d-${k}" value="__other"${isOther ? ' checked' : ''}> <span>Other:</span> <input class="other-text" value="${isOther ? esc(cur) : ''}" maxlength="60" aria-label="Other"></label>` : ''}
    </div>`;
  };
  if (DETAIL_BOOL.has(k)) return radioSet([['true', 'Yes'], ['false', 'No']], String(!!v), false);
  if (k === 'kfFound') return radioSet([['yes', 'Yes'], ['no', 'No']], v || '', false);
  // Tempo: the same steps as the sign-up form's slider (original first, then faster, then slower)
  if (k === 'tempo') {
    const steps = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, -5, -10, -15, -20, -25, -30, -35, -40, -45, -50].map(tempoText);
    return radioSet(steps.map((t) => [t, t]), v || '', false);
  }
  if (SQ[k]) return radioSet(SQ[k].map((o) => [o, o]), v || '', DETAIL_OTHER.has(k));
  if (k === 'about') return `<textarea data-dk="about" rows="4" maxlength="2000">${esc(v ?? '')}</textarea>`;
  return `<input data-dk="${k}" value="${esc(v ?? '')}" maxlength="${DETAIL_MAX[k] || 120}">`;
}
async function openDetails(pid, highlight = []) {
  const hl = new Set(highlight);
  const d = singerDetails[pid], p = draft?.performers.find((x) => x.id === pid) || perfById(pid);
  if (!d) return;
  const wrap = document.createElement('div');
  wrap.className = 'crop-modal';
  const answer = (k) => (k === 'trackLink' && /^https?:\/\//i.test(d[k])
    ? `<audio controls preload="none" src="${esc(d[k])}"></audio><br><a href="${esc(d[k])}" target="_blank" rel="noopener noreferrer">${esc(d.trackName || 'Open the backing track')} ↗</a>`
    : esc(showAnswer(k, d[k])));
  const viewRows = () => Object.keys(SLABELS).filter((k) => d[k] !== '' && d[k] != null && k !== 'trackName')
    .map((k) => `<div class="d-row${hl.has(k) ? ' changed' : ''}"><dt>${esc(SLABELS[k])}</dt><dd>${answer(k)}</dd></div>`).join('');
  const editRows = () => Object.keys(SLABELS).filter((k) => k !== 'trackName' && !(DETAIL_READONLY.has(k) && (d[k] === '' || d[k] == null)))
    .map((k) => `<div class="d-row" data-row="${k}"><dt>${esc(SLABELS[k])}</dt><dd>${DETAIL_CONSENT.has(k)
      ? `<label class="d-locked" title="Locked: only the singer can agree, on their form"><input type="checkbox" disabled${d[k] ? ' checked' : ''}> <span>${d[k] ? 'Agreed' : 'Not agreed'}</span></label><span class="muted small d-locked-note">${d[k] ? 'Locked once agreed. Withdrawing means they can\'t compete.' : 'They must agree on their form to compete.'}</span>`
      : DETAIL_READONLY.has(k) ? `${answer(k)} <span class="muted small">${k === 'flag' ? '(change it with the flag button in their row)' : '(only they can upload a new one)'}</span>` : detailField(k, d[k])}</dd></div>`).join('');
  const viewActions = '<button class="btn" data-d="edit">Edit details</button><span class="spacer"></span><button class="btn primary" data-d="close">Close</button>';
  const editActions = '<span class="d-status muted small" role="status"></span><span class="spacer"></span><button class="btn ghost" data-d="cancel">Cancel</button><button class="btn primary" data-d="save">Save changes</button>';
  wrap.innerHTML = `<div class="crop-box details-box" role="dialog" aria-modal="true" aria-label="Singer details">
    <h3>${esc(`${d.first || ''} ${d.last || ''}`.trim() || p?.name || 'Singer')} <span class="muted small">signed in as ${esc(d.loginEmail || '')}</span></h3>
    <div class="d-photos" id="dPhotos"><p class="muted small">Loading photos…</p></div>
    <dl class="d-list">${viewRows()}</dl>
    <div class="actions d-actions">${viewActions}</div>
  </div>`;
  document.body.append(wrap);
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  let downOnBackdrop = false;
  wrap.addEventListener('pointerdown', (e) => { downOnBackdrop = e.target === wrap; });
  wrap.addEventListener('input', (e) => { if (e.target.matches('.other-text')) e.target.closest('.opt-other').querySelector('input[type=radio]').checked = true; });
  // The captain questions only show for a duo (and "their captain" only when they said they aren't it), as on the form
  const picked = (k) => wrap.querySelector(`[data-dk="${k}"] input[type=radio]:checked`)?.value || '';
  function syncCaptain() {
    const duo = picked('groupSize') === SQ.groupSize[1];
    const cap = wrap.querySelector('[data-row="captain"]'), name = wrap.querySelector('[data-row="captainName"]');
    if (cap) cap.hidden = !duo;
    if (name) name.hidden = !duo || picked('captain') !== 'No';
  }
  wrap.addEventListener('change', (e) => { if (e.target.matches('[data-dk="groupSize"] input, [data-dk="captain"] input')) syncCaptain(); });
  wrap.addEventListener('click', async (e) => {
    if (e.target === wrap && downOnBackdrop) return close();
    const b = e.target.closest('button');
    if (!b) return;
    const list = wrap.querySelector('.d-list'), acts = wrap.querySelector('.d-actions');
    if (b.dataset.d === 'close') close();
    else if (b.dataset.d === 'edit') { list.classList.add('editing'); list.innerHTML = editRows(); acts.innerHTML = editActions; syncCaptain(); list.querySelector('[data-dk]')?.focus(); }
    else if (b.dataset.d === 'cancel') { list.classList.remove('editing'); list.innerHTML = viewRows(); acts.innerHTML = viewActions; }
    else if (b.dataset.d === 'save') {
      const changes = {};
      const vals = {};
      for (const el of list.querySelectorAll('[data-dk]')) {
        const k = el.dataset.dk;
        let raw = el.value;
        if (el.dataset.kind === 'radio') {
          const on = el.querySelector('input[type=radio]:checked');
          raw = !on ? '' : on.value === '__other' ? el.querySelector('.other-text').value : on.value;
        }
        vals[k] = DETAIL_BOOL.has(k) ? raw === 'true' : k === 'instagram' ? raw.trim().replace(/^@/, '') : raw.trim();
      }
      // Same as the sign-up form: captain questions only count for a duo, and "their captain" only if they aren't it
      if (vals.groupSize !== SQ.groupSize[1]) { vals.captain = ''; vals.captainName = ''; }
      if (vals.captain !== 'No') vals.captainName = '';
      for (const [k, val] of Object.entries(vals)) if (val !== (DETAIL_BOOL.has(k) ? !!d[k] : (d[k] ?? ''))) changes[k] = val;
      const status = acts.querySelector('.d-status');
      if (!Object.keys(changes).length) { b.closest('.actions').querySelector('[data-d=cancel]').click(); return; }
      b.disabled = true; status.textContent = 'Saving…';
      try {
        await fs.setDoc(fs.doc(db, 'voiceSingers', pid), { ...changes, updatedAt: fs.serverTimestamp() }, { merge: true });
        Object.assign(d, changes);
        // Tell the singer (on their page, and by email once the mailer is on); the lineup follows by itself
        addNote(pid, 'host', Object.keys(changes)); emailSinger(pid, Object.keys(changes));
        list.classList.remove('editing'); list.innerHTML = viewRows(); acts.innerHTML = viewActions;
        notice(`Saved ${Object.keys(changes).length} change${Object.keys(changes).length === 1 ? '' : 's'} to ${esc(d.first || 'their')} details.`, '', 4000);
      } catch (err) { b.disabled = false; status.textContent = `Couldn't save: ${err.code || err.message}`; }
    }
    else if (b.dataset.usePhoto) {
      const src = b.closest('.d-photo').querySelector('img').src;
      const blob = await (await fetch(src)).blob();
      const data = await cropImage(blob, { aspect: 1, round: true, title: 'Profile photo' });
      if (!data) return;
      try { await fs.setDoc(fs.doc(db, 'voicePhotos', pid), { data, updatedAt: fs.serverTimestamp() }); b.textContent = '✓ Profile photo set'; }
      catch (err) { notice(`Couldn't save the photo: ${esc(err.code || err.message)}`, 'err'); }
    }
  });
  const pics = (await Promise.all([1, 2, 3].map((n) => fs.getDoc(fs.doc(db, 'voiceSingerPhotos', `${pid}-${n}`)).then((s) => s.data()?.data || '').catch(() => ''))))
    .map((src, k) => [src, k + 1]).filter(([src]) => /^data:image\/(jpeg|png|webp);base64,/i.test(src));
  const box = wrap.querySelector('#dPhotos');
  if (box) box.innerHTML = pics.length ? pics.map(([src, n]) => `<figure class="d-photo"><a href="${esc(src)}" download="${esc(`${d.first || 'singer'}-${d.last || ''}-${n}`.replace(/\s+/g, '-'))}.jpg" title="Download"><img src="${esc(src)}" alt="Photo ${n}"></a>
      <button class="btn sm" data-use-photo="${n}">Use as profile photo</button></figure>`).join('') : '<p class="muted small">No photos.</p>';
}

// ---------------------------------------------------------------- big screen (?screen)
let qrReady = null;
function loadQr() {
  qrReady ||= new Promise((res) => {
    const s = Object.assign(document.createElement('script'), { src: QR_LIB, onload: () => res(true), onerror: () => res(false) });
    document.head.append(s);
  });
  return qrReady;
}
function qrSvg(text) {
  if (!window.qrcode) return '';
  const q = window.qrcode(0, 'M');
  q.addData(text);
  q.make();
  return q.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
}
const ICON = {
  note: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3v11.6A3.5 3.5 0 1 0 11 18V8h8V3z"/></svg>',
  person: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="7" r="4.5"/><path d="M3 22c0-5 4-8 9-8s9 3 9 8z"/></svg>',
  pin: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 1.5a7.5 7.5 0 0 0-7.5 7.5c0 5.6 7.5 13.5 7.5 13.5S19.5 14.6 19.5 9A7.5 7.5 0 0 0 12 1.5zm0 10.3a2.8 2.8 0 1 1 0-5.6 2.8 2.8 0 0 1 0 5.6z"/></svg>',
  camera: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="2.5" width="19" height="19" rx="5.5" fill="none" stroke="currentColor" stroke-width="2.2"/><circle cx="12" cy="12" r="4.3" fill="none" stroke="currentColor" stroke-width="2.2"/><circle cx="17.6" cy="6.4" r="1.4"/></svg>',
};
// Last year's singer slide: "PERFORMANCE #8:", a big round photo, the name, then song / original artist / hometown.
// If the singer's details don't fit beside the photo, shrink the name and details together until they do
function fitSlide() {
  const info = document.querySelector('#screen .slide-info');
  if (!info) return;
  const body = info.closest('.slide-body');
  let fit = 1;
  info.style.setProperty('--fit', fit);
  // The name stays on one line if it can at 60% of its size or more; only longer names wrap
  const name = info.querySelector('.slide-name');
  if (name) {
    const room = parseFloat(getComputedStyle(info).maxWidth) || info.clientWidth;
    let nf = 1;
    name.classList.add('one-line');
    name.style.setProperty('--name-fit', nf);
    while (name.scrollWidth > room + 1 && nf > 0.6) { nf -= 0.04; name.style.setProperty('--name-fit', nf.toFixed(2)); }
    if (name.scrollWidth > room + 1) { name.classList.remove('one-line'); name.style.setProperty('--name-fit', 1); }
  }
  const tooBig = () => info.scrollHeight > body.clientHeight || info.scrollWidth > info.clientWidth + 1;
  while (tooBig() && fit > 0.35) { fit -= 0.05; info.style.setProperty('--fit', fit.toFixed(2)); }
}
if (SCREEN) {
  addEventListener('resize', fitSlide);
  document.fonts?.ready.then(fitSlide);
}

// "31 AMAZING SINGERS" with every singer's photo around it. layoutSingers() places the photos once it can measure the screen.
function singersSlide(foot) {
  const ps = performers();
  return `<div class="slide sing" style="--n:${ps.length}">
    <div class="sing-ring">${ps.map((p, i) => `<span class="sing-pic" style="--i:${i}">${avatar(p.id, p.name, 'sing-av')}</span>`).join('')}
      <h1 class="sing-title"><span class="sing-num">${ps.length} amazing</span><span>singer${ps.length === 1 ? '' : 's'}</span></h1></div>
    ${foot || `<div class="slide-foot">${followFoot()}</div>`}
  </div>`;
}
// Photos go in a ring: a full row along the top and bottom and a column down each side, in running order clockwise
// from the top left. The biggest photo size that still fits everyone wins, so 8 singers get big photos and 40 get small ones.
function layoutSingers() {
  const ring = document.querySelector('#screen .sing-ring');
  if (!ring) return;
  const pics = [...ring.querySelectorAll('.sing-pic')], n = pics.length;
  const W = ring.clientWidth, H = ring.clientHeight;
  if (!n || !W || !H) return;
  const GAP = 0.14; // space between photos, as a share of a photo
  // On the pre-show slides the QR corner sits over the top-right: the top row stops short of it
  const box = document.querySelector('#screen .cyc-join');
  const cutBase = box ? Math.max(0, ring.getBoundingClientRect().right - box.getBoundingClientRect().left) : 0;
  let best = null;
  for (let d = Math.min(H * 0.24, W * 0.16); d > 8; d *= 0.98) { // never so big that the words get squeezed
    const step = d * (1 + GAP);
    const across = Math.floor((W + d * GAP) / step); // photos in the top and bottom rows
    const down = Math.floor((H - 2 * step + d * GAP) / step); // photos in each side column, between those rows
    const topW = cutBase ? W - cutBase - d * GAP : W, acrossTop = Math.floor((topW + d * GAP) / step);
    if (across < 2 || acrossTop < 1 || down < 0) continue;
    if (acrossTop + across + 2 * down >= n) { best = { d, across, acrossTop, topW, down }; break; }
  }
  if (!best) return;
  const { d } = best;
  // Share the singers between the rows and the columns in proportion to the room each has, so the ring stays balanced
  const cap = best.acrossTop + best.across + 2 * best.down;
  // Both side columns get the same number (at least one each from 6 singers up, so the words are surrounded)
  let perSide = Math.min(best.down, Math.max(n >= 6 && best.down ? 1 : 0, Math.round((n * best.down) / cap)));
  while (n - 2 * perSide > best.acrossTop + best.across) perSide++;
  const rows = n - 2 * perSide;
  const top = Math.min(best.acrossTop, Math.ceil(rows / 2));
  const count = { top, bottom: rows - top, right: perSide, left: perSide };
  // Evenly spread along each side (centres), then walk clockwise
  const spots = [];
  const line = (m, from, to) => Array.from({ length: m }, (_, i) => (m === 1 ? (from + to) / 2 : from + ((to - from) * i) / (m - 1)));
  const r = d / 2, step = d * (1 + GAP);
  for (const x of line(count.top, r, best.topW - r)) spots.push([x, r]);
  // Side columns share the space between the top and bottom rows evenly (each photo gets a whole cell, so they never overlap)
  const sideLine = (m) => (m ? Array.from({ length: m }, (_, i) => step + ((H - 2 * step) * (i + 0.5)) / m) : []);
  for (const y of sideLine(count.right)) spots.push([W - r, y]);
  for (const x of line(count.bottom, r, W - r).reverse()) spots.push([x, H - r]);
  for (const y of sideLine(count.left).reverse()) spots.push([r, y]);
  pics.forEach((p, i) => {
    const [x, y] = spots[i];
    Object.assign(p.style, { width: `${d}px`, height: `${d}px`, left: `${x - r}px`, top: `${y - r}px`, fontSize: `${d * 0.32}px` });
  });
  // The title fills the space inside the ring
  const title = ring.querySelector('.sing-title');
  const padY = step + d * 0.2, padX = count.left || count.right ? step + d * 0.25 : d * 0.25; // breathing room around the words
  const innerW = W - 2 * padX, innerH = H - 2 * padY;
  title.style.inset = `${padY}px ${padX}px`;
  let fs = Math.min(innerH / 2.6, innerW / 6.5, H * 0.17);
  title.style.fontSize = `${fs}px`;
  for (let k = 0; k < 40 && (title.scrollWidth > innerW + 1 || title.scrollHeight > innerH + 1); k++) { fs *= 0.95; title.style.fontSize = `${fs}px`; }
  ring.classList.add('ready');
}
if (SCREEN) addEventListener('resize', layoutSingers);

// "INTRODUCING YOUR JUDGES:" on its own, then one judge per slide: photo, name (with their logo) and title
function judgesSlide() {
  const js = judgeList(), i = Math.min(live.step || 0, js.length), j = i ? js[i - 1] : null;
  if (!j) return `<div class="slide jin jin-intro"><h1 class="jin-head">Introducing your judges:</h1><div class="slide-foot">${followFoot()}</div></div>`;
  const logo = photo(`${j.id}-logo`);
  return `<div class="slide jin">
    <h2 class="jin-head">Introducing your judges:</h2>
    <div class="jin-card">
      <span class="jin-pic-wrap">${avatar(j.id, j.name, 'jin-pic')}${logo ? `<img class="jin-logo" src="${logo}" alt="">` : ''}</span>
      <div class="jin-text">
        <div class="jin-name-row"><span class="jin-name">${esc(j.name)}</span></div>
        ${j.title ? `<div class="jin-title">${esc(j.title)}</div>` : ''}
      </div>
    </div>
    <div class="slide-foot">${followFoot()}</div>
  </div>`;
}
// A long name (with its logo) or a long title shrinks, each on its own, until it fits beside the photo
function fitJudge() {
  const t = document.querySelector('#screen .jin-text');
  if (!t) return;
  for (const [v, el] of [['--jf', t.querySelector('.jin-name-row')], ['--tf', t.querySelector('.jin-title')]]) {
    let f = 1;
    t.style.setProperty(v, f);
    while (el && el.scrollWidth > t.clientWidth + 1 && f > 0.35) { f -= 0.04; t.style.setProperty(v, f.toFixed(2)); }
  }
}
if (SCREEN) addEventListener('resize', fitJudge);

// "PRIZE POOL:" then a line per place, "1ST: NINTENDO SWITCH 2" with its picture beside it
function prizesSlide(foot) {
  const list = prizeList();
  return `<div class="slide prz" style="--n:${list.length}">
    <h1 class="prz-title">${esc(prizeTitle())}</h1>
    <ul class="prz-list">${list.map((p, i) => `<li class="prz-row place-${p.n}" style="--i:${i}">
      <span class="prz-place">${PLACE[p.n]}:</span>${p.name ? `<span class="prz-name">${esc(p.name)}</span>` : ''}
      ${p.pic ? `<img class="prz-pic" src="${p.pic}" alt="">` : ''}</li>`).join('')}</ul>
    ${foot || `<div class="slide-foot">${followFoot()}</div>`}
  </div>`;
}
// Long prize names wrap onto more lines. Only if the prizes then don't fit the screen does the longest name get smaller,
// a step at a time; the others, and the "1ST:" labels, keep their size.
function fitPrizes() {
  const list = document.querySelector('#screen .prz-list');
  if (!list) return;
  const rows = [...list.children];
  rows.forEach((r) => r.style.setProperty('--pf', 1));
  const pf = (r) => Number(r.style.getPropertyValue('--pf'));
  const over = () => list.scrollHeight > list.clientHeight + 1 || rows.some((r) => r.scrollWidth > r.clientWidth + 1);
  for (let n = 0; n < 60 && over(); n++) {
    const tallest = rows.filter((r) => pf(r) > 0.35).sort((a, b) => b.getBoundingClientRect().height - a.getBoundingClientRect().height)[0];
    if (!tallest) break;
    tallest.style.setProperty('--pf', (pf(tallest) - 0.05).toFixed(2));
  }
}
if (SCREEN) addEventListener('resize', fitPrizes);

// "FOLLOW [club logo] : @handle" along the bottom of slides
function followFoot() {
  const handle = config.instagram ?? 'karaokeclub_suo';
  return `<div class="slide-follow">Follow ${photo('logo') ? `<img class="logo" src="${photo('logo')}" alt="SUO Karaoke Club">` : '<img class="logo glow" src="img/kc-logo-wide-red.png" alt="SUO Karaoke Club">'}
      ${handle ? `: <span class="ig">${ICON.camera}${esc(handle)}</span>` : ''}</div>`;
}

// "Vote now on your phone" as a wave of hopping letters; the phase is set from the clock so a re-render doesn't restart it
const WAVE_MS = 2200;
function voteWave(text) {
  const t = (Date.now() % WAVE_MS) / 1000;
  return [...text].map((ch, i) => ch === ' ' ? '<span class="sp"> </span>'
    : `<span aria-hidden="true" style="animation-delay:${(i * 0.045 - t).toFixed(3)}s">${esc(ch)}</span>`).join('');
}

function singerSlide(cur, phase) {
  const s = scoreFor(cur.id);
  const lines = [
    cur.song && ['note', cur.song],
    cur.artist && ['person', cur.artist],
    cur.hometown && ['pin', placeWithFlag(cur)],
  ].filter(Boolean);
  const nameSize = Math.min(9.5, Math.max(7, 145 / Math.max(8, cur.name.length))); // long names start smaller; fitSlide() does the rest
  const pic = photo(cur.id);
  let foot;
  if (phase === 'voting') {
    foot = `<div class="slide-vote"><span class="pulse vote-wave" aria-label="Vote now on your phone">${voteWave('Vote now on your phone')}</span>
      ${live.endsAt ? '<span class="countdown" data-countdown></span>' : ''}
      <span class="votes-in">${s.audienceVotes} vote${s.audienceVotes === 1 ? '' : 's'} in</span></div>`;
  } else if (phase === 'closed') {
    foot = '<div class="slide-vote quiet">Voting closed · thanks for voting!</div>';
  } else foot = followFoot();
  return `<div class="slide">
    <h2 class="slide-num">Performance #${perfNumber(cur.id)}:</h2>
    <div class="slide-body">
      <div class="slide-photo">${pic ? `<img src="${pic}" alt="">` : `<span>${esc(cur.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase())}</span>`}</div>
      <div class="slide-info">
        <div class="slide-name" style="font-size:calc(${nameSize.toFixed(2)}vh * var(--name-fit, 1) * var(--fit))">${esc(cur.name)}</div>
        <ul>${lines.map(([icon, text]) => `<li>${ICON[icon]}<span>- ${esc(text)}</span></li>`).join('')}</ul>
      </div>
    </div>
    <div class="slide-foot">${foot}</div>
  </div>`;
}

// ---------------------------------------------------------------- pre-show slides
// Before the show the big screen cycles through these, each for its own number of seconds (Setup → Pre-show slides).
// The cycle runs off the clock (from when the host last went back to the welcome screen), so every screen shows the same slide.
const SLIDES = [['welcome', 'Welcome'], ['sponsors', 'Brought to you by'], ['singers', 'The singers'], ['prizes', 'Prize pool'],
  ['judges', 'Featuring judges'], ['thanks', 'Special thanks'], ['scan', 'Voting instructions']];
const slideAll = () => L.slideAll(config.slideSecs);
const slideSecs = (id) => L.slideSecs(config.slideSecs, id);
const sponsorList = () => (config.sponsors || []).filter((x) => photo(`sp-${x.id}`));
const thanksList = () => (config.thanks || []).filter((x) => x.what || photo(`th-${x.id}`) || photo(`th-${x.id}-logo`));
function slideHas(id) {
  if (id === 'sponsors') return sponsorList().length > 0;
  if (id === 'singers') return performers().length > 0;
  if (id === 'prizes') return prizeList().length > 0;
  if (id === 'judges') return judgeList().length > 0;
  if (id === 'thanks') return thanksList().length > 0;
  return true;
}
function slideNote(id) {
  const n = { sponsors: (config.sponsors || []).length, singers: performers().length, prizes: prizeList().length, judges: judgeList().length, thanks: (config.thanks || []).length }[id];
  if (id === 'welcome') return 'Logo and countdown to the show';
  if (id === 'scan') return 'Big QR code and how to join';
  if (id === 'sponsors' || id === 'thanks') return n ? `${n} saved` : 'Add some below (skipped until then)';
  return n ? '' : 'Nothing to show yet (skipped)';
}
const cycleList = () => L.cycleList(SLIDES.map(([id]) => id), config.slideOff || [], slideHas, slideSecs);
// fast tests: a slide "second" is half a second
const SLIDE_UNIT = FAST ? 500 : 1000; // ms in a slide "second"
const cycleNow = () => L.cycleState(cycleList(), (Date.now() - (live.preshowAt?.toMillis?.() ?? 0)) / SLIDE_UNIT, live.slidePaused);
const onCycle = () => SCREEN && !live.current && !onBreak() && !inFinale() && !onSingers() && !onPrizes() && !onJudges() && !onBetween();
// "[THE VOICE UBCO 2027] starts in: 1h 02m 33s" along the bottom of slides 2 to 7 (the time is filled in by tick())
function cycleFoot() {
  const sm = showMs();
  if (!sm) return `<div class="slide-foot">${followFoot()}</div>`;
  return `<div class="slide-foot cd-foot"><img class="cd-logo" src="img/voice-ubco-2027-logo-line.webp" alt="The Voice UBCO 2027">
    <span class="cd-text">${sm > Date.now() ? 'starts in: <b class="cd-time" data-show-cd></b>' : 'is starting shortly!'}</span></div>`;
}
const circleGrid = L.circleGrid;
function cycleSlide(id) {
  const foot = cycleFoot();
  if (id === 'welcome') {
    const sm = showMs();
    const line = sm && !showStarted() ? (sm > Date.now() ? 'The show starts in <span class="show-cd" data-show-cd></span>' : 'The show will be starting shortly!')
      : config.joinOpen ? 'Scan to check in and vote for your favourite singers.' : upNextText();
    return `<div class="screen-center"><p class="presents presents-logo"><img src="img/kc-logo-wide-red.png" alt="SUO Karaoke Club"><span>presents…</span></p><h1 class="screen-logo"><img src="img/voice-ubco-2027-logo.png" alt="The Voice UBCO 2027"></h1>
      ${line ? `<p class="lede">${line}</p>` : ''}</div>`;
  }
  if (id === 'singers') {
    // "14 AMAZING SINGERS" across the top, every singer's photo in rows below (sized by fitCycle)
    const ps = performers();
    return `<div class="slide cyc-slide"><h1 class="cyc-head sing-head"><span><span class="sing-num">${ps.length} amazing</span> singer${ps.length === 1 ? '' : 's'}</span></h1>
      <ul class="circles sing-grid">${ps.map((p, i) => `<li style="--i:${i}">${avatar(p.id, p.name, 'circle')}</li>`).join('')}</ul>${foot}</div>`;
  }
  if (id === 'prizes') return prizesSlide(foot);
  if (id === 'sponsors') {
    const list = sponsorList();
    return `<div class="slide cyc-slide"><h1 class="jin-head cyc-head"><span>Brought to you by:</span></h1>
      <ul class="circles" style="${circleGrid(list.length, 46)}">${list.map((x, i) => `<li style="--i:${i}"><img class="circle" src="${photo(`sp-${x.id}`)}" alt="${esc(x.name || 'Sponsor')}"></li>`).join('')}</ul>${foot}</div>`;
  }
  if (id === 'judges') {
    const js = judgeList();
    return `<div class="slide cyc-slide"><h1 class="jin-head cyc-head"><span>Featuring judges:</span></h1>
      <ul class="circles feat" style="${circleGrid(js.length, 44, 6)}">${js.map((j, i) => { const logo = photo(`${j.id}-logo`); return `<li style="--i:${i}"><span class="feat-pic">${avatar(j.id, j.name, 'circle')}${logo ? `<img class="feat-logo" src="${logo}" alt="">` : ''}</span></li>`; }).join('')}</ul>${foot}</div>`;
  }
  if (id === 'thanks') {
    const list = thanksList();
    return `<div class="slide cyc-slide"><h1 class="jin-head cyc-head"><span>Special thanks:</span></h1>
      <ul class="circles thx" style="${circleGrid(list.length, 30)}">${list.map((x, i) => { const pic = photo(`th-${x.id}`), logo = photo(`th-${x.id}-logo`); return `<li style="--i:${i}">
        ${pic ? `<img class="circle" src="${pic}" alt="">` : `<span class="circle" aria-hidden="true">${esc((x.what || x.by || '').trim().charAt(0).toUpperCase())}</span>`}
        ${x.what ? `<b class="thx-what">${esc(x.what)}</b>` : ''}
        ${logo ? `<span class="thx-by">Provided by:</span><img class="circle thx-logo" src="${logo}" alt="${esc(x.by || '')}">` : x.by ? `<span class="thx-by">Provided by: ${esc(x.by)}</span>` : ''}</li>`; }).join('')}</ul>${foot}</div>`;
  }
  // scan: the QR code moves to the middle and grows, with how to join beside it
  const code = secret?.code || '', open = config.joinOpen && code;
  return `<div class="slide cyc-slide scan"><h1 class="jin-head cyc-head"><span>Scan to vote <span class="amp">&amp;</span> view show order</span></h1>
    <div class="scan-body"><div class="qr join-qr scan-qr">${qrSvg(open ? joinUrl(code) : siteUrl())}</div>
      <ol class="scan-steps">
        <li><b>1</b><span>Point your phone's camera at the code</span></li>
        <li><b>2</b><span>Sign in with Google</span></li>
        <li><b>3</b><span>${open ? `Check in with the code <span class="code">${esc(code)}</span>` : 'Check in when the show starts: the code goes up on this screen'}</span></li>
        <li><b>4</b><span>See who's up next, and vote after every singer</span></li>
      </ol></div>${foot}</div>`;
}
const siteUrl = () => `${location.origin}${location.pathname}`;
// The check-in corner on the pre-show slides: the QR code always (before check-in opens it just opens the page),
// the code and its timer bar once check-in is open, and how many people have checked in
function cycleJoin() {
  const code = secret?.code || '', open = config.joinOpen && code;
  return `<aside class="join-box corner cyc-join"><div class="qr join-qr">${qrSvg(open ? joinUrl(code) : siteUrl())}</div>
    <div>${open ? `<span class="k">Code</span><div class="code">${esc(code)}</div>${rotating() ? '<div class="rotate-bar"><span data-rotate-bar></span></div>' : ''}` : '<span class="k">Scan to join</span>'}
    <div class="jb-count">${audience.length} checked in</div></div></aside>`;
}
// Keep the slides clear of the corner box
function fitCycle() {
  const el = $('screen'), box = el.querySelector('.cyc-join');
  el.style.setProperty('--jb-w', box ? `${box.offsetWidth}px` : '0px');
  el.style.setProperty('--jb-h', box ? `${box.offsetHeight}px` : '0px');
  // A long heading shrinks to fit beside the corner
  const h = el.querySelector('.cyc-head');
  if (h) {
    h.style.fontSize = '';
    let f = parseFloat(getComputedStyle(h).fontSize);
    for (let k = 0; k < 30 && (h.firstElementChild || h).scrollWidth > h.clientWidth + 1; k++) { f *= 0.95; h.style.fontSize = `${f}px`; }
  }
  // The prize pool's title too
  const pt = el.querySelector('.cycle-mode .prz-title');
  if (pt) {
    pt.style.fontSize = '';
    let f = parseFloat(getComputedStyle(pt).fontSize);
    for (let k = 0; k < 30 && pt.scrollWidth > pt.clientWidth + 1; k++) { f *= 0.95; pt.style.fontSize = `${f}px`; }
  }
  // Singer photos: as big as they can be with everyone fitting in rows
  const g = el.querySelector('.sing-grid');
  if (g) {
    const slide = g.parentElement, cs = getComputedStyle(slide);
    const H = slide.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) - (slide.querySelector('.cyc-head')?.offsetHeight || 0)
      - (slide.querySelector('.slide-foot')?.offsetHeight || 0) - parseFloat(getComputedStyle(g).marginTop) - 8;
    const n = g.children.length, W = g.clientWidth, GAP = 0.18;
    let best = { d: 0, cols: 1 };
    for (let cols = 1; cols <= n; cols++) {
      const rows = Math.ceil(n / cols);
      const d = Math.min(W / (cols + GAP * (cols - 1)), H / (rows + GAP * (rows - 1)), H * 0.6);
      if (d > best.d) best = { d, cols };
    }
    g.style.setProperty('--cols', best.cols);
    g.style.setProperty('--d', `${Math.floor(best.d)}px`);
    g.style.setProperty('--gap', `${Math.floor(best.d * GAP)}px`);
  }
}
if (SCREEN) addEventListener('resize', () => { if ($('screen').querySelector('.cycle-mode')) { fitCycle(); layoutSingers(); } });

function renderScreen() {
  const el = $('screen');
  if (!isOwner()) {
    setScene(el, `<div class="screen-inner preshow-mode"><main><div class="screen-center signin">
      <h1 class="screen-logo"><img src="img/voice-ubco-2027-logo.png" alt="The Voice UBCO 2027"></h1>
      <p class="lede">The big screen needs the host account.</p>
      ${user ? `<p class="muted">Signed in as ${esc(user.email)}.</p>` : '<button class="btn primary big-btn" id="screenSignIn">Host sign in</button>'}</div></main></div>`, 'signin|');
    return;
  }
  const cur = perfById(live.current);
  const phase = cur ? live.phase : 'preshow';
  const code = secret?.code || '';
  const finale = inFinale();
  const cyc = onCycle() ? cycleNow() : null;
  el._cycle = cyc?.id || '';
  // The check-in box tucks into the top corner (and steps aside for the results finale)
  const join = cyc ? (cyc.id === 'scan' ? '' : cycleJoin()) : onBetween() ? cycleJoin() : config.joinOpen && code && !finale && !onSingers() && !onPrizes() && !onJudges() ? `<aside class="join-box corner">
      <div class="qr">${qrSvg(joinUrl(code))}</div>
      <div><span class="k">Code</span><div class="code">${esc(code)}</div>
      ${rotating() ? '<div class="rotate-bar"><span data-rotate-bar></span></div>' : ''}</div>
    </aside>` : '';
  let main;
  if (finale) {
    main = finaleSlide();
  } else if (onBreak()) {
    const upNext = nextPerformer();
    main = `<div class="screen-center intermission">
      <h1 class="break-title"><img src="img/intermission-time.png?v=2" alt="Intermission time"></h1>
      <p class="break-sub">We'll resume the show <span data-resume>${resumeText()}</span>!</p>
      ${upNext ? `<div class="break-next"><span class="k">Up next</span>${avatar(upNext.id, upNext.name, 'next-pic')}<b>${esc(upNext.name)}</b></div>` : ''}
    </div>`;
  } else if (onSingers()) {
    main = singersSlide();
  } else if (onPrizes()) {
    main = prizesSlide();
  } else if (onJudges()) {
    main = judgesSlide();
  } else if (onBetween()) {
    // Same as the welcome slide, with who's next underneath
    const upNext = nextPerformer();
    main = `<div class="screen-center between"><p class="presents presents-logo"><img src="img/kc-logo-wide-red.png" alt="SUO Karaoke Club"><span>presents…</span></p><h1 class="screen-logo"><img src="img/voice-ubco-2027-logo.png" alt="The Voice UBCO 2027"></h1>
      ${upNext ? `<p class="lede next-up">Next up: <b>${esc(upNext.name)}</b></p>` : ''}</div>`;
  } else if (!cur) {
    main = cycleSlide(cyc.id);
  } else {
    main = singerSlide(cur, phase);
  }
  const slide = !!cur;
  const soundNote = soundReady ? '' : '<button class="sound-note" id="soundNote">🔇 Click to turn on sound</button>';
  const preshow = (!!cyc && cyc.id === 'welcome') || onBetween();
  const cycCls = cyc ? ` cycle-mode cyc-${cyc.id}${cyc.id === 'prizes' ? ' prizes-mode' : ''}` : '';
  const sceneKey = finale ? `finale-${live.step || 0}|` : cyc ? `pre-${cyc.id}|preshow` : `${onBreak() ? 'break' : onSingers() ? 'singers' : onPrizes() ? 'prizes' : onJudges() ? `judges-${live.step || 0}` : onBetween() ? `between-${nextPerformer()?.id || ''}` : cur?.id || 'pre'}|${phase}`;
  const after = () => { fitCycle(); fitSlide(); layoutSingers(); fitPrizes(); fitJudge(); tick(); startConfetti(); };
  const full = `${soundNote}<div class="screen-inner${cycCls}${slide ? ' slide-mode' : ''}${preshow ? ' preshow-mode' : ''}${finale ? ' finale-mode' : ''}${onSingers() ? ' singers-mode' : ''}${onPrizes() ? ' prizes-mode' : ''}${onJudges() ? ' judges-mode' : ''}">${cur ? '<header class="screen-top"><img class="brandmark-logo" src="img/voice-ubco-2027-logo-text-no-slant.png" alt="The Voice UBCO 2027"></header>' : ''}
    <main>${main}</main>${join}</div>`;
  // Only the check-in corner changed (a new code, someone checked in): swap just that, so the slide's own animations don't replay
  const rest = `${soundNote}|${cycCls}|${main}`;
  if (join && el._scene === sceneKey && el._rest === rest && el._join !== join && !el._exitTimer) {
    const box = el.querySelector('.screen-inner > .join-box');
    if (box) { box.outerHTML = join; el._join = join; el._html = full; fitCycle(); tick(); if (np) showNowPlaying(); return; }
  }
  el._rest = rest; el._join = join;
  setScene(el, full, sceneKey, after);
  if (np) showNowPlaying();
}
$('screen').addEventListener('click', (e) => { if (e.target.id === 'screenSignIn') signIn(); });

// ---------------------------------------------------------------- intermission sound (big screen only)
// Browsers only allow sound after someone clicks the page, so the screen asks for one click until it has had it.
const INTERMISSION_SRC = 'sounds/intermission-time.mp3?v=3';
const sound = new Audio(INTERMISSION_SRC);
sound.preload = 'auto';
let soundReady = false, lastSoundAt = undefined;
function unlockSound() {
  if (soundReady) return;
  sound.muted = true;
  sound.play().then(() => { sound.pause(); sound.currentTime = 0; sound.muted = false; soundReady = true; $('screen')._html = null; render(); })
    .catch(() => { sound.muted = false; });
}
if (SCREEN) for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, unlockSound);
// A judge's walk-on clip plays the moment they appear on the "Introducing your judges" slides
let lastWalkon;
function maybeWalkon() {
  if (!SCREEN || !isOwner()) return;
  const js = judgeList();
  for (const j of js) measureSrc(photo(`${j.id}-walkon`)); // load (and measure) them all well ahead of their reveal
  const i = onJudges() ? Math.min(live.step || 0, js.length) : 0, key = i ? js[i - 1].id : '';
  const first = lastWalkon === undefined;
  if (key === lastWalkon) return;
  lastWalkon = key;
  if (!key) { walkonPlayer.pause(); return; }
  if (first) return; // don't play when the screen opens partway through
  const clip = photo(`${key}-walkon`);
  if (!clip) { walkonPlayer.pause(); return; }
  walkonPlayer.src = clip; walkonPlayer.volume = volumeFor(`walkon:${key}`, clip); walkonPlayer.currentTime = 0; walkonPlayer.play().catch(() => {});
}
function maybePlaySound() {
  if (!SCREEN || !isOwner()) return;
  const at = live.soundAt?.toMillis?.() ?? null;
  const first = lastSoundAt === undefined;
  if (at === lastSoundAt) return;
  lastSoundAt = at;
  if (first || at == null || Date.now() - at > 15000) return; // don't replay an old one when the screen opens
  sound.volume = volumeFor('intermission', INTERMISSION_SRC);
  sound.currentTime = 0;
  sound.play().catch(() => {});
}

// ---------------------------------------------------------------- singers' backing tracks (big screen only)
// The host's Play / Pause / Restart / Stop go through voice/live.track; the screen plays the track of whoever is on stage,
// and stops it as soon as someone else is (or nobody is).
const trackPlayer = new Audio();
trackPlayer.preload = 'auto';
let lastTrackN;
function stageTrack() {
  const pid = live.current, d = pid && singerDetails[pid];
  return d && /^https?:\/\//i.test(d.trackLink || '') ? { pid, src: d.trackLink, name: d.trackName || '' } : null;
}
function maybeTrackCmd() {
  if (!SCREEN || !isOwner()) return;
  const t = live.track, tr = stageTrack();
  if (!tr || !t || t.pid !== tr.pid) {
    trackPlayer.pause();
    if (!tr && trackPlayer.getAttribute('src')) trackPlayer.removeAttribute('src');
    if (tr && trackPlayer.src !== tr.src) trackPlayer.src = tr.src; // load it ahead of Play
    lastTrackN = t?.n ?? null;
    return;
  }
  if (trackPlayer.src !== tr.src) trackPlayer.src = tr.src;
  trackPlayer.volume = volumeFor(`track:${tr.pid}`, tr.src);
  const first = lastTrackN === undefined;
  if (t.n === lastTrackN) return;
  lastTrackN = t.n;
  if (first && Date.now() - (t.at?.toMillis?.() ?? 0) > 15000) return; // don't replay an old command when the screen opens
  if (t.cmd === 'play') trackPlayer.play().catch(() => {});
  else if (t.cmd === 'pause') trackPlayer.pause();
  else if (t.cmd === 'restart') { trackPlayer.currentTime = 0; trackPlayer.play().catch(() => {}); }
  else if (t.cmd === 'stop') { trackPlayer.pause(); trackPlayer.currentTime = 0; }
}
// A slider moved in Audio balance: what's playing on the screen follows straight away
function applyVolumes() {
  if (!SCREEN) return;
  const tr = stageTrack();
  if (tr) trackPlayer.volume = volumeFor(`track:${tr.pid}`, tr.src);
  sound.volume = volumeFor('intermission', INTERMISSION_SRC);
}
// Host: the backing-track controls on the Live tab (only while a singer with an uploaded track is on stage)
function trackRow() {
  const tr = stageTrack();
  if (!tr) return '';
  const t = live.track?.pid === tr.pid ? live.track : null;
  const playing = t && (t.cmd === 'play' || t.cmd === 'restart');
  const state = !t || t.cmd === 'stop' ? 'Ready' : playing ? 'Playing on the big screen' : 'Paused';
  return `<div class="track-row"><span class="np-mini">🎵 Backing track${tr.name ? ` <span class="muted">${esc(tr.name)}</span>` : ''} · <b data-track-state>${state}</b></span>
    <span class="track-btns"><button class="btn sm${playing ? '' : ' primary'}" data-act="track" data-cmd="${playing ? 'pause' : 'play'}">${playing ? '⏸ Pause' : '▶ Play'}</button>
    <button class="btn sm" data-act="track" data-cmd="restart">⏮ Restart</button>
    <button class="btn sm ghost" data-act="track" data-cmd="stop">■ Stop</button></span></div>`;
}

// ---------------------------------------------------------------- now playing (big screen + tools/now-playing.py)
// The helper runs on the Mac that shows the big screen and plays the music. The screen asks it what the Music app is
// playing every second or so, shows a "Now playing" card only while a song is actually playing, and tells the host
// panel (which may be on a phone) through voice/live.music. The host's fade buttons go the other way through
// voice/live.musicCmd: the screen passes them on to the helper, which fades the Music app's volume.
const HELPER = params.get('helper') || 'http://127.0.0.1:47613';
const FADE_SECONDS = 3;
let np = null, npSent = '', npSentAt = 0, lastMusicAt, npBusy = false;
let npFadeInUntil = 0; // while a fade-in runs, the helper still reports the song as paused: show the card anyway
function showNowPlaying() {
  let el = $('nowPlaying');
  if (!el) {
    el = Object.assign(document.createElement('aside'), { id: 'nowPlaying', className: 'np' });
    document.body.append(el);
  }
  // Only on the title page, the intermission and the finale's thank-you slide: never over a singer, the singers slide or the results
  const steps = inFinale() ? finaleSteps() : null;
  const onThanks = !!steps && steps[Math.min(live.step || 0, steps.length - 1)] === 'thanks';
  const on = !!np?.playing && isOwner() && !live.current && !onSingers() && !onPrizes() && !onJudges() && (!inFinale() || onThanks);
  el.classList.toggle('on', on);
  // The big card on the welcome slide and between singers; a small strip on the other pre-show slides
  const cid = on && onCycle() ? cycleNow().id : '';
  el.classList.toggle('compact', !!cid && cid !== 'welcome');
  const fadingIn = Date.now() < npFadeInUntil;
  el.classList.toggle('fading', on && !!np?.fading && !fadingIn);
  el.classList.toggle('fading-in', on && fadingIn);
  document.body.classList.toggle('np-on', on);
  const id = np?.id ? `${np.id}|${np.title}|${np.art}` : '';
  if (id && el.dataset.id !== id) {
    el.dataset.id = id;
    if (!el.querySelector('.np-art-box')) el.innerHTML = '<div class="np-art-box"></div><div class="np-text"></div>';
    el.querySelector('.np-text').innerHTML = `<span class="np-k"><span class="eq" aria-hidden="true"><i></i><i></i><i></i><i></i></span>Now playing</span>
      <b class="np-line"><span class="np-scroll">${esc(np.title)}</span></b>${np.artist ? `<span class="np-line np-artist"><span class="np-scroll">${esc(np.artist)}</span></span>` : ''}`;
    npArt(el.querySelector('.np-art-box'), np.art ? `${HELPER}/art?id=${encodeURIComponent(np.id)}` : '');
  }
  npFit(el);
  npMarquee(el);
}
// A new album cover fades in over the old one, which is removed once it's covered
function npArt(box, src) {
  const key = src || 'none';
  const top = box.lastElementChild;
  if (top?.dataset.key === key) return;
  const art = src ? Object.assign(new Image(), { src, alt: '' }) : Object.assign(document.createElement('span'), { textContent: '♪' });
  art.className = 'np-art';
  art.dataset.key = key;
  box.append(art);
  const show = () => {
    if (!art.isConnected) return;
    if (!top) { art.classList.add('in', 'now'); return; } // first cover: no fade
    requestAnimationFrame(() => art.classList.add('in'));
    setTimeout(() => { while (art.isConnected && art.previousElementSibling) art.previousElementSibling.remove(); }, 1300);
  };
  if (src) art.decode().then(show, show); else show();
}
// The card is 1.3x its old size, shrunk step by step (down to 1x) while it would cover a logo, text or the QR code
const NP_BLOCKERS = '#screen img, #screen h1, #screen h2, #screen p, #screen .slide-follow, #screen .cd-foot, #screen .scan-steps, #screen .join-box, #screen .break-next, #screen .sound-note';
function npFit(el = $('nowPlaying')) {
  if (!el?.classList.contains('on')) return;
  el.classList.remove('blocked');
  const range = document.createRange();
  const rects = [];
  for (const b of document.querySelectorAll(NP_BLOCKERS)) {
    if (b.tagName === 'IMG' || b.classList.contains('join-box')) rects.push(b.getBoundingClientRect());
    else { range.selectNodeContents(b); rects.push(...range.getClientRects()); } // tight box around the words, not the full-width block
  }
  const hits = () => {
    const r = el.getBoundingClientRect();
    return rects.some((o) => o.width && o.height && o.left < r.right && o.right > r.left && o.top < r.bottom && o.bottom > r.top);
  };
  // The small strip doesn't shrink: it stays off a slide it would cover
  if (el.classList.contains('compact')) { el.classList.toggle('blocked', hits()); return; }
  let sz = 1.3;
  el.style.setProperty('--s', sz);
  while (sz > 1 && hits()) { sz = Math.max(1, +(sz - 0.05).toFixed(2)); el.style.setProperty('--s', sz); }
}
if (SCREEN) document.addEventListener('load', (e) => { if (e.target.tagName === 'IMG') npFit(); }, true); // logos change the layout as they load
// Text too long for the card slides left and back, like Apple Music
function npMarquee(el) {
  for (const line of el.querySelectorAll('.np-line')) {
    const inner = line.firstElementChild;
    const dist = Math.max(0, Math.ceil(inner.scrollWidth - line.clientWidth));
    if (String(dist) === line.dataset.dist) continue;
    line.dataset.dist = dist;
    line.classList.toggle('marq', dist > 2);
    line.style.setProperty('--dist', `${-dist}px`);
    line.style.setProperty('--dur', `${(6 + dist / 25).toFixed(1)}s`);
  }
}
addEventListener('resize', () => { const el = $('nowPlaying'); if (el) { npFit(el); npMarquee(el); } });
async function pollNowPlaying() {
  if (npBusy) return;
  npBusy = true;
  let next = null;
  try {
    const r = await fetch(`${HELPER}/now`, { cache: 'no-store' });
    if (r.ok) next = await r.json();
  } catch { /* helper not running */ }
  npBusy = false;
  if (Date.now() < npFadeInUntil) {
    if (next?.title && (next.fading || !next.playing)) next = { ...next, playing: true };
    else if (next?.playing) npFadeInUntil = 0; // the fade is done
  }
  np = next;
  showNowPlaying();
  // Let the host panel know, on changes plus a heartbeat (so it can tell when the screen is closed)
  const m = { helper: !!next, playing: !!next?.playing, fading: !!next?.fading, title: next?.title || '', artist: next?.artist || '', error: next?.error || '' };
  const key = JSON.stringify(m);
  if (key !== npSent || Date.now() - npSentAt > 30000) {
    npSent = key; npSentAt = Date.now();
    setLive({ music: { ...m, seen: fs.Timestamp.now() } });
  }
}
if (SCREEN) setInterval(() => { if (fs && isOwner()) pollNowPlaying(); }, 1200);
function maybeMusicCmd() {
  if (!SCREEN || !isOwner()) return;
  const c = live.musicCmd, at = c?.at?.toMillis?.() ?? null;
  const first = lastMusicAt === undefined;
  if (at === lastMusicAt) return;
  lastMusicAt = at;
  if (first || !c || Date.now() - at > 15000) return; // an old button press doesn't fire when the screen opens
  if (c.cmd === 'fade-in') { // the card fades in with the music, from the moment the button is pressed
    npFadeInUntil = Date.now() + (c.seconds || FADE_SECONDS) * 1000 + 4000;
    if (np?.title) { np = { ...np, playing: true }; showNowPlaying(); }
  }
  fetch(`${HELPER}/${c.cmd === 'fade-in' ? 'fade-in' : 'fade-out'}`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ seconds: c.seconds || FADE_SECONDS }) })
    .then(() => setTimeout(pollNowPlaying, 250)).catch(() => {});
}
// What the host panel knows about the music (null when the big screen isn't open or hasn't checked in lately)
function musicStatus() {
  const m = live.music, seen = m?.seen?.toMillis?.() ?? 0;
  return m && Date.now() - seen < 75000 ? m : null;
}

// ---------------------------------------------------------------- render + timer
// ---- When the show starts (Setup → The show). Before then, waiting screens and the big screen count down to it.
const showMs = () => config.showAt?.toMillis?.() ?? null;
const showStarted = () => !!live.current || (live.opened || []).length > 0;
const localInputValue = (ms) => (ms ? new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '');
const untilText = (ms) => L.untilText(ms, Date.now());
// "tonight", "tomorrow night", or "on Fri, Dec 18"
function showDayWord() {
  const ms = showMs();
  if (!ms) return 'tonight';
  const day = (t) => new Date(t).toDateString(), at = new Date(ms);
  if (day(ms) === day(Date.now())) return at.getHours() >= 17 ? 'tonight' : 'today';
  if (day(ms) === day(Date.now() + 86400000)) return at.getHours() >= 17 ? 'tomorrow night' : 'tomorrow';
  return `on ${at.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}`;
}
const showWhenText = () => { const ms = showMs(); return ms ? new Date(ms).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''; };
// The big line on a waiting screen before anyone has sung
function waitingHeadline(voted) {
  if (voted || showStarted()) return 'Next singer coming up';
  const ms = showMs();
  if (ms && ms > Date.now()) return `The show starts in <span class="show-cd" data-show-cd>${untilText(ms)}</span>`;
  if (ms) return 'The show will be starting shortly!';
  return "The show hasn't started yet";
}

// Score tiles: a label that doesn't fit on one line goes onto two smaller lines (same height)
function fitStatLabels() {
  for (const k of document.querySelectorAll('.stat .k')) {
    k.classList.remove('two');
    if (k.scrollWidth > k.clientWidth + 1) k.classList.add('two');
  }
}
addEventListener('resize', () => requestAnimationFrame(fitStatLabels));
function render() {
  document.body.classList.toggle('screen-mode', SCREEN);
  // The host's control page is the Live Dashboard; voters keep "Live Voting"
  const title = `The Voice UBCO 2027 | ${!SCREEN && isOwner() ? 'Live Dashboard' : 'Live Voting'}`;
  if (document.title !== title) document.title = title;
  if (SCREEN) {
    $('screen').hidden = false;
    document.querySelector('.wrap').hidden = true;
    return renderScreen();
  }
  const signedIn = !!user;
  const preview = isOwner() && formPreview;
  $('who').hidden = !signedIn;
  $('who').textContent = signedIn ? (isOwner() ? 'Host' : isJudge() ? 'Judge' : isSinger() ? 'Singer' : 'Audience') : '';
  renderViewAs();
  const vr = viewRole();
  if (vr) return renderPreview(vr);
  $('viewBanner').hidden = true;
  // Who's signed in: Google photo, name and email (same as the Family Feud page)
  $('me').hidden = !signedIn;
  const meKey = signedIn ? `${user.uid}|${user.photoURL}|${user.displayName}|${user.email}` : '';
  if ($('me')._key !== meKey) {
    $('me')._key = meKey;
    $('me').title = signedIn ? `Signed in as ${user.email || user.displayName || ''}` : '';
    $('me').innerHTML = signedIn ? `${user.photoURL ? `<img src="${esc(user.photoURL)}" alt="" referrerpolicy="no-referrer">` : ''}<span class="me-text"><b>${esc(user.displayName || user.email || 'Signed in')}</b>${user.displayName && user.email ? `<span>${esc(user.email)}</span>` : ''}</span>` : '';
  }
  showPageVersion();
  $('signOut').hidden = !signedIn;
  $('welcome').hidden = signedIn;
  $('host').hidden = !isOwner() || preview;
  $('judge').hidden = !isJudge();
  const singerRole = signedIn && isSinger();
  const audienceRole = signedIn && !isOwner() && !isJudge() && !singerRole && singerDoc !== undefined;
  const formOpen = singerRole && myDetails !== undefined && (!myDetails || editingDetails);
  // Before the host opens check-in, the audience just sees a countdown to the show
  const waiting = audienceRole && myJoin === null && !config.joinOpen;
  $('join').hidden = !(audienceRole && myJoin === null) || waiting;
  $('waitRoom').hidden = !waiting;
  if (waiting) setHtml($('waitRoom'), `<p class="eyebrow">The Voice UBCO 2027 🎤</p>
    <h2>${waitingHeadline(false)}</h2>
    ${showMs() && !showStarted() ? `<p class="show-when">📅 ${esc(showWhenText())}</p>` : ''}
    <p class="muted">Check-in opens at the show. Keep this page open: you'll check in here with the code on the big screen, then vote on every singer.</p>`);
  $('audience').hidden = !((audienceRole && myJoin) || (singerRole && myDetails && !editingDetails));
  $('singerForm').hidden = !(formOpen || preview);
  $('singerTabs').hidden = !(singerRole && myDetails && !preview);
  drawSingerNotes(singerRole && !!myDetails && !preview);
  for (const b of $('singerTabs').querySelectorAll('button[data-stab]')) {
    const on = (b.dataset.stab === 'details') === editingDetails;
    b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on));
  }
  if (preview) renderSingerForm();
  else if (isOwner()) renderHost();
  else if (isJudge()) renderJudge();
  else if (formOpen) renderSingerForm();
  else if ((audienceRole && myJoin) || (singerRole && myDetails)) renderAudienceStage();
  fitStatLabels();
}

// ---- host: "View as" picker and the preview it draws
function renderViewAs() {
  const sel = $('viewAs');
  sel.hidden = !isOwner();
  $('who').hidden = !user || isOwner();
  if (!isOwner()) return;
  // Drop a judge or singer who's been removed since
  if ((viewRole() === 'judge' && !judges().some((j) => j.email === viewId())) || (viewRole() === 'singer' && !perfById(viewId()))) viewAs = '';
  const opt = (v, label) => `<option value="${esc(v)}"${v === viewAs ? ' selected' : ''}>${esc(label)}</option>`;
  const html = `${opt('', 'Host')}${opt('audience', 'Audience')}
    ${judges().length ? `<optgroup label="Judge">${judges().map((j) => opt(`judge:${j.email}`, `Judge: ${j.name || j.email}`)).join('')}</optgroup>` : ''}
    ${performers().length ? `<optgroup label="Singer">${performers().map((p) => opt(`singer:${p.id}`, `Singer: ${p.name}`)).join('')}</optgroup>` : ''}`;
  if (sel._html !== html) { sel._html = html; sel.innerHTML = html; }
  sel.value = viewAs;
  fitViewAs();
}
// A <select> is as wide as its longest option; make it fit the one showing instead
function fitViewAs() {
  const sel = $('viewAs');
  const label = sel.selectedOptions[0]?.text || '';
  if (sel.hidden || sel._fit === label) return;
  const cs = getComputedStyle(sel);
  const ctx = (fitViewAs.c ||= document.createElement('canvas').getContext('2d'));
  ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth);
  sel.style.width = `${Math.ceil(ctx.measureText(label).width + pad + 2)}px`;
  sel._fit = label;
}
document.fonts?.ready.then(() => { $('viewAs')._fit = null; fitViewAs(); }); // measure again with the real font
$('viewAs').addEventListener('change', (e) => {
  viewAs = e.target.value;
  previewVotes = {}; previewScores = {}; pendingVote = null; dirtyScores.clear();
  $('judgeList')._sig = null;
  notice('');
  render();
  scrollTo(0, 0);
});
function renderPreview(vr) {
  const name = vr === 'judge' ? judgeName() : vr === 'singer' ? perfById(viewId())?.name : '';
  $('viewBanner').hidden = false;
  $('viewBanner').innerHTML = `<span>Viewing as <b>${esc(vr === 'audience' ? 'an audience member' : `${vr} ${name}`)}</b>. It follows the live show; votes and scores you try here aren't saved.</span> <button class="btn sm" type="button" id="viewBack">Back to host</button>`;
  $('welcome').hidden = true;
  $('host').hidden = true;
  $('join').hidden = true;
  $('singerForm').hidden = true;
  $('singerTabs').hidden = true;
  $('judge').hidden = vr !== 'judge';
  $('audience').hidden = vr === 'judge';
  if (vr === 'judge') renderJudge();
  else renderAudienceStage();
}
$('viewBanner').addEventListener('click', (e) => {
  if (e.target.id !== 'viewBack') return;
  $('viewAs').value = '';
  $('viewAs').dispatchEvent(new Event('change'));
});

// Render at most a few times a second while votes pour in
let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => { renderQueued = false; render(); }, 150);
}

// ---------------------------------------------------------------- rotating venue code (host)
const rotating = () => isOwner() && !!config.joinOpen && secret?.rotate !== false && !!secret?.code;
const rotateLeftMs = () => Math.max(0, (secret?.codeSetAt?.toMillis?.() ?? 0) + ROTATE_MS - Date.now());
let rotatingNow = false, rotateRetryAt = 0;
// Both the host page and the big screen may be open; a transaction makes sure only one of them changes the code.
async function rotateCode(force = false) {
  if (rotatingNow || (!force && Date.now() < rotateRetryAt)) return;
  rotatingNow = true;
  try {
    await fs.runTransaction(db, async (tx) => {
      const ref = fs.doc(db, 'voice', 'secret');
      const cur = (await tx.get(ref)).data() || {};
      const age = Date.now() - (cur.codeSetAt?.toMillis?.() ?? 0);
      if (!force && cur.code && age < ROTATE_MS - 500) return; // someone else just changed it
      const now = Date.now();
      tx.set(ref, {
        code: newCode(), codeSetAt: fs.Timestamp.fromMillis(now),
        prevCode: cur.code || '', prevUntil: fs.Timestamp.fromMillis(now + GRACE_MS),
      }, { merge: true });
    });
  } catch (err) { rotateRetryAt = Date.now() + 30000; fail("Couldn't change the code")(err); } // wait before trying again
  rotatingNow = false;
}

let closing = false;
function tick() {
  for (const el of document.querySelectorAll('[data-break-ends]')) { const t = breakEndsText(); if (el.textContent !== t) el.textContent = t; }
  if (live.phase === 'intermission') {
    const t = resumeText(), c = resumeClock();
    for (const el of document.querySelectorAll('[data-resume]')) if (el.textContent !== t) el.textContent = t;
    for (const el of document.querySelectorAll('[data-resume-clock]')) el.textContent = c;
  }
  if (rotating()) {
    const left = rotateLeftMs();
    for (const el of document.querySelectorAll('[data-rotate]')) el.textContent = `${Math.ceil(left / 1000)}s`;
    for (const el of document.querySelectorAll('[data-rotate-bar]')) el.style.width = `${(left / ROTATE_MS) * 100}%`;
    if (left === 0) rotateCode();
  }
  const t = countdownText();
  for (const el of document.querySelectorAll('[data-countdown]')) el.textContent = t;
  if (onCycle() && isOwner() && $('screen')._cycle !== cycleNow().id) scheduleRender();
  if (!SCREEN) syncSlideSeg();
  const sm = showMs(), cds = document.querySelectorAll('[data-show-cd]');
  if (sm && cds.length) {
    if (sm <= Date.now()) scheduleRender(); // "starting shortly"
    else for (const el of cds) el.textContent = untilText(sm);
  }
  if (live.phase === 'voting' && live.endsAt && secondsLeft() === 0) {
    // The host's control page closes voting when the timer runs out
    if (isOwner() && !SCREEN && !closing) { closing = true; closeVoting().finally(() => { closing = false; }); }
    for (const b of document.querySelectorAll('button[data-vote]')) b.disabled = true;
  }
}
setInterval(tick, 250);

// ---------------------------------------------------------------- sign-in + listeners
function signIn() {
  authApi.signInWithPopup(authObj, new authApi.GoogleAuthProvider()).catch((e) => {
    if (['auth/popup-blocked', 'auth/operation-not-supported-in-this-environment', 'auth/cancelled-popup-request'].includes(e.code)) {
      return authApi.signInWithRedirect(authObj, new authApi.GoogleAuthProvider());
    }
    if (e.code !== 'auth/popup-closed-by-user') notice(esc(e.message), 'err');
  });
}

let role = null;
function listenForRole() {
  const next = !user ? null : isOwner() ? 'owner' : isJudge() ? 'judge' : singerDoc === undefined ? 'pending' : isSinger() ? `singer:${singerDoc.pid}` : 'audience';
  if (next === role) return;
  role = next;
  stops.forEach((s) => s());
  stops = [];
  audience = []; votes = []; jscores = []; secret = null; myJoin = undefined; myVotes = {}; myScores = {};
  singerAccess = []; singerAccessLoaded = false; singerAccessErr = ''; singerDetails = {}; myDetails = undefined; editingDetails = false; notes = []; formHighlight = new Set();
  for (const k of Object.keys(myPhotos)) delete myPhotos[k];
  $('sform')._for = null;
  const on = (ref, fn, what) => stops.push(fs.onSnapshot(ref, fn, fail(`Couldn't load ${what}`)));
  if (role === 'owner') {
    on(fs.doc(db, 'voice', 'secret'), (s) => {
      secret = s.data() || null;
      // First time: make a venue code
      if (!secret?.code && !SCREEN) rotateCode(true);
      scheduleRender();
    }, 'the venue code');
    on(fs.collection(db, 'voiceAudience'), (s) => { audience = s.docs.map((d) => ({ id: d.id, ...d.data() })); scheduleRender(); }, 'the audience');
    on(fs.collection(db, 'voiceVotes'), (s) => { votes = s.docs.map((d) => d.data()); scheduleRender(); }, 'votes');
    on(fs.collection(db, 'voiceJudgeScores'), (s) => { jscores = s.docs.map((d) => d.data()); scheduleRender(); }, 'judge scores');
    stops.push(fs.onSnapshot(fs.collection(db, 'voiceSingerAccess'), (s) => {
      singerAccess = s.docs.map((d) => ({ email: d.id, ...d.data() }));
      singerAccessLoaded = true; singerAccessErr = '';
      // A draft started before the emails arrived: fill them in now, so saving doesn't drop them
      for (const p of draft?.performers || []) if (p.email === undefined) p.email = singerEmailFor(p.id);
      redrawSetup(); scheduleRender();
    }, (err) => { singerAccessErr = err.code || err.message; redrawSetup(); }));
    stops.push(fs.onSnapshot(fs.collection(db, 'voiceSingers'), (s) => {
      const before = singerDetails;
      singerDetails = Object.fromEntries(s.docs.map((d) => [d.id, d.data()]));
      if (syncDraft(before)) draftDirty = true;
      syncLineup(); maybeTrackCmd(); redrawSetup(); scheduleRender();
    }, () => {}));
    stops.push(fs.onSnapshot(fs.collection(db, 'voiceNotes'), (s) => {
      notes = s.docs.map((d) => ({ id: d.id, ...d.data() }));
      redrawSetup(); scheduleRender();
    }, () => {}));
    if (SCREEN) loadQr().then(() => { $('screen')._html = null; render(); });
  } else if (role === 'judge') {
    on(fs.query(fs.collection(db, 'voiceJudgeScores'), fs.where('uid', '==', user.uid)), (s) => {
      myScores = Object.fromEntries(s.docs.map((d) => [d.data().pid, d.data()]));
      scheduleRender();
    }, 'your scores');
  } else if (role?.startsWith('singer:')) {
    const pid = singerDoc.pid;
    on(fs.doc(db, 'voiceSingers', pid), (s) => { myDetails = s.exists() ? s.data() : null; scheduleRender(); }, 'your details');
    stops.push(fs.onSnapshot(fs.query(fs.collection(db, 'voiceNotes'), fs.where('pid', '==', pid)), (s) => {
      notes = s.docs.map((d) => ({ id: d.id, ...d.data() }));
      scheduleRender();
    }, () => {}));
    for (const n of [1, 2, 3]) on(fs.doc(db, 'voiceSingerPhotos', `${pid}-${n}`), (s) => { myPhotos[n] = s.data()?.data || ''; drawMyPhotos(); }, 'your photos');
    on(fs.query(fs.collection(db, 'voiceVotes'), fs.where('uid', '==', user.uid)), (s) => {
      myVotes = Object.fromEntries(s.docs.map((d) => [d.data().pid, d.data().score]));
      scheduleRender();
    }, 'your votes');
  } else if (role === 'audience') {
    on(fs.doc(db, 'voiceAudience', user.uid), (s) => {
      myJoin = s.exists() ? s.data() : null;
      if (myJoin === null) {
        $('joinName').value ||= localStorage.getItem('voice-name') || user.displayName || '';
        $('joinCode').value ||= (params.get('code') || '').toUpperCase();
      }
      scheduleRender();
    }, 'your check-in');
    on(fs.query(fs.collection(db, 'voiceVotes'), fs.where('uid', '==', user.uid)), (s) => {
      myVotes = Object.fromEntries(s.docs.map((d) => [d.data().pid, d.data().score]));
      scheduleRender();
    }, 'your votes');
  }
}

(async () => {
  const [{ initializeApp }, firestore, auth] = await Promise.all([
    import(`${SDK}/firebase-app.js`), import(`${SDK}/firebase-firestore.js`), import(`${SDK}/firebase-auth.js`)]);
  fs = firestore;
  authApi = auth;
  const app = initializeApp(firebaseConfig);
  fbApp = app;
  db = fs.getFirestore(app);
  authObj = auth.getAuth(app);
  // Local testing against the Firebase emulators: add ?emulator to the URL
  if (params.has('emulator')) {
    // Tests running side by side each have their own emulators: &fsPort= and &authPort= say which
    fs.connectFirestoreEmulator(db, '127.0.0.1', Number(params.get('fsPort')) || 8080);
    auth.connectAuthEmulator(authObj, `http://127.0.0.1:${Number(params.get('authPort')) || 9099}`, { disableWarnings: true });
    window.voiceTestSignIn = (email, password) => auth.signInWithEmailAndPassword(authObj, email, password);
    window.voiceTestAudio = () => ({ track: { src: trackPlayer.getAttribute('src') || '', paused: trackPlayer.paused, time: trackPlayer.currentTime, volume: trackPlayer.volume }, levels: Object.fromEntries([...levels].filter(([k]) => !k.startsWith('data:'))) });
  }

  fs.onSnapshot(fs.doc(db, 'voice', 'config'), (s) => { config = s.data() || {}; listenForRole(); maybeWalkon(); syncLineup(); applyVolumes(); scheduleRender(); }, fail("Couldn't load the show"));
  fs.onSnapshot(fs.doc(db, 'voice', 'live'), (s) => { live = s.data() || {}; pendingVote = null; maybePlaySound(); maybeWalkon(); maybeMusicCmd(); maybeTrackCmd(); scheduleRender(); }, fail("Couldn't load the stage"));

  auth.getRedirectResult(authObj).catch((e) => notice(esc(e.message), 'err'));
  $('signIn').onclick = signIn;
  $('signOut').onclick = () => { if (confirm('Sign out?')) auth.signOut(authObj); };
  auth.onAuthStateChanged(authObj, (u) => {
    user = u;
    notice('');
    hostStop?.(); hostStop = null; hostEmails = null; hostOk = false;
    // Is this person a singer the host added? (Anyone else is refused or finds nothing, which means "no".)
    singerStop?.(); singerStop = null; singerDoc = u && u.email ? undefined : null;
    if (u && u.email) singerStop = fs.onSnapshot(fs.doc(db, 'voiceSingerAccess', (u.email || '').toLowerCase()), (s) => {
      singerDoc = s.exists() ? s.data() : null; listenForRole(); render();
    }, () => { singerDoc = null; listenForRole(); render(); });
    // Is this person one of the extra hosts? Anyone else is refused the list, which simply means "no".
    if (u) hostStop = fs.onSnapshot(fs.doc(db, 'voice', 'hosts'), (s) => {
      hostEmails = s.data()?.emails || [];
      hostOk = !isMainHost() && hostEmails.includes(myEmail());
      listenForRole(); if (isOwner()) redrawSetup(); render();
    }, () => { hostEmails = null; hostOk = false; listenForRole(); render(); });
    listenForRole();
    render();
  });
})().catch((e) => notice(`Couldn't load: ${esc(e.message)}`, 'err'));
