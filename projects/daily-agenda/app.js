import { firebaseConfig, OWNER_UID, NOTIFY_URL } from './firebase-config.js';
import { agendaImage } from './agenda-image.js?v=5';

const SDK = 'https://www.gstatic.com/firebasejs/10.14.1';
const $ = (id) => document.getElementById(id);

let plan, done = new Set(), canEdit = false, filter = 'all';
// ?today: a simple read-only view of just the current day, for sharing (e.g. with Mom).
const AGENDA = new URLSearchParams(location.search).has('today');
const LIVE_URL = `${location.origin}${location.pathname}?today`;
let fb = null; // { db, ref, setDoc, updateDoc, deleteField }
let fbUser = null;
// Hidden items: plan.json carries them encrypted (plan.sealed). The key is in Firestore (private/agenda),
// readable only by the owner and the emails in config/access.trusted, so only they can decrypt them.
let agendaKey = null;

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const md = (s) => esc(s)
  .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
  .replace(/\*(.+?)\*/g, '<i>$1</i>')
  .replace(/`(.+?)`/g, '<code>$1</code>');
const at = (date, hm) => new Date(`${date}T${hm}:00`);
const fmtTime = (hm) => {
  const [h, m] = hm.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')}${h < 12 ? 'am' : 'pm'}`;
};
const fmtDay = (date) => at(date, '12:00').toLocaleDateString('en-CA', { weekday: 'short', month: 'short', day: 'numeric' });
const todayStr = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD
const color = (c) => (plan.courses[c] ? plan.courses[c].color : '#8E8E93');
const SHORT = { CORH: '200' };
const short = (c) => SHORT[c] || c;
const fmtLong = (date) => at(date, '12:00').toLocaleDateString('en-CA', { weekday: 'long', month: 'long', day: 'numeric' });
const plain = (s) => s.replace(/\*\*?|`/g, '');
const mins = (it) => (at(it.date, it.end) - at(it.date, it.start)) / 60000;
// Pomodoro block. Only these timers exist; every session in a block uses the same one.
// Never a longer session than planned. Fit as many whole sessions as the block holds (the time after the
// last session is its break); choose the timer that leaves the least spare time beyond that break, then
// the planned timer, then the most focus. Blocks shorter than 25 min run straight through.
const TIMERS = [[25, 5], [25, 10], [35, 10], [45, 15]];
function pomoPlan(it) {
  const m = (it.timer || '').match(/^(\d+)\/(\d+)$/);
  if (!m) return null;
  const cap = Number(m[1]), total = mins(it);
  let best = null;
  for (const [w, b] of TIMERS) {
    if (w > cap) continue;
    const n = Math.floor((total + b) / (w + b));
    if (n < 1) continue;
    const excess = Math.max(0, total - n * w - n * b);
    const planned = `${w}/${b}` === it.timer ? 0 : 1;
    const score = [excess, planned, -n * w];
    if (!best || cmp(score, best.score) < 0) best = { w, b, n, focus: n * w, score };
  }
  return best;
}
const cmp = (x, y) => { for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
const focusMins = (it) => {
  if (!it.timer) return 0;
  const p = pomoPlan(it);
  return p ? p.focus : mins(it); // straight through (or a block too short for any timer)
};
// plan.generated is Kelowna wall time ("2026-12-09 13:54") -> "December 9th, 2026 at 1:54 PM PST".
function fmtGenerated(g) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(g || '');
  if (!m) return g;
  const [, y, mo, d, h, mi] = m.map(Number);
  const month = new Date(y, mo - 1, 1).toLocaleDateString('en-US', { month: 'long' });
  const nth = d % 100 >= 11 && d % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[d % 10] || 'th');
  const zone = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Vancouver', timeZoneName: 'short' })
    .formatToParts(new Date(Date.UTC(y, mo - 1, d, h + 8, mi))).find((p) => p.type === 'timeZoneName')?.value || 'PT';
  return `${month} ${d}${nth}, ${y} at ${((h + 11) % 12) + 1}:${String(mi).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'} ${zone}`;
}
const fmtDur = (m) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60} min` : ''}`);

function notice(html) {
  const n = $('notice');
  n.hidden = !html;
  n.innerHTML = html || '';
  revealNotice(n, html);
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


function setState(text, live) {
  const s = $('syncState');
  s.textContent = text;
  s.classList.toggle('live', !!live);
}

// ---------------------------------------------------------------- rendering
// Courses still under way, in exam order (earliest final first), for the filter buttons.
function courseOrder() {
  const exams = [...plan.exams].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  const keys = [...new Set(exams.map((e) => e.course))].filter((k) => plan.courses[k]);
  for (const k of Object.keys(plan.courses)) if (!keys.includes(k)) keys.push(k);
  return { exams, courses: keys.filter((k) => !plan.courses[k].finished).map((k) => [k, plan.courses[k]]) };
}

function renderHeader() {
  const order = courseOrder();
  const opts = [['all', 'All', 'var(--text)', 'All'], ...order.courses.map(([k, c]) => [k, c.name, c.color, short(k)]), ['other', 'Other', 'var(--life)', 'Other']];
  $('filters').innerHTML = opts.map(([k, name, col, short]) =>
    `<button data-f="${k}" class="${filter === k ? 'on' : ''}" style="${filter === k ? `background:${col}` : ''}"><span class="full">${esc(name)}</span><span class="short">${esc(short)}</span></button>`).join('');
}

// Pomodoro chip: "35/10" -> 🍅 35 min | ☕ 10 min | ×sessions, with a bar split in proportion. Display only.
function pomoChip(it, col) {
  if (!it.timer) return '';
  const wall = mins(it);
  const plan = pomoPlan(it);
  if (!plan) {
    return `<span class="pomo" style="--c:${col}" title="${wall} min straight through, no breaks">
      <span class="pomo-txt">🍅 straight through</span></span>`;
  }
  const { w, b, n } = plan;
  return `<span class="pomo" style="--c:${col}" title="${w} min focus, ${b} min breaks, ${n} session${n > 1 ? 's' : ''}">
    <span class="pomo-txt">🍅 ${w}<small>min</small> <span class="pomo-sep"></span> ☕ ${b}<small>min</small>
      <span class="pomo-sep"></span> ×${n}</span>
    <span class="pomo-bar"><span style="flex:${w}"></span><span style="flex:${b}"></span></span></span>`;
}

// The day worth sharing: today, or the next planned day once today's last item is over.
function agendaDate() {
  const today = todayStr(), now = new Date();
  if (plan.items.some((i) => i.date === today && at(i.date, i.end) > now)) return today;
  if (untimedOn(today).length) return today;
  const next = [...new Set([...[...plan.items, ...(plan.untimed || [])].map((i) => i.date), ...plan.exams.map((e) => e.date)])].sort().find((d) => d > today);
  return next || today;
}
const dayWord = (date) => {
  const t = new Date(`${todayStr()}T12:00:00`);
  if (date === todayStr()) return 'Today';
  t.setDate(t.getDate() + 1);
  return date === t.toLocaleDateString('en-CA') ? 'Tomorrow' : '';
};

function renderDays() {
  const now = new Date(), today = todayStr();
  const only = AGENDA ? agendaDate() : null;
  const byDay = new Map();
  for (const it of plan.items) {
    if (only && it.date !== only) continue;
    const cat = it.course && plan.courses[it.course] ? it.course : 'other';
    if (filter !== 'all' && cat !== filter) continue;
    if (!byDay.has(it.date)) byDay.set(it.date, []);
    byDay.get(it.date).push(it);
  }
  const showUntimed = filter === 'all' || filter === 'other';
  if (showUntimed) for (const it of plan.untimed || []) if ((!only || it.date === only) && !byDay.has(it.date)) byDay.set(it.date, []);
  for (const e of plan.exams) if ((filter === 'all' || e.course === filter) && (!only || e.date === only)) if (!byDay.has(e.date)) byDay.set(e.date, []);

  const html = [...byDay.keys()].sort().map((date) => {
    const its = byDay.get(date);
    const exams = plan.exams.filter((e) => e.date === date && (filter === 'all' || e.course === filter));
    const focus = its.reduce((a, i) => a + focusMins(i), 0) / 60;
    const cls = ['day', date === today ? 'today' : '', date < today ? 'past' : ''].join(' ');
    const rows = its.map((it) => {
      const isNow = at(it.date, it.start) <= now && now < at(it.date, it.end);
      const isDone = done.has(it.id);
      const badge = it.course ? `<span class="badge" style="background:${color(it.course)}">${esc(short(it.course))}</span>` : '';
      const focus = it.timer ? `<span class="meta">⏰ ${fmtDur(focusMins(it))} focus</span>` : '';
      const pomo = pomoChip(it, it.course ? color(it.course) : '#8E8E93');
      const lock = it.hidden ? `<span class="lock" title="${it.locked ? 'Hidden' : 'Hidden: only you and trusted people see this'}">🔒</span>` : '';
      return `<label id="i-${it.id}" class="item ${it.course ? '' : 'life'} ${it.hidden ? 'hidden-item' : ''} ${isNow ? 'now' : ''} ${isDone ? 'done' : ''}">
        <input type="checkbox" data-id="${it.id}" ${isDone ? 'checked' : ''} ${canEdit ? '' : 'disabled'}>
        <span class="stripe" style="background:${it.course ? color(it.course) : 'var(--life)'}"></span>
        <span><span class="row1"><span class="time">${fmtTime(it.start)}–${fmtTime(it.end)}</span>${lock}${badge}
          <span class="title${it.locked ? ' locked' : ''}">${md(it.title)}</span>${focus}${pomo}</span>
          ${it.detail ? `<div class="detail">${md(it.detail)}</div>` : ''}</span>
      </label>`;
    }).join('');
    const tags = exams.map((e) => `<span class="examtag" style="background:${color(e.course)}">🎯 ${esc(e.title)} ${fmtTime(e.time)}</span>`).join('');
    return `<section class="${cls}" id="d-${date}"><h2>${fmtDay(date)} ${tags}
      ${focus ? `<span class="sub">~${Math.round(focus * 4) / 4}h focus</span>` : ''}</h2>${rows}${showUntimed ? untimedOn(date).map(untimedRow).join('') : ''}</section>`;
  }).join('');
  $('days').innerHTML = html;
}

// A day's items with no clock time (plan.untimed), listed after its timed blocks.
const untimedOn = (date) => (plan.untimed || []).filter((i) => i.date === date);
function untimedRow(it) {
  const isDone = done.has(it.id);
  return `<label id="i-${it.id}" class="item life ${isDone ? 'done' : ''}">
        <input type="checkbox" data-id="${it.id}" ${isDone ? 'checked' : ''} ${canEdit ? '' : 'disabled'}>
        <span class="stripe" style="background:var(--life)"></span>
        <span class="title">${md(it.title)}</span>
      </label>`;
}

// Keep --hdr equal to the sticky header's height, so scrolled-to items land just below it.
function trackHeader() {
  const h = document.querySelector('header');
  const set = () => document.documentElement.style.setProperty('--hdr', `${h.getBoundingClientRect().height}px`);
  set();
  new ResizeObserver(set).observe(h, { box: 'border-box' });
}

// Open at the earliest unchecked item from today on. If it's the first item of its day, start at the day heading.
function scrollToStart() {
  if (location.hash && document.querySelector(location.hash)) {
    document.querySelector(location.hash).scrollIntoView({ block: 'center' });
    return;
  }
  const item = document.querySelector('.day:not(.past) .item:not(.done)');
  const day = item && item.closest('.day');
  const t = item ? (day.querySelector('.item') === item ? day : item) : $(`d-${todayStr()}`);
  if (!t) return;
  // Land just below the sticky header, and below the day's sticky heading when jumping to an item.
  const hdr = document.querySelector('header').offsetHeight;
  const dayHead = t.classList.contains('item') ? t.closest('.day').querySelector('h2').offsetHeight : 0;
  scrollTo({ top: t.getBoundingClientRect().top + scrollY - hdr - dayHead - 8 });
}

function render() {
  renderHeader();
  renderDays();
}

// ---------------------------------------------------------------- share
function shareImage() {
  const date = agendaDate();
  const word = dayWord(date);
  return agendaImage({
    title: 'Daily Agenda',
    subtitle: `${word ? `${word} · ` : ''}${fmtLong(date)}`,
    exams: plan.exams.filter((e) => e.date === date).map((e) => ({ text: `🎯 ${e.title} · ${fmtTime(e.time)}`, color: color(e.course) })),
    // Owner only, so hidden items are included in full (they're decrypted once the owner is signed in).
    items: plan.items.filter((i) => i.date === date).map((it) => ({
      time: `${fmtTime(it.start)}–${fmtTime(it.end)}`,
      title: it.locked ? '🔒 Hidden' : plain(it.title),
      detail: it.locked ? '' : plain(it.detail || ''),
      badge: it.course ? short(it.course) : '',
      color: it.course ? color(it.course) : '#b9b9be',
      done: done.has(it.id),
      life: !it.course,
    })).concat(untimedOn(date).map((it) => ({
      time: '', title: plain(it.title), detail: '', badge: '', color: '#b9b9be', done: done.has(it.id), life: true,
    }))),
    footer: `Live version (updates as I go): ${LIVE_URL}`,
  });
}

// Synchronous until navigator.share, so iPhone Safari still counts it as part of the tap.
$('share').addEventListener('click', () => {
  if (!canEdit) return; // owner only
  const date = agendaDate();
  const blob = shareImage();
  const file = new File([blob], `agenda-${date}.png`, { type: 'image/png' });
  const text = `My agenda for ${fmtLong(date)}`; // no link: iMessage would turn it into a big preview card
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    navigator.share({ files: [file], text }).catch((e) => {
      if (e.name !== 'AbortError') notice(`Couldn't share: ${esc(e.message)}`);
    });
    return;
  }
  // Desktop browsers without a share sheet: copy the image, paste it into Messages.
  if (navigator.clipboard && window.ClipboardItem) {
    navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]).then(
      () => notice(`📋 Agenda image copied: paste it into Messages. Live link: <a href="${LIVE_URL}">${LIVE_URL}</a>`),
      () => download(file));
    return;
  }
  download(file);
});

function download(file) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  notice(`Agenda image downloaded. Live link: <a href="${LIVE_URL}">${LIVE_URL}</a>`);
}

// Pick up plan changes without a reload (the checkmarks are already live via Firestore).
async function refreshPlan() {
  try {
    const next = await (await fetch('plan.json', { cache: 'no-store' })).json();
    if (next.generated !== plan.generated) {
      plan = next;
      $('foot').textContent = `Agenda last modified on ${fmtGenerated(plan.generated)}.`;
      await unseal();
      render();
    }
  } catch { /* offline: keep what we have */ }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshPlan(); });

// ---------------------------------------------------------------- events
$('filters').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  filter = b.dataset.f;
  render();
});

$('days').addEventListener('change', async (e) => {
  const id = e.target.dataset.id;
  if (!id || !canEdit) return;
  const on = e.target.checked;
  on ? done.add(id) : done.delete(id);
  render();
  if (fb) {
    try {
      if (on) await fb.setDoc(fb.ref, { done: { [id]: true } }, { merge: true });
      else await fb.updateDoc(fb.ref, { [`done.${id}`]: fb.deleteField() });
    } catch (err) {
      on ? done.delete(id) : done.add(id);
      render();
      notice(`Couldn't save: ${esc(err.message)}`);
    }
  } else {
    localStorage.setItem('done', JSON.stringify([...done]));
  }
});

// ---------------------------------------------------------------- notifications (Home Screen app)
const swReady = 'serviceWorker' in navigator
  ? navigator.serviceWorker.register('sw.js').then(() => navigator.serviceWorker.ready).catch(() => null)
  : Promise.resolve(null);
const pushSupported = () => 'PushManager' in window && 'Notification' in window;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
const standalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;

async function currentSub() {
  const reg = await swReady;
  return reg && reg.pushManager ? reg.pushManager.getSubscription() : null;
}

async function updateNotifyButton() {
  const b = $('notify');
  b.hidden = !(NOTIFY_URL && canEdit);
  if (b.hidden) return;
  const sub = pushSupported() && Notification.permission === 'granted' ? await currentSub() : null;
  b.innerHTML = sub ? '🔔<span class="lbl"> Send test</span>' : '🔔<span class="lbl"> Turn on notifications</span>';
  b.title = sub ? 'Notifications are on. Tap to send a test.' : 'Turn on notifications';
  b.dataset.on = sub ? '1' : '';
}

function keyBytes(b64) {
  const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

async function api(path, body) {
  const idToken = await fbUser.getIdToken();
  const r = await fetch(`${NOTIFY_URL}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken, ...body }),
  });
  if (!r.ok) throw new Error(`${path} failed (${r.status})`);
  return r.json();
}

$('notify').addEventListener('click', async () => {
  try {
    if (!pushSupported()) {
      notice(isIOS && !standalone()
        ? 'To get notifications on iPhone: tap <b>Share → Add to Home Screen</b>, open <b>Daily Agenda</b> from your Home Screen, sign in, and tap this button there.'
        : 'This browser doesn\'t support push notifications.');
      return;
    }
    if ($('notify').dataset.on) {
      const r = await api('/test', {});
      if (!r.ok) throw new Error(`push service answered ${r.status.join(', ')}`);
      notice('Test notification sent. It should arrive in a few seconds.');
      return;
    }
    const perm = await Notification.requestPermission(); // must run straight from the tap on iPhone
    if (perm !== 'granted') {
      notice('Notifications are blocked. Turn them on in Settings → Notifications → Daily Agenda, then try again.');
      return;
    }
    const reg = await swReady;
    if (!reg?.pushManager) throw new Error('Service worker is not ready.');
    const { publicKey } = await (await fetch(`${NOTIFY_URL}/vapid`)).json();
    const sub = (await reg.pushManager.getSubscription())
      || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
    const r = await api('/subscribe', { subscription: sub.toJSON() });
    if (!r.ok) throw new Error(`push service answered ${r.status.join(', ')}`);
    notice('Notifications are on. You\'ll get one when each block starts (blocks you\'ve already checked off are skipped).');
  } catch (e) {
    notice(`Couldn't set up notifications: ${esc(e.message)}`);
  }
  updateNotifyButton();
});

// ---------------------------------------------------------------- phone menu (slide-in from the right)
function openMenu() {
  document.body.classList.add('menu-open');
  $('scrim').hidden = false;
  $('menuBtn').setAttribute('aria-expanded', 'true');
}
function closeMenu() {
  document.body.classList.remove('menu-open');
  $('scrim').hidden = true;
  $('menuBtn').setAttribute('aria-expanded', 'false');
}
$('menuBtn').addEventListener('click', openMenu);
$('menuClose').addEventListener('click', closeMenu);
$('scrim').addEventListener('click', closeMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
// Picking something in the menu closes it (Notifications stays open so its result is visible behind).
$('menu').addEventListener('click', (e) => { if (e.target.closest('#cal, #share, #settings, #signOut')) closeMenu(); });

// ---------------------------------------------------------------- hidden items
const fromB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function importKey(text) {
  return crypto.subtle.importKey('raw', fromB64u(text.trim()), 'AES-GCM', false, ['decrypt']);
}

// Merge the decrypted hidden items into plan.items (or drop them again when there's no key).
// Without the key, each hidden item still shows its time slot, as a locked placeholder.
const HIDDEN_TEXT = 'Hidden: Sign in with a trusted account to view';
async function unseal() {
  const shown = plan.items.filter((i) => !i.hidden);
  const extra = [];
  let opened = 0;
  for (const s of plan.sealed || []) {
    const meta = typeof s === 'string' ? null : s; // older plan.json: bare strings, no time slot
    let it = null;
    if (agendaKey) {
      try {
        const b = fromB64u(meta ? meta.data : s);
        const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12) }, agendaKey, b.slice(12));
        it = { ...JSON.parse(new TextDecoder().decode(pt)), hidden: true };
        opened++;
      } catch { /* wrong or old key */ }
    }
    if (!it && meta) {
      it = { id: meta.id, date: meta.date, start: meta.start, end: meta.end, course: '', title: HIDDEN_TEXT,
        detail: '', timer: '', focus: 0, study: false, hidden: true, locked: true };
    }
    if (it) extra.push(it);
  }
  plan.items = [...shown, ...extra].sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
  return opened;
}

// Owner-only panel: who counts as trusted, and the key for hidden items.
function renderAccess(trusted, keySet) {
  $('access').innerHTML = `
    <section class="set-sec">
      <h3>Trusted people</h3>
      <p class="hint">They see 🔒 hidden items after signing in with this Google account.</p>
      <ul class="people">${trusted.filter(Boolean).map((e) => `
        <li><span class="avatar">${esc((e[0] || '?').toUpperCase())}</span><span class="email">${esc(e)}</span>
          <button class="link" data-rm="${esc(e)}">Remove</button></li>`).join('') || '<li class="empty">No one yet.</li>'}
      </ul>
      <form id="addTrusted" class="add"><input type="email" required placeholder="Add a Google email"><button class="primary">Add</button></form>
    </section>
    <section class="set-sec">
      <h3>Encryption key</h3>
      ${keySet ? '<p class="ok">✓ Key is set</p>'
        : `<p class="hint">Paste the key from <code>exams/scripts/agenda.key</code>.</p>
           <form id="setKey" class="add"><input required placeholder="Key"><button class="primary">Save</button></form>`}
    </section>
    <p class="set-foot">Choose what's hidden in the <code>HIDDEN</code> list in <code>plan.py</code>.</p>`;
}

async function startAccess(fs, db) {
  const accessRef = fs.doc(db, 'config', 'access');
  const keyRef = fs.doc(db, 'private', 'agenda');
  let trusted = [], keySet = false;
  const unsubs = [
    fs.onSnapshot(accessRef, (s) => { trusted = (s.data() || {}).trusted || []; renderAccess(trusted, keySet); },
      (e) => notice(`Couldn't load trusted list: ${esc(e.code)}`)),
    fs.onSnapshot(keyRef, (s) => { keySet = !!(s.data() || {}).key; renderAccess(trusted, keySet); }, () => {}),
  ];
  $('access').onclick = async (e) => {
    const rm = e.target.dataset.rm;
    if (!rm) return;
    try { await fs.setDoc(accessRef, { trusted: trusted.filter((x) => x !== rm) }); }
    catch (err) { notice(`Couldn't save: ${esc(err.message)}`); }
  };
  $('access').onsubmit = async (e) => {
    e.preventDefault();
    const input = e.target.querySelector('input');
    try {
      if (e.target.id === 'addTrusted') {
        const email = input.value.trim().toLowerCase();
        if (!trusted.includes(email)) await fs.setDoc(accessRef, { trusted: [...trusted, email] });
      } else {
        agendaKey = await importKey(input.value); // throws if it isn't a valid key
        await fs.setDoc(keyRef, { key: input.value.trim() });
        if (!(await unseal()) && (plan.sealed || []).length) notice('Saved, but that key doesn\'t open the hidden items. Check you copied all of it.');
        render();
      }
      input.value = '';
    } catch (err) {
      on ? done.delete(id) : done.add(id);
      render();
      notice(`Couldn't save: ${esc(err.message)}`);
    }
  };
  // Settings is owner-only: the button appears only after the owner signs in (and the rules enforce it anyway).
  const dlg = $('settingsDlg');
  $('settings').hidden = false;
  $('settings').onclick = () => dlg.showModal();
  $('closeSettings').onclick = () => dlg.close();
  dlg.onclick = (e) => { if (e.target === dlg) dlg.close(); }; // click outside the box
  return () => { unsubs.forEach((u) => u()); $('settings').hidden = true; if (dlg.open) dlg.close(); };
}

// ---------------------------------------------------------------- startup
async function startLocal(seed) {
  const saved = localStorage.getItem('done');
  done = new Set(saved ? JSON.parse(saved) : seed);
  canEdit = true;
  setState('Saved in this browser only');
  notice('Sync isn\'t set up yet, so checkmarks are saved in this browser only. See <code>SETUP.md</code> to turn on live sync.');
  render();
}

async function startFirebase(seed) {
  const [{ initializeApp }, fs, auth] = await Promise.all([
    import(`${SDK}/firebase-app.js`), import(`${SDK}/firebase-firestore.js`), import(`${SDK}/firebase-auth.js`)]);
  const app = initializeApp(firebaseConfig);
  const db = fs.getFirestore(app);
  const ref = fs.doc(db, 'plans', 'main');
  fb = { ref, setDoc: fs.setDoc, updateDoc: fs.updateDoc, deleteField: fs.deleteField };
  const a = auth.getAuth(app);
  let exists = true;
  let synced;
  const firstSync = new Promise((r) => { synced = r; });

  fs.onSnapshot(ref, (snap) => {
    exists = snap.exists();
    done = new Set(Object.keys((snap.data() || {}).done || {}));
    setState('Live', true);
    render();
    synced();
  }, (err) => { setState(`Sync error: ${err.code}`); synced(); });

  auth.getRedirectResult(a).catch((e) => notice(esc(e.message)));
  $('signIn').onclick = () => auth.signInWithPopup(a, new auth.GoogleAuthProvider()).catch((e) => {
    // Home Screen apps on iPhone may block popups; fall back to a full-page redirect.
    if (['auth/popup-blocked', 'auth/operation-not-supported-in-this-environment', 'auth/cancelled-popup-request'].includes(e.code)) {
      return auth.signInWithRedirect(a, new auth.GoogleAuthProvider());
    }
    notice(esc(e.message));
  });
  $('signOut').onclick = () => { if (confirm('Are you sure you want to sign out?')) auth.signOut(a); };

  let stopAccess = null, authSeq = 0;
  auth.onAuthStateChanged(a, async (user) => {
    const seq = ++authSeq;
    $('signIn').hidden = !!user;
    $('signOut').hidden = !user;
    // Calendar and Share only for signed-in people; notifications only for the owner (updateNotifyButton).
    $('cal').hidden = !user;
    $('share').hidden = !(user && user.uid === OWNER_UID); // sharing a day is owner-only
    $('menuBtn').hidden = !user; // phones: signed-in buttons live in the slide-in menu
    if (!user) closeMenu();
    fbUser = user;
    canEdit = !!user && user.uid === OWNER_UID;
    updateNotifyButton();

    // Hidden items: the key read succeeds only for the owner and trusted accounts (Firestore rules).
    agendaKey = null;
    if (stopAccess) { stopAccess(); stopAccess = null; }
    let trusted = false;
    if (user) {
      try {
        const k = (await fs.getDoc(fs.doc(db, 'private', 'agenda'))).data();
        if (seq !== authSeq) return;
        if (k && k.key) agendaKey = await importKey(k.key);
        trusted = !canEdit;
      } catch { /* permission-denied: not trusted */ }
    }
    await unseal();
    if (seq !== authSeq) return;
    if (canEdit) stopAccess = await startAccess(fs, db);
    if (seq !== authSeq) { if (stopAccess) { stopAccess(); stopAccess = null; } return; }

    if (user && !OWNER_UID) {
      notice(`Signed in. Your user ID is <code>${esc(user.uid)}</code>: put it in <code>firebase-config.js</code> (OWNER_UID) and in the Firestore rules.`);
    } else if (user && trusted) {
      notice('Signed in as a trusted viewer: you can see 🔒 hidden items too.');
    } else if (user && !canEdit) {
      notice('This account can view the plan but not edit it.');
    } else notice('');
    await firstSync;
    if (seq !== authSeq) return;
    if (canEdit && !exists && seed.length) {
      await fs.setDoc(ref, { done: Object.fromEntries(seed.map((id) => [id, true])) }, { merge: true });
    }
    render();
  });
  // Resolves once checkmarks have loaded (or after 4s), so the first scroll knows what's done.
  return Promise.race([firstSync, new Promise((r) => setTimeout(r, 4000))]);
}

(async () => {
  if (AGENDA) document.body.classList.add('agenda');
  plan = await (await fetch('plan.json', { cache: 'no-store' })).json();
  const seed = await fetch('done.json', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : [])).catch(() => []);
  $('foot').textContent = `Agenda last modified on ${fmtGenerated(plan.generated)}.`;
  await unseal(); // placeholders for hidden items until someone trusted signs in
  render();
  if (firebaseConfig) await startFirebase(seed);
  else await startLocal(seed);
  trackHeader();
  scrollToStart();
  setInterval(renderDays, 60000);
  setInterval(refreshPlan, 5 * 60000);
})().catch((e) => {
  setState('Error');
  notice(`Couldn't load the plan: ${esc(e.message)}`);
});
