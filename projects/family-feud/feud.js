// Christmas Family Feud Survey.
// Firestore:
//   feud/config     { open, questions: [{ id, text }], limit: { n, per: 'total' | 'question' }, full: [qid] }
//                                                                       public read, owner write
//   feud/approved   { answers: {qid: [canonical]}, aliases: {qid: {key: canonical}}, rejected: {qid: [key]} }
//                                                                       public read (autofill), owner write
//   feudResponses/* { groups: [groupId], answers: {qid: text}, createdAt, editedAt? }  anonymous; anyone creates. Whoever
//                   sent one can open it again by its id (kept on their device) and change it while the survey is open;
//                   only the owner can list, read every response or delete one
// Answers are tallied at read time, so approving or merging later regroups every past response.
import { firebaseConfig, OWNER_UID } from '../daily-agenda/firebase-config.js';
import { isQuotaError, quotaMessage } from '../quota.js?v=2';
import { moveItem, limitStatus } from './feud-logic.js?v=1';

const SDK = 'https://www.gstatic.com/firebasejs/10.14.1';
// Local testing against the Firebase emulators: add ?emulator to the URL (no emails are sent then)
const EMULATOR = new URLSearchParams(location.search).has('emulator');
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// "The Grinch!" and "grinch" count as the same answer.
const norm = (s) => String(s || '').toLowerCase().trim().replace(/\s+/g, ' ').replace(/[.!?,]+$/, '').replace(/^(a|an|the) /, '');
const titleCase = (s) => s.trim().replace(/\s+/g, ' ').replace(/(^|\s)\S/g, (c) => c.toUpperCase());

const SUGGESTED = [
  'Name something people leave out for Santa.',
  'Name a Christmas movie everyone has seen.',
  'Name something you put on top of a Christmas tree.',
  'Name a food you\'d find at Christmas dinner.',
  'Name one of Santa\'s reindeer.',
  'Name a Christmas song everyone knows.',
  'Name something people do on Christmas morning.',
  'Name a gift nobody really wants.',
];

let fs, db, isOwner = false;
let config = null; // feud/config
let approved = { answers: {}, aliases: {}, rejected: {} };
let allResponses = []; // owner only, every response as saved
let responses = [];    // the same with answers past the response limit left out (see capResponses)
let stopResponses = null;
let tab = ['review', 'results', 'setup'].includes(localStorage.getItem('feud-tab')) ? localStorage.getItem('feud-tab') : 'review'; // remembered across reloads
let resultsFilter = ''; // '' = everyone, else a GROUPS id
// Export for famf.app: how many top answers each question gets (4 to 8, default 6), and which go in the final round
let exportTop = JSON.parse(localStorage.getItem('feud-export-tops') || '{}');
const topFor = (qid) => exportTop[qid] || 6;
const saveExport = () => { localStorage.setItem('feud-export-tops', JSON.stringify(exportTop)); localStorage.setItem('feud-export-final', JSON.stringify([...finalQs])); };
let finalQs = new Set(JSON.parse(localStorage.getItem('feud-export-final') || '[]'));

// The "which of these describe you" checkboxes at the top of the survey.
const GROUPS = { student: 'Students', 'not-student': 'Not students', friend: "Brady's friends" };

function notice(html) {
  if (isQuotaError(html)) { html = esc(quotaMessage()); watchQuota(); }
  $('notice').hidden = !html;
  $('notice').innerHTML = html || '';
  revealNotice($('notice'), html);
}
// After a limit error, check once a minute whether Firebase answers again, then offer a reload (the page's live connections stopped at the error)
let quotaWatch = 0;
function watchQuota() {
  if (quotaWatch || !fs || !db) return;
  quotaWatch = setInterval(async () => {
    try { await fs.getDocFromServer(fs.doc(db, 'feud', 'config')); } catch (err) { return; }
    clearInterval(quotaWatch); quotaWatch = 0;
    notice('Firebase is working again. <button class="btn sm" id="quotaReload">Reload</button> to reconnect.');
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


const questions = () => (config && config.questions) || [];
const approvedFor = (qid) => approved.answers?.[qid] || [];

// Which approved answer a raw response counts as: a string, null (rejected), or undefined (still pending).
function canonicalFor(qid, raw) {
  const k = norm(raw);
  if (!k) return null;
  const hit = approvedFor(qid).find((a) => norm(a) === k);
  if (hit) return hit;
  const alias = approved.aliases?.[qid]?.[k];
  if (alias && approvedFor(qid).includes(alias)) return alias;
  if ((approved.rejected?.[qid] || []).includes(k)) return null;
  return undefined;
}

// ---------------------------------------------------------------- public survey
// Answers in progress are kept in this browser, so a reload doesn't lose them. Cleared once submitted.
const DRAFT_KEY = 'feud-draft';
// Web3Forms emails Brady when a response comes in. This key is public by design: it can only send mail to him.
const NOTIFY_KEY = 'ea8cdc97-08e4-4901-82ea-15febb297aac';
function notifyNewResponse() {
  if (EMULATOR) return;
  // Just a heads-up, no answers included. Fire and forget: a failure here never affects the person submitting.
  fetch('https://api.web3forms.com/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      access_key: NOTIFY_KEY,
      subject: 'New Christmas Family Feud survey response',
      from_name: 'Brady Bracken website',
      message: 'Someone just submitted the Christmas Family Feud survey. Open the survey page and sign in to review it: https://bradyb2005.github.io/brady-website/projects/family-feud/',
    }),
  }).catch(() => {});
}
function loadDraft() {
  try { return JSON.parse(localStorage.getItem(DRAFT_KEY)) || {}; } catch { return {}; }
}
function saveDraft() {
  if (editing) return; // changing a sent response: nothing to keep as a draft
  const answers = {};
  for (const i of document.querySelectorAll('#questions input')) if (i.value) answers[i.name] = i.value;
  const groups = [...document.querySelectorAll('input[name="group"]:checked')].map((c) => c.value);
  // Keep answers to questions that aren't showing right now (e.g. the list is still loading)
  const draft = { groups, answers: { ...loadDraft().answers, ...answers } };
  for (const i of document.querySelectorAll('#questions input')) if (!i.value) delete draft.answers[i.name];
  if (!groups.length && !Object.keys(draft.answers).length) localStorage.removeItem(DRAFT_KEY);
  else localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
}
$('form').addEventListener('input', saveDraft);
$('form').addEventListener('change', saveDraft);
{
  const groups = loadDraft().groups || [];
  for (const c of document.querySelectorAll('input[name="group"]')) c.checked = groups.includes(c.value);
}

// Suggestions: a dropdown that opens out of the answer box, filtered as you type.
let acActive = -1;
function suggestionsFor(input) {
  const typed = norm(input.value);
  const all = approvedFor(input.name);
  if (!typed) return []; // nothing until they start typing
  const starts = all.filter((a) => norm(a).startsWith(typed) && norm(a) !== typed);
  const has = all.filter((a) => !norm(a).startsWith(typed) && norm(a).includes(typed));
  return [...starts, ...has].slice(0, 8);
}
function closeSuggestions(input) {
  const list = input.parentElement.querySelector('.ac-list');
  list.hidden = true;
  input.setAttribute('aria-expanded', 'false');
  input.removeAttribute('aria-activedescendant');
  acActive = -1;
}
function openSuggestions(input) {
  const list = input.parentElement.querySelector('.ac-list');
  const items = suggestionsFor(input);
  acActive = -1;
  input.removeAttribute('aria-activedescendant');
  if (!items.length) return closeSuggestions(input);
  const typed = input.value.trim();
  list.innerHTML = items.map((a, k) => {
    // Bold the part that matches what's been typed
    const at = typed ? a.toLowerCase().indexOf(typed.toLowerCase()) : -1;
    const label = at < 0 ? esc(a) : esc(a.slice(0, at)) + '<b>' + esc(a.slice(at, at + typed.length)) + '</b>' + esc(a.slice(at + typed.length));
    return `<li role="option" id="${list.id}-${k}" data-value="${esc(a)}"><span>${label}</span></li>`;
  }).join('');
  list.hidden = false;
  input.setAttribute('aria-expanded', 'true');
}
function highlight(input, k) {
  const opts = [...input.parentElement.querySelectorAll('.ac-list li')];
  if (!opts.length) return;
  acActive = (k + opts.length) % opts.length;
  opts.forEach((o, n) => o.classList.toggle('on', n === acActive));
  input.setAttribute('aria-activedescendant', opts[acActive].id);
  opts[acActive].scrollIntoView({ block: 'nearest' });
}
function choose(input, value) {
  input.value = value;
  closeSuggestions(input);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
$('questions').addEventListener('input', (e) => { if (e.target.matches('.ac input') && e.isTrusted) openSuggestions(e.target); });
$('questions').addEventListener('focusout', (e) => { if (e.target.matches('.ac input')) closeSuggestions(e.target); });
$('questions').addEventListener('mousedown', (e) => {
  const li = e.target.closest('.ac-list li');
  if (!li) return;
  e.preventDefault(); // keep focus in the box
  choose(li.closest('.ac').querySelector('input'), li.dataset.value);
});
$('questions').addEventListener('keydown', (e) => {
  const input = e.target;
  if (!input.matches('.ac input')) return;
  const open = !input.parentElement.querySelector('.ac-list').hidden;
  if (e.key === 'ArrowDown') { e.preventDefault(); if (!open) openSuggestions(input); highlight(input, acActive + 1); }
  else if (e.key === 'ArrowUp' && open) { e.preventDefault(); highlight(input, acActive - 1); }
  else if (e.key === 'Enter' && open && acActive >= 0) {
    e.preventDefault();
    choose(input, input.parentElement.querySelectorAll('.ac-list li')[acActive].dataset.value);
  } else if (e.key === 'Escape' && open) { e.preventDefault(); closeSuggestions(input); }
});
// Enter never sends the survey (only the Submit button does): it moves on to the next answer instead
$('form').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.defaultPrevented || e.isComposing || !e.target.matches('input')) return;
  e.preventDefault();
  const boxes = [...$('form').querySelectorAll('input:not([type=hidden]):not([disabled])')];
  const next = boxes[boxes.indexOf(e.target) + 1];
  if (e.target.matches('.ac input')) closeSuggestions(e.target);
  next?.focus();
});

// ---------------------------------------------------------------- one response per device
// Each browser gets a random id, kept in localStorage, a cookie and IndexedDB, so clearing one of them doesn't reset it.
// A response is saved under that id, and only the organizer can overwrite one, so a second response from the same
// browser is refused by the database itself. The id also ends in a fingerprint of the device (screen, timezone,
// browser and so on).
const DEVICE_KEY = 'feud-device';
const cookieGet = (k) => document.cookie.split('; ').find((c) => c.startsWith(`${k}=`))?.slice(k.length + 1) || '';
const cookieSet = (k, v) => { document.cookie = `${k}=${v}; max-age=${60 * 60 * 24 * 400}; path=/; SameSite=Lax`; };
function idb(mode, fn) {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open('feud', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        try {
          const db = req.result, tx = db.transaction('kv', mode), st = tx.objectStore('kv'), out = fn(st);
          tx.oncomplete = () => { db.close(); resolve(out?.result ?? null); };
          tx.onerror = () => { db.close(); resolve(null); };
        } catch { req.result?.close(); resolve(null); }
      };
    } catch { resolve(null); }
  });
}
// Stored as "<random id>|<1 once submitted>"
let device = { id: '', done: false };
// The id of the response this browser sent, so it can be opened again to change it (older responses are found by
// device id and fingerprint instead). editing = { id, answers, groups } while someone is changing theirs.
const RESPONSE_KEY = 'feud-response-id';
let editing = null;
async function loadDevice() {
  const vals = [localStorage.getItem(DEVICE_KEY), cookieGet(DEVICE_KEY), await idb('readonly', (st) => st.get(DEVICE_KEY))].filter(Boolean);
  const id = vals.map((v) => String(v).split('|')[0]).find((v) => /^[a-z0-9]{16}$/.test(v));
  device = { id: id || [...crypto.getRandomValues(new Uint8Array(16))].map((b) => 'abcdefghijklmnopqrstuvwxyz234567'[b & 31]).join(''),
    done: vals.some((v) => String(v).endsWith('|1')) || localStorage.getItem('feud-submitted') === '1' };
  await saveDevice();
}
async function saveDevice() {
  const v = `${device.id}|${device.done ? 1 : 0}`;
  try { localStorage.setItem(DEVICE_KEY, v); } catch { /* storage full or blocked */ }
  cookieSet(DEVICE_KEY, v);
  await idb('readwrite', (st) => st.put(v, DEVICE_KEY));
}
// A short hash of things that stay the same across browsers' private windows on one device
async function fingerprint() {
  let canvas = '';
  try {
    const c = document.createElement('canvas'); c.width = 220; c.height = 40;
    const g = c.getContext('2d'); g.textBaseline = 'top'; g.font = '16px Arial'; g.fillStyle = '#c33'; g.fillRect(2, 2, 60, 20);
    g.fillStyle = '#123'; g.fillText('Ho ho ho! 🎄 Feud 2026', 4, 12); canvas = c.toDataURL();
  } catch { /* no canvas */ }
  const parts = [screen.width, screen.height, devicePixelRatio, screen.colorDepth, Intl.DateTimeFormat().resolvedOptions().timeZone,
    navigator.languages?.join(','), navigator.hardwareConcurrency, navigator.deviceMemory, navigator.maxTouchPoints, navigator.platform, canvas].join('|');
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts));
  return [...new Uint8Array(h)].slice(0, 6).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Questions still taking answers: with a response limit, the organizer's page lists the ones that are full
const openQuestions = () => questions().filter((q) => !(config?.full || []).includes(q.id));
function renderSurvey() {
  const open = config && config.open && openQuestions().length;
  const done = device.done && !editing;
  $('survey').hidden = !open || done;
  $('thanks').hidden = !open || !done;
  $('submit').textContent = editing ? 'Save changes' : 'Submit answers 🎁';
  $('cancelEdit').hidden = !editing;
  $('surveyHint').textContent = editing ? 'Change any answer, or clear one to remove it.' : 'You can skip any question.';
  $('closed').hidden = !!open;
  // Closed after reaching its response limit: say it's over rather than "check back soon"
  const filled = config && questions().length && (config.limit?.n > 0) && (!config.open || !openQuestions().length);
  $('closedTitle').textContent = filled ? 'The survey has closed.' : "The survey isn't open right now.";
  $('closedSub').textContent = filled ? 'It has all the answers it needs. Thanks for stopping by!' : 'Check back soon.';
  if (!open || done) return;
  // Keep what people have typed when the approved list updates underneath them.
  const typed = Object.fromEntries([...document.querySelectorAll('#questions input')].map((i) => [i.name, i.value]));
  const saved = loadDraft().answers || {};
  const focused = document.activeElement?.closest?.('#questions') ? document.activeElement : null;
  const caret = focused ? [focused.id, focused.selectionStart, focused.selectionEnd] : null;
  // While changing a response, also show questions they answered that have since filled up
  const shown = editing ? questions().filter((q) => openQuestions().includes(q) || editing.answers[q.id]) : openQuestions();
  $('questions').innerHTML = shown.map((q) => `
    <li class="q">
      <label for="q-${esc(q.id)}">${esc(q.text)}</label>
      ${q.note ? `<p class="q-note" id="note-${esc(q.id)}">${esc(q.note)}</p>` : ''}
      <div class="ac">
        <input id="q-${esc(q.id)}" name="${esc(q.id)}" maxlength="80" placeholder="Type your answer" autocomplete="off"${q.note ? ` aria-describedby="note-${esc(q.id)}"` : ''}
          role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="ac-${esc(q.id)}"
          value="${esc((q.id in typed ? typed[q.id] : editing ? editing.answers[q.id] : saved[q.id]) || '')}">
        <ul class="ac-list" id="ac-${esc(q.id)}" role="listbox" hidden></ul>
      </div>
    </li>`).join('');
  if (caret) { const el = $(caret[0]); if (el) { el.focus(); el.setSelectionRange(caret[1], caret[2]); openSuggestions(el); } }
}

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const answers = {};
  for (const i of document.querySelectorAll('#questions input')) {
    const v = i.value.trim().replace(/\s+/g, ' ').slice(0, 80);
    if (v) answers[i.name] = v;
  }
  if (!Object.keys(answers).length) return notice('Answer at least one question first.');
  const btn = $('submit');
  btn.disabled = true;
  try {
    const ticked = [...document.querySelectorAll('input[name="group"]:checked')].map((c) => c.value).filter((g) => g in GROUPS);
    const groups = ticked.length ? ticked : ['not-student']; // nothing ticked counts as "Not a student"
    if (editing) {
      await fs.updateDoc(fs.doc(db, 'feudResponses', editing.id), { groups, answers, editedAt: fs.serverTimestamp() });
      endEdit();
      notice('Your answers are updated. Thanks!');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    const ref = fs.doc(db, 'feudResponses', `${device.id}-${await fingerprint()}`);
    try {
      await fs.setDoc(ref, { groups, answers, createdAt: fs.serverTimestamp() });
    } catch (err) {
      // Saving over an existing response isn't allowed: this browser has already answered
      if (err.code === 'permission-denied' && config?.open) { device.done = true; await saveDevice(); renderSurvey(); return notice('This device has already sent answers. Thanks!'); }
      throw err;
    }
    device.done = true;
    await saveDevice();
    try { localStorage.setItem(RESPONSE_KEY, ref.id); } catch { /* storage blocked: found by fingerprint instead */ }
    localStorage.removeItem(DRAFT_KEY);
    notifyNewResponse();
    $('form').reset();
    notice('');
    renderSurvey();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (err) {
    notice(`Couldn't send your answers: ${esc(err.message)}. Try again in a moment.`);
  } finally {
    btn.disabled = false;
  }
});


// ---- change a response already sent: open it by its id, fill the form with it, save over it
function endEdit() {
  editing = null;
  $('form').reset();
  $('questions').innerHTML = '';
  renderSurvey();
}
// This device's response, or null if there isn't one any more (the organizer deleted it)
async function findMine() {
  let stored = '';
  try { stored = localStorage.getItem(RESPONSE_KEY) || ''; } catch { /* storage blocked */ }
  const ids = [...new Set([stored, `${device.id}-${await fingerprint()}`].filter(Boolean))];
  for (const id of ids) {
    const snap = await fs.getDoc(fs.doc(db, 'feudResponses', id));
    if (snap.exists()) return { id, ...snap.data() };
  }
  return null;
}
// Their response was deleted: let them answer again from scratch
async function answerAgain() {
  device.done = false;
  await saveDevice();
  try { localStorage.removeItem(RESPONSE_KEY); localStorage.removeItem('feud-submitted'); } catch { /* storage blocked */ }
  $('form').reset();
  $('questions').innerHTML = '';
  renderSurvey();
}
// On opening the page after answering, check the response is still there; if the organizer removed it, reopen the survey
async function checkMineStillThere() {
  if (!device.done || !fs?.getDoc) return;
  try {
    if (!(await findMine())) { await answerAgain(); notice('Your earlier answers were removed, so you can answer again.'); }
  } catch { /* offline or can't check: keep the thank-you */ }
}
$('editMine').addEventListener('click', async () => {
  const b = $('editMine');
  b.disabled = true;
  try {
    const found = await findMine();
    if (!found) { await answerAgain(); notice('Your earlier answers were removed, so you can answer again.'); return; }
    try { localStorage.setItem(RESPONSE_KEY, found.id); } catch { /* storage blocked */ }
    editing = { id: found.id, answers: found.answers || {}, groups: found.groups || [] };
    $('questions').innerHTML = ''; // start from their answers, not what was in the boxes before
    for (const c of document.querySelectorAll('input[name="group"]')) c.checked = editing.groups.includes(c.value);
    notice('');
    renderSurvey();
    $('survey').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    notice(`Couldn't open your answers: ${esc(err.message)}. Try again in a moment.`);
  } finally {
    b.disabled = false;
  }
});
$('cancelEdit').addEventListener('click', () => { endEdit(); notice(''); window.scrollTo({ top: 0, behavior: 'smooth' }); });

// ---------------------------------------------------------------- organizer: response limit
// Each question counts at most limit.n answers, the earliest ones. So a response that comes in after the cut-off only
// counts for the questions that still have fewer than that. "total" closes the survey after n responses; "question"
// stops showing each question once it has n answers and closes the survey when every question has.
const limitOf = () => (config?.limit?.n > 0 ? config.limit : null);
const timeOf = (r) => r.createdAt?.toMillis?.() ?? Infinity; // still saving: newest
function capResponses(list) {
  const lim = limitOf();
  if (!lim) return list;
  const sorted = [...list].sort((a, b) => timeOf(a) - timeOf(b));
  if (lim.per === 'total') return sorted.slice(0, lim.n).reverse();
  const used = {};
  const out = [];
  for (const r of sorted) {
    const answers = {};
    for (const [qid, v] of Object.entries(r.answers || {})) {
      if (!String(v || '').trim() || (used[qid] || 0) >= lim.n) continue;
      used[qid] = (used[qid] || 0) + 1;
      answers[qid] = v;
    }
    if (Object.keys(answers).length) out.push({ ...r, answers });
  }
  return out.reverse(); // newest first, like the snapshot
}
const answeredCount = (qid) => responses.filter((r) => String(r.answers?.[qid] || '').trim()).length;
// Run on the organizer's page when responses or the limit change: mark full questions and close the survey at the limit
let limitBusy = false;
async function enforceLimit() {
  const lim = limitOf();
  if (!isOwner || !responsesLoaded || !config || limitBusy) return;
  const { full, reached } = limitStatus(questions(), responses, allResponses.length, lim);
  const close = config.open && reached && allResponses.length > limitSeen;
  limitSeen = allResponses.length;
  if (!close && full.join() === (config.full || []).join()) return;
  limitBusy = true;
  try {
    await fs.setDoc(fs.doc(db, 'feud', 'config'), { ...config, full, open: close ? false : !!config.open });
    if (close) notice(`Reached ${lim.n} ${lim.per === 'question' ? 'answers on every question' : 'responses'}, so the survey closed itself.`);
  } catch (err) { notice(`Couldn't update the survey: ${esc(err.message)}`); } finally { limitBusy = false; }
}
// Close only when a new response arrives (or the limit is saved), so reopening by hand after the limit isn't undone at once
let limitSeen = 0, responsesLoaded = false;

// ---------------------------------------------------------------- organizer: review
// Group every typed answer by its normalized form, with the most common spelling as its label.
function groups(qid, list = responses) {
  const map = new Map();
  for (const r of list) {
    const raw = r.answers?.[qid];
    const k = norm(raw);
    if (!k) continue;
    if (!map.has(k)) map.set(k, { key: k, count: 0, spellings: new Map() });
    const g = map.get(k);
    g.count++;
    g.spellings.set(raw.trim(), (g.spellings.get(raw.trim()) || 0) + 1);
  }
  for (const g of map.values()) g.label = [...g.spellings].sort((a, b) => b[1] - a[1])[0][0];
  return [...map.values()].sort((a, b) => b.count - a.count);
}

function tally(qid, list = responses) {
  const counts = new Map(approvedFor(qid).map((a) => [a, 0]));
  let pending = 0;
  for (const g of groups(qid, list)) {
    const c = canonicalFor(qid, g.key);
    if (c) counts.set(c, (counts.get(c) || 0) + g.count);
    else if (c === undefined) pending += g.count;
  }
  return { counts: [...counts].sort((a, b) => b[1] - a[1]), pending };
}

function renderReview() {
  let totalPending = 0;
  const html = questions().map((q) => {
    const pend = groups(q.id).filter((g) => canonicalFor(q.id, g.key) === undefined);
    totalPending += pend.length;
    const { counts } = tally(q.id);
    const total = counts.reduce((t, [, n]) => t + n, 0); // counted answers to this question, for each count's size
    // Same as… lists the most popular answers first
    const n = new Map(counts);
    const options = [...approvedFor(q.id)].sort((x, y) => (n.get(y) || 0) - (n.get(x) || 0))
      .map((a) => `<option value="${esc(a)}">${esc(a)}</option>`).join('');
    const answered = answeredCount(q.id), lim = limitOf();
    return `<article class="card qcard">
      <h3>${esc(q.text)}<span class="q-total" title="People who answered this question"><b>${answered}${lim?.per === 'question' ? `<span class="of">/${lim.n}</span>` : ''}</b> response${answered === 1 ? '' : 's'}</span></h3>
      ${pend.length ? `<p class="sub">New answers to check</p>
      <ul class="pending">${pend.map((g) => `
        <li data-q="${esc(q.id)}" data-key="${esc(g.key)}">
          <span class="n">${g.count}×</span>
          <input class="label" value="${esc(titleCase(g.label))}" aria-label="Answer as it should appear">
          <button class="btn sm primary" data-act="approve">Approve</button>
          ${options ? `<select data-act="merge"><option value="">Same as…</option>${options}</select>` : ''}
          <button class="btn sm ghost" data-act="reject" title="Don't count it or suggest it">Reject</button>
        </li>`).join('')}</ul>` : '<p class="sub ok">✓ Nothing new to check</p>'}
      ${counts.length ? `<p class="sub">Approved (shown as suggestions)</p>
      <ul class="approved" style="--rows:${Math.ceil(counts.length / 2)}">${counts.map(([a, n]) => { const share = total ? n / total : 0; return `
        <li data-q="${esc(q.id)}" data-a="${esc(a)}"><input class="rename" value="${esc(a)}" maxlength="80" aria-label="Name shown for this answer (edit to rename it)" title="Click to rename"><span class="n" style="--share:${share.toFixed(3)}" title="${Math.round(share * 100)}% of answers">${n}</span>
          <button class="btn sm ghost" data-act="unapprove" title="Remove from suggestions; its answers go back to review">Remove</button></li>`; }).join('')}</ul>` : ''}
    </article>`;
  }).join('');
  $('pendingCount').textContent = totalPending || '';
  $('tab-review').innerHTML = questions().length
    ? `${responsesCard()}<p class="hint">Approve an answer to add it to everyone's suggestions. Use <b>Same as…</b> to count a spelling as an answer you've already approved (you can rename that answer as you do). Click an approved answer's name to rename it. Rejected answers aren't counted or suggested.</p>${html}`
    : '<p class="hint">Add some questions in the <b>Questions</b> tab first.</p>';
}

// Every response, newest first, so one can be deleted (a test, a repeat, or one sent by mistake)
let showAllResponses = false;
function responsesCard() {
  if (!allResponses.length) return '';
  const list = [...allResponses].sort((a, b) => timeOf(b) - timeOf(a));
  const shown = showAllResponses ? list : list.slice(0, 5);
  const when = (r) => r.createdAt?.toDate?.().toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) || 'just now';
  const gist = (r) => questions().map((q) => r.answers?.[q.id]).filter(Boolean).slice(0, 4).map(esc).join(' · ') || '<span class="muted">No answers</span>';
  return `<article class="card responses"><h3>Recent responses <span class="muted small">${list.length} in all</span></h3>
    <ul class="resp-list">${shown.map((r) => `<li><span class="when">${when(r)}${r.editedAt ? ' <span class="muted small">· edited</span>' : ''}</span><span class="gist">${gist(r)}</span>
      <button class="btn sm ghost" data-act="del-response" data-id="${esc(r._id)}">Delete</button></li>`).join('')}</ul>
    ${list.length > 5 ? `<button class="btn sm ghost" data-act="all-responses">${showAllResponses ? 'Show only the latest 5' : `Show all ${list.length}`}</button>` : ''}
  </article>`;
}

// ---- Undo a reject: each one can be undone for UNDO_SECS; the bar shows the latest still undoable
const UNDO_SECS = 15;
let undos = [], undoTimer = null;
function offerUndo(qid, key, label) {
  undos.push({ qid, key, label, until: Date.now() + UNDO_SECS * 1000 });
  showUndo();
}
function showUndo() {
  clearTimeout(undoTimer);
  undos = undos.filter((u) => u.until > Date.now());
  const bar = $('undoBar'), u = undos[undos.length - 1];
  if (!u) { bar.hidden = true; return; }
  const left = Math.ceil((u.until - Date.now()) / 1000);
  const more = undos.length > 1 ? `<span class="muted undo-more">${undos.length - 1} more to undo after this</span>` : '';
  if (bar.dataset.key !== u.key || bar.dataset.more !== String(undos.length - 1)) {
    bar.dataset.key = u.key;
    bar.dataset.more = String(undos.length - 1);
    bar.innerHTML = `<span>Rejected <b>${esc(u.label)}</b></span><button class="btn sm" data-undo>Undo (<span class="undo-sec">${left}</span>s)</button>${more}`;
  } else {
    const sec = bar.querySelector('.undo-sec');
    if (sec) sec.textContent = String(left);
  }
  bar.hidden = false;
  undoTimer = setTimeout(showUndo, 1000 - ((u.until - Date.now()) % 1000 || 0) + 20);
}
function undoReject() {
  const u = undos.pop();
  if (!u) return;
  // Take it off the rejected list as it is now, so anything else changed since is kept
  const next = clone();
  next.rejected[u.qid] = (next.rejected[u.qid] || []).filter((k) => k !== u.key);
  saveApproved(next);
  showUndo();
}

async function saveApproved(next) {
  try {
    await fs.setDoc(fs.doc(db, 'feud', 'approved'), next);
  } catch (err) {
    notice(`Couldn't save: ${esc(err.message)}`);
  }
}
// Rename an approved answer. Everything counted as it (other spellings too) moves with it, and the old name keeps counting.
// Renaming it to another approved answer's name merges the two.
function renameApproved(next, qid, from, to) {
  to = String(to || '').trim().replace(/\s+/g, ' '); // kept as typed, so "a" and "of" can stay lowercase
  if (!to || to === from) return false;
  const list = next.answers[qid] ||= [], aliases = next.aliases[qid] ||= {};
  const other = list.find((a) => a !== from && norm(a) === norm(to));
  const target = other || to;
  next.answers[qid] = other ? list.filter((a) => a !== from) : list.map((a) => (a === from ? to : a));
  for (const [k, v] of Object.entries(aliases)) if (v === from) aliases[k] = target;
  if (norm(from) !== norm(target)) aliases[norm(from)] = target;
  delete aliases[norm(target)]; // the name itself never needs an alias
  next.rejected[qid] = (next.rejected[qid] || []).filter((k) => k !== norm(target));
  return true;
}
const clone = () => JSON.parse(JSON.stringify({ answers: {}, aliases: {}, rejected: {}, ...approved }));

$('tab-review').addEventListener('click', async (e) => {
  const del = e.target.closest('[data-act="del-response"]');
  if (del) {
    if (!confirm("Delete this response? Its answers stop counting. This can't be undone.")) return;
    try { await fs.deleteDoc(fs.doc(db, 'feudResponses', del.dataset.id)); } catch (err) { notice(`Couldn't delete: ${esc(err.message)}`); }
    return;
  }
  if (e.target.closest('[data-act="all-responses"]')) { showAllResponses = !showAllResponses; renderReview(); return; }
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const li = b.closest('li');
  const qid = li.dataset.q;
  const next = clone();
  next.answers[qid] ||= []; next.aliases[qid] ||= {}; next.rejected[qid] ||= [];
  if (b.dataset.act === 'approve') {
    const label = titleCase(li.querySelector('.label').value || '');
    if (!label) return;
    const existing = next.answers[qid].find((a) => norm(a) === norm(label));
    const canonical = existing || label;
    if (!existing) next.answers[qid].push(canonical);
    if (norm(canonical) !== li.dataset.key) next.aliases[qid][li.dataset.key] = canonical;
    next.rejected[qid] = next.rejected[qid].filter((k) => k !== li.dataset.key);
  } else if (b.dataset.act === 'reject') {
    next.rejected[qid].push(li.dataset.key);
    offerUndo(qid, li.dataset.key, li.querySelector('.label').value);
  } else if (b.dataset.act === 'unapprove') {
    const a = li.dataset.a;
    next.answers[qid] = next.answers[qid].filter((x) => x !== a);
    for (const [k, v] of Object.entries(next.aliases[qid])) if (v === a) delete next.aliases[qid][k];
  }
  saveApproved(next);
});

$('tab-review').addEventListener('change', (e) => {
  // Approved answer's name edited: rename it
  const rn = e.target.closest('input.rename');
  if (rn) {
    const li = rn.closest('li'), next = clone();
    if (renameApproved(next, li.dataset.q, li.dataset.a, rn.value)) saveApproved(next);
    else rn.value = li.dataset.a;
    return;
  }
  const s = e.target.closest('select[data-act="merge"]');
  if (!s || !s.value) return;
  const li = s.closest('li'), qid = li.dataset.q;
  // Same as…: count it as that answer, and offer to rename the answer while at it (Enter keeps the name)
  const name = prompt(`Count "${li.querySelector('.label').value}" as "${s.value}".\n\nName to show for this answer (change it to rename "${s.value}"):`, s.value);
  if (name === null) { s.value = ''; return; }
  const next = clone();
  (next.aliases[qid] ||= {})[li.dataset.key] = s.value;
  renameApproved(next, qid, s.value, name);
  saveApproved(next);
});
$('tab-review').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.matches('input.rename')) e.target.blur();
  if (e.key === 'Escape' && e.target.matches('input.rename')) { e.target.value = e.target.closest('li').dataset.a; e.target.blur(); }
});

// ---------------------------------------------------------------- organizer: results board
function renderResults() {
  const list = resultsFilter ? responses.filter((r) => (r.groups || []).includes(resultsFilter)) : responses;
  const n = (g) => responses.filter((r) => (r.groups || []).includes(g)).length;
  const filter = `<div class="filter"><span class="hint">Show answers from</span>
    <select id="resultsFilter"><option value="">Everyone (${responses.length})</option>
    ${Object.entries(GROUPS).map(([id, label]) => `<option value="${id}"${id === resultsFilter ? ' selected' : ''}>${esc(label)} (${n(id)})</option>`).join('')}</select></div>`;
  // With a response limit (and everyone shown), counts read "61/80"
  const lim = !resultsFilter && limitOf();
  const of = (per) => (lim && lim.per === per ? `<span class="of">/${lim.n}</span>` : '');
  const total = list.length;
  $('tab-results').innerHTML = filter + `<p class="r-total"><b>${total}${of('total')}</b> response${total === 1 ? '' : 's'}${resultsFilter ? ` from ${esc(GROUPS[resultsFilter].toLowerCase())}` : ' so far'}</p>
    <p class="hint r-note">Only approved answers are counted.</p>` +
    questions().map((q, i) => {
      const { counts, pending } = tally(q.id, list);
      const top = counts.filter(([, n]) => n > 0).slice(0, 8);
      const answered = list.filter((r) => String(r.answers?.[q.id] || '').trim()).length;
      return `<article class="card qcard">
        <h3><span class="qn">${i + 1}</span>${esc(q.text)}<span class="q-total" title="People who answered this question${resultsFilter ? ' (in this group)' : ''}"><b>${answered}${of('question')}</b> response${answered === 1 ? '' : 's'}</span></h3>
        ${top.length ? `<ol class="board" style="--rows:${Math.ceil(top.length / 2)}">${top.map(([a, n], j) => `<li><span class="rank">${j + 1}</span><span class="ans">${esc(a)}</span><span class="pts">${n}</span></li>`).join('')}</ol>`
          : '<p class="sub">No approved answers yet.</p>'}
        ${pending ? `<p class="sub">${pending} answer${pending === 1 ? '' : 's'} waiting for review.</p>` : ''}
      </article>`;
    }).join('') + exportCard(list);
}

// ---- export a game file for famf.app (Load Game → upload game)
// Points are how many people gave each answer, the same numbers as the Results board.
function feudGame(list) {
  const top = (q) => {
    const { counts } = tally(q.id, list);
    return counts.filter(([, n]) => n > 0).slice(0, topFor(q.id));
  };
  const qs = questions().map((q) => ({ q, answers: top(q) })).filter((x) => x.answers.length);
  return {
    settings: { theme: 'default' },
    rounds: qs.filter((x) => !finalQs.has(x.q.id)).map((x) => ({ question: x.q.text, answers: x.answers.map(([ans, pnt]) => ({ ans, pnt })), multiply: 1 })),
    final_round: qs.filter((x) => finalQs.has(x.q.id)).map((x) => ({ question: x.q.text, answers: x.answers })),
    final_round_timers: [20, 25],
  };
}
function exportCard(list) {
  if (!questions().length) return '';
  const game = feudGame(list);
  return `<article class="card export">
    <h3>Download for famf.app</h3>
    <p class="hint">Makes a game file from ${resultsFilter ? `the answers from ${esc(GROUPS[resultsFilter].toLowerCase())}` : 'everyone\'s answers'}. In famf.app, use <b>upload game</b> next to Load Game. Points are how many people gave each answer, the same numbers as above.</p>
    <table class="export-table">
      <thead><tr><th colspan="2">Question</th>
        <th>Top answers <select id="exportAll" aria-label="Set every question's number of answers"><option value="">Set all…</option>${[4, 5, 6, 7, 8].map((n) => `<option>${n}</option>`).join('')}</select></th>
        <th>Final round</th></tr></thead>
      <tbody>${questions().map((q, i) => `<tr>
        <td><span class="qn">${i + 1}</span></td><td class="qtext">${esc(q.text)}</td>
        <td><select data-top="${esc(q.id)}" aria-label="Number of answers for question ${i + 1}">${[4, 5, 6, 7, 8].map((n) => `<option${n === topFor(q.id) ? ' selected' : ''}>${n}</option>`).join('')}</select></td>
        <td><input type="checkbox" data-final="${esc(q.id)}"${finalQs.has(q.id) ? ' checked' : ''} aria-label="Question ${i + 1} in the final round"></td>
      </tr>`).join('')}</tbody>
    </table>
    <p class="hint">${game.rounds.length} round${game.rounds.length === 1 ? '' : 's'}, ${game.final_round.length} final round question${game.final_round.length === 1 ? '' : 's'}${questions().length > game.rounds.length + game.final_round.length ? ` (questions with no approved answers are left out)` : ''}.</p>
    <button class="btn primary" id="exportGame"${game.rounds.length + game.final_round.length ? '' : ' disabled'}>Download game file</button>
  </article>`;
}

$('tab-results').addEventListener('change', (e) => {
  if (e.target.id === 'exportAll' && e.target.value) { for (const q of questions()) exportTop[q.id] = Number(e.target.value); saveExport(); return renderResults(); }
  if (e.target.dataset.top) { exportTop[e.target.dataset.top] = Number(e.target.value); saveExport(); return renderResults(); }
  if (e.target.dataset.final) {
    e.target.checked ? finalQs.add(e.target.dataset.final) : finalQs.delete(e.target.dataset.final);
    saveExport();
    return renderResults();
  }
  if (e.target.id !== 'resultsFilter') return;
  resultsFilter = e.target.value;
  renderResults();
});
$('tab-results').addEventListener('click', (e) => {
  if (e.target.id !== 'exportGame') return;
  const list = resultsFilter ? responses.filter((r) => (r.groups || []).includes(resultsFilter)) : responses;
  const blob = new Blob([JSON.stringify(feudGame(list))], { type: 'application/json' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `christmas-feud${resultsFilter ? `-${resultsFilter}` : ''}.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

// ---------------------------------------------------------------- organizer: questions
let draft = null; // questions being edited
let draftEdited = false; // true once you've changed the draft; until then it follows what's saved
// Feedback shown next to the Save button. Kept outside the markup because the tab re-renders when Firestore updates.
let saveState = null; // null | 'saving' | 'saved' | { error: 'message' }
let saveTimer = 0;

function saveStatusHtml() {
  if (saveState === 'saving') return '<span class="save-status">Saving…</span>';
  if (saveState === 'saved') return '<span class="save-status ok">✓ Questions saved</span>';
  if (saveState && saveState.error) return `<span class="save-status err">Couldn't save: ${esc(saveState.error)}</span>`;
  return '';
}

function setSaveState(state) {
  saveState = state;
  clearTimeout(saveTimer);
  const btn = $('saveQ'), slot = $('saveStatus');
  if (btn) { btn.disabled = state === 'saving'; btn.textContent = state === 'saving' ? 'Saving…' : 'Save questions'; }
  if (slot) slot.innerHTML = saveStatusHtml();
  if (state === 'saved') saveTimer = setTimeout(() => setSaveState(null), 3000);
}

function renderSetup() {
  // Until you edit, always mirror the saved questions (they can arrive after this first renders)
  if (!draft || !draftEdited) draft = questions().length ? questions().map((q) => ({ ...q })) : SUGGESTED.map((text) => ({ id: newId(), text }));
  const open = !!(config && config.open);
  $('tab-setup').innerHTML = `<article class="card qcard">
      <h3>Survey is <span class="${open ? 'on' : 'off'}">${open ? 'open' : 'closed'}</span></h3>
      <p class="sub">${open ? 'Anyone with the link can answer.' : 'People see "The survey isn\'t open right now."'}</p>
      <button class="btn ${open ? 'danger' : 'primary'}" id="toggleOpen">${open ? 'Close the survey' : 'Open the survey'}</button>
      ${limitCard()}
    </article>
    <article class="card qcard">
      <h3>Questions</h3>
      ${questions().length ? '' : '<p class="sub">Here are some to start with. Edit them, then save.</p>'}
      <ol class="qedit">${draft.map((q, i) => `
        <li data-i="${i}"><button class="btn sm ghost qgrip" data-grip="${i}" title="Drag to reorder (or focus and use the arrow keys)" aria-label="Move question ${i + 1}">⋮⋮</button><div class="qfields"><input data-i="${i}" value="${esc(q.text)}" maxlength="140" placeholder="Name something…" aria-label="Question ${i + 1}">
          <input class="qnote" data-i="${i}" data-f="note" value="${esc(q.note || '')}" maxlength="200" placeholder="Note under the question (optional)" aria-label="Note for question ${i + 1}"></div>
          <button class="btn sm ghost" data-del="${i}" title="Delete" aria-label="Delete question ${i + 1}">✕</button></li>`).join('')}</ol>
      <div class="actions">
        <button class="btn" id="addQ">+ Add question</button>
        <button class="btn primary" id="saveQ"${saveState === 'saving' ? ' disabled' : ''}>${saveState === 'saving' ? 'Saving…' : 'Save questions'}</button>
        <span id="saveStatus" role="status" aria-live="polite">${saveStatusHtml()}</span>
      </div>
      <p class="hint">Drag ⋮⋮ to change the order, then save. Editing a question's wording keeps its answers. Deleting one hides its answers. A note shows in small print under its question on the survey.</p>
    </article>`;
}

function limitCard() {
  const lim = limitOf();
  const per = lim?.per || 'question';
  let progress = '';
  if (lim && per === 'total') progress = `${allResponses.length} of ${lim.n} responses so far.`;
  else if (lim) {
    const full = questions().filter((q) => answeredCount(q.id) >= lim.n).length;
    const least = Math.min(...questions().map((q) => answeredCount(q.id)));
    progress = `${full} of ${questions().length} questions full · the emptiest has ${Number.isFinite(least) ? least : 0} of ${lim.n}.`;
  }
  return `<div class="limit">
      <label class="limit-row"><input type="checkbox" id="limitOn"${lim ? ' checked' : ''}> Automatically close at
        <input type="number" id="limitN" min="1" max="10000" value="${lim?.n || 50}" aria-label="Number of responses">
        <select id="limitPer" aria-label="Count responses"><option value="question"${per === 'question' ? ' selected' : ''}>answers per question</option><option value="total"${per === 'total' ? ' selected' : ''}>responses in total</option></select></label>
      <button class="btn sm" id="saveLimit">Save limit</button>
      ${progress ? `<p class="hint">${progress}${responses.length < allResponses.length ? ` ${allResponses.length - responses.length} response${allResponses.length - responses.length === 1 ? '' : 's'} past the limit aren't counted at all.` : ''}</p>` : ''}
      <p class="hint">${per === 'question' ? 'A question stops showing on the survey once it has this many answers; the survey closes when every question has.' : 'The survey closes after this many responses.'}
        Answers that come in past the limit (say, from someone who had the survey open) only count for questions that still have fewer than this. This page closes the survey, so keep it open somewhere signed in; the counting holds either way.</p>
    </div>`;
}

function newId() {
  return Math.random().toString(36).slice(2, 10);
}

$('tab-setup').addEventListener('input', (e) => {
  if (e.target.dataset.i !== undefined) { draft[e.target.dataset.i][e.target.dataset.f || 'text'] = e.target.value; draftEdited = true; }
});
// Reorder questions: drag the ⋮⋮ grip, or focus it and press the up/down arrows
function moveQuestion(from, to) {
  if (to < 0 || to >= draft.length || from === to) return;
  draft = moveItem(draft, from, to);
  draftEdited = true;
  renderSetup();
  document.querySelector(`.qgrip[data-grip="${to}"]`)?.focus();
}
$('tab-setup').addEventListener('keydown', (e) => {
  const g = e.target.closest('.qgrip');
  if (!g || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
  e.preventDefault();
  const i = Number(g.dataset.grip);
  moveQuestion(i, i + (e.key === 'ArrowUp' ? -1 : 1));
});
// Dragging: the question follows the pointer, the others slide out of the way, and the page scrolls near the edges
$('tab-setup').addEventListener('pointerdown', (e) => {
  const g = e.target.closest('.qgrip');
  if (!g || e.button !== 0) return;
  e.preventDefault();
  const li = g.closest('li'), rows = [...li.parentElement.children], from = rows.indexOf(li);
  const startY = e.clientY, startScroll = scrollY;
  const rects = rows.map((r) => r.getBoundingClientRect());
  const gap = rows.length > 1 ? rects[1].top - rects[0].bottom : 12;
  let to = from, lastY = e.clientY, raf = 0;
  li.classList.add('dragging');
  g.setPointerCapture(e.pointerId);
  const place = () => {
    const dy = lastY - startY + (scrollY - startScroll);
    li.style.transform = `translateY(${dy}px)`;
    const mid = rects[from].top + rects[from].height / 2 + dy;
    to = rects.filter((rc, k) => k !== from && mid > rc.top + rc.height / 2).length;
    const h = rects[from].height + gap;
    rows.forEach((r, k) => {
      if (k === from) return;
      const shift = from < to && k > from && k <= to ? -h : from > to && k >= to && k < from ? h : 0;
      r.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  };
  const edge = () => { // keep scrolling while the pointer is held near the top or bottom
    const zone = 70, v = lastY < zone ? -(zone - lastY) : lastY > innerHeight - zone ? lastY - (innerHeight - zone) : 0;
    if (v) { scrollBy(0, Math.round(v / 4)); place(); }
    raf = requestAnimationFrame(edge);
  };
  raf = requestAnimationFrame(edge);
  const move = (ev) => { lastY = ev.clientY; place(); };
  const end = () => {
    cancelAnimationFrame(raf);
    g.removeEventListener('pointermove', move); g.removeEventListener('pointerup', end); g.removeEventListener('pointercancel', end);
    rows.forEach((r) => { r.style.transform = ''; });
    li.classList.remove('dragging');
    if (to !== from) moveQuestion(from, to);
  };
  g.addEventListener('pointermove', move); g.addEventListener('pointerup', end); g.addEventListener('pointercancel', end);
});
$('tab-setup').addEventListener('click', async (e) => {
  const t = e.target;
  if (t.id === 'saveLimit') {
    const n = Math.floor(Number($('limitN').value));
    if ($('limitOn').checked && !(n > 0)) return notice('Enter how many responses to close at.');
    const limit = $('limitOn').checked ? { n, per: $('limitPer').value } : null;
    limitSeen = -1; // check right away
    try { await fs.setDoc(fs.doc(db, 'feud', 'config'), { ...config, limit, full: config?.full || [] }); notice(''); }
    catch (err) { notice(`Couldn't save the limit: ${esc(err.message)}`); }
    return;
  }
  if (t.dataset.del !== undefined) {
    draft.splice(Number(t.dataset.del), 1);
    draftEdited = true;
    renderSetup();
  } else if (t.id === 'addQ') {
    draft.push({ id: newId(), text: '' });
    draftEdited = true;
    renderSetup();
    document.querySelector('.qedit li:last-child input')?.focus();
  } else if (t.id === 'saveQ' || t.id === 'toggleOpen') {
    const qs = draft.map((q) => ({ id: q.id, text: q.text.trim(), ...((q.note || '').trim() ? { note: q.note.trim() } : {}) })).filter((q) => q.text);
    const open = t.id === 'toggleOpen' ? !(config && config.open) : !!(config && config.open);
    const isSave = t.id === 'saveQ';
    const saveQs = isSave || !questions().length;
    if (isSave) setSaveState('saving');
    try {
      await fs.setDoc(fs.doc(db, 'feud', 'config'), { ...config, open, questions: saveQs ? qs : questions() });
      if (saveQs) { draft = null; draftEdited = false; }
      notice('');
      if (isSave) { setSaveState('saved'); renderSetup(); }
    } catch (err) {
      if (isSave) setSaveState({ error: err.message });
      else notice(`Couldn't save: ${esc(err.message)}`);
    }
  }
});

function showTab(name) {
  tab = name;
  localStorage.setItem('feud-tab', name);
  for (const x of document.querySelectorAll('.tabs button')) {
    const on = x.dataset.tab === name;
    x.classList.toggle('on', on);
    x.setAttribute('aria-selected', String(on));
  }
  for (const t of ['review', 'results', 'setup']) $(`tab-${t}`).hidden = t !== name;
}
showTab(tab);
$('admin').querySelector('.tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (b) showTab(b.dataset.tab);
});

// Organizer only: fold away the logo and the survey above the tools, remembered across reloads
const previewHidden = () => localStorage.getItem('feud-preview-hidden') === '1';
function applyPreview() {
  document.body.classList.toggle('preview-hidden', isOwner && previewHidden());
  $('previewBar').hidden = !isOwner;
  $('togglePreview').textContent = previewHidden() ? 'Show survey preview ▾' : 'Hide survey preview ▴';
  $('togglePreview').setAttribute('aria-expanded', String(!previewHidden()));
}
$('togglePreview').addEventListener('click', () => {
  localStorage.setItem('feud-preview-hidden', previewHidden() ? '0' : '1');
  applyPreview();
});

function renderAdmin() {
  applyPreview();
  $('admin').hidden = !isOwner;
  if (!isOwner) return;
  // Don't wipe a half-typed approval label or question while new data arrives.
  const active = document.activeElement;
  if (!(active && active.closest && active.closest('#tab-review input, #tab-setup input'))) {
    renderReview();
    if (!draft || !active?.closest?.('#tab-setup')) renderSetup();
  }
  renderResults();
}

function render() {
  responses = capResponses(allResponses);
  enforceLimit();
  renderSurvey();
  renderAdmin();
}

// ---------------------------------------------------------------- startup
(async () => {
  await loadDevice();
  const [{ initializeApp }, firestore, auth] = await Promise.all([
    import(`${SDK}/firebase-app.js`), import(`${SDK}/firebase-firestore.js`), import(`${SDK}/firebase-auth.js`)]);
  fs = firestore;
  const app = initializeApp(firebaseConfig);
  // Keep a copy of what's been read on this device, so a reload only fetches what changed (fewer reads on the free plan)
  try { db = EMULATOR ? fs.getFirestore(app) : fs.initializeFirestore(app, { localCache: fs.persistentLocalCache({ tabManager: fs.persistentMultipleTabManager() }) }); }
  catch { db = fs.getFirestore(app); }
  // Tests running side by side each have their own emulators: &fsPort= and &authPort= say which
  if (EMULATOR) fs.connectFirestoreEmulator(db, '127.0.0.1', Number(new URLSearchParams(location.search).get('fsPort')) || 8080);

  checkMineStillThere();
  fs.onSnapshot(fs.doc(db, 'feud', 'config'), (s) => { config = s.data() || null; render(); },
    (err) => notice(`Couldn't load the survey: ${esc(err.code)}`));
  fs.onSnapshot(fs.doc(db, 'feud', 'approved'), (s) => {
    approved = { answers: {}, aliases: {}, rejected: {}, ...(s.data() || {}) };
    render();
  }, () => {});

  const a = auth.getAuth(app);
  if (EMULATOR) {
    auth.connectAuthEmulator(a, `http://127.0.0.1:${Number(new URLSearchParams(location.search).get('authPort')) || 9099}`, { disableWarnings: true });
    window.feudTestSignIn = (email, password) => auth.signInWithEmailAndPassword(a, email, password);
  }
  auth.getRedirectResult(a).catch((e) => notice(esc(e.message)));
  $('signIn').onclick = () => auth.signInWithPopup(a, new auth.GoogleAuthProvider()).catch((e) => {
    if (['auth/popup-blocked', 'auth/operation-not-supported-in-this-environment', 'auth/cancelled-popup-request'].includes(e.code)) {
      return auth.signInWithRedirect(a, new auth.GoogleAuthProvider());
    }
    notice(esc(e.message));
  });
  $('signOut').onclick = () => { if (confirm('Sign out?')) auth.signOut(a); };

  auth.onAuthStateChanged(a, (user) => {
    isOwner = !!user && user.uid === OWNER_UID;
    $('signIn').hidden = !!user;
    $('signOut').hidden = !user;
    // Who's signed in, next to Sign out
    $('who').hidden = !user;
    $('who').title = user ? `Signed in as ${user.email || user.displayName || ''}` : '';
    $('who').innerHTML = user ? `${user.photoURL ? `<img src="${esc(user.photoURL)}" alt="" referrerpolicy="no-referrer">` : ''}<span class="who-text"><b>${esc(user.displayName || user.email || 'Signed in')}</b>${user.displayName && user.email ? `<span>${esc(user.email)}</span>` : ''}</span>` : '';
    if (user && !isOwner) notice('Only the organizer has tools here. You can still fill in the survey.');
    if (stopResponses) { stopResponses(); stopResponses = null; allResponses = []; responsesLoaded = false; }
    if (isOwner) {
      stopResponses = fs.onSnapshot(fs.query(fs.collection(db, 'feudResponses'), fs.orderBy('createdAt', 'desc')),
        (s) => {
          allResponses = s.docs.map((d) => ({ ...d.data(), _id: d.id }));
          // Only close on new ones; wait for the server's list, not this device's saved copy
          if (!responsesLoaded && !s.metadata.fromCache) { responsesLoaded = true; limitSeen = allResponses.length; }
          render();
        },
        (err) => notice(`Couldn't load responses: ${esc(err.code)}. Have the new Firestore rules been published?`));
    }
    render();
  });
})().catch((e) => notice(`Couldn't load the survey: ${esc(e.message)}`));

document.addEventListener('click', (e) => { if (e.target.closest('#undoBar [data-undo]')) undoReject(); });
