import { firebaseConfig, OWNER_UID } from './firebase-config.js';

const SDK = 'https://www.gstatic.com/firebasejs/10.14.1';
const $ = (id) => document.getElementById(id);

let plan, done = new Set(), canEdit = false, filter = 'all';
let fb = null; // { db, ref, setDoc, updateDoc, deleteField }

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
const mins = (it) => (at(it.date, it.end) - at(it.date, it.start)) / 60000;

function notice(html) {
  const n = $('notice');
  n.hidden = !html;
  n.innerHTML = html || '';
}

function setState(text, live) {
  const s = $('syncState');
  s.textContent = text;
  s.classList.toggle('live', !!live);
}

// ---------------------------------------------------------------- rendering
function renderHeader() {
  $('exams').innerHTML = plan.exams.map((e) =>
    `<span class="exam" style="background:${color(e.course)}">${esc(e.title)} · ${fmtDay(e.date)} ${fmtTime(e.time)}</span>`).join('');

  $('progress').innerHTML = Object.entries(plan.courses).map(([k, c]) => {
    const its = plan.items.filter((i) => i.study && i.course === k);
    const total = its.reduce((a, i) => a + mins(i), 0);
    const got = its.filter((i) => done.has(i.id)).reduce((a, i) => a + mins(i), 0);
    const pct = total ? Math.round((100 * got) / total) : 0;
    return `<div class="bar">${esc(c.name)} · ${pct}%
      <div class="track"><div class="fill" style="width:${pct}%;background:${c.color}"></div></div></div>`;
  }).join('');

  const opts = [['all', 'All', 'var(--text)'], ...Object.entries(plan.courses).map(([k, c]) => [k, c.name, c.color])];
  $('filters').innerHTML = opts.map(([k, name, col]) =>
    `<button data-f="${k}" class="${filter === k ? 'on' : ''}" style="${filter === k ? `background:${col}` : ''}">${esc(name)}</button>`).join('');
}

function renderDays() {
  const now = new Date(), today = todayStr();
  const byDay = new Map();
  for (const it of plan.items) {
    if (filter !== 'all' && it.course !== filter) continue;
    if (!byDay.has(it.date)) byDay.set(it.date, []);
    byDay.get(it.date).push(it);
  }
  for (const e of plan.exams) if (filter === 'all' || e.course === filter) if (!byDay.has(e.date)) byDay.set(e.date, []);

  const html = [...byDay.keys()].sort().map((date) => {
    const its = byDay.get(date);
    const exams = plan.exams.filter((e) => e.date === date && (filter === 'all' || e.course === filter));
    const focus = its.reduce((a, i) => a + (i.focus || 0), 0);
    const cls = ['day', date === today ? 'today' : '', date < today ? 'past' : ''].join(' ');
    const rows = its.map((it) => {
      const isNow = at(it.date, it.start) <= now && now < at(it.date, it.end);
      const isDone = done.has(it.id);
      const meta = [it.focus ? `${it.focus}h focus` : '', it.timer].filter(Boolean).join(' · ');
      const badge = it.course ? `<span class="badge" style="background:${color(it.course)}">${esc(it.course)}</span>` : '';
      return `<label class="item ${it.course ? '' : 'life'} ${isNow ? 'now' : ''} ${isDone ? 'done' : ''}">
        <input type="checkbox" data-id="${it.id}" ${isDone ? 'checked' : ''} ${canEdit ? '' : 'disabled'}>
        <span class="stripe" style="background:${it.course ? color(it.course) : 'var(--life)'}"></span>
        <span><span class="row1"><span class="time">${fmtTime(it.start)}–${fmtTime(it.end)}</span>${badge}
          <span class="title">${md(it.title)}</span>${meta ? `<span class="meta">${esc(meta)}</span>` : ''}</span>
          ${it.detail ? `<div class="detail">${md(it.detail)}</div>` : ''}</span>
      </label>`;
    }).join('');
    const tags = exams.map((e) => `<span class="examtag" style="background:${color(e.course)}">🎯 ${esc(e.title)} ${fmtTime(e.time)}</span>`).join('');
    return `<section class="${cls}" id="d-${date}"><h2>${fmtDay(date)} ${tags}
      ${focus ? `<span class="sub">~${Math.round(focus * 4) / 4}h focus</span>` : ''}</h2>${rows}</section>`;
  }).join('');
  $('days').innerHTML = html;
}

function render() {
  renderHeader();
  renderDays();
}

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
      notice(`Couldn't save: ${esc(err.message)}`);
    }
  } else {
    localStorage.setItem('done', JSON.stringify([...done]));
  }
});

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

  fs.onSnapshot(ref, (snap) => {
    exists = snap.exists();
    done = new Set(Object.keys((snap.data() || {}).done || {}));
    setState('Live', true);
    render();
  }, (err) => setState(`Sync error: ${err.code}`));

  $('signIn').onclick = () => auth.signInWithPopup(a, new auth.GoogleAuthProvider()).catch((e) => notice(esc(e.message)));
  $('signOut').onclick = () => auth.signOut(a);

  auth.onAuthStateChanged(a, async (user) => {
    $('signIn').hidden = !!user;
    $('signOut').hidden = !user;
    canEdit = !!user && user.uid === OWNER_UID;
    if (user && !OWNER_UID) {
      notice(`Signed in. Your user ID is <code>${esc(user.uid)}</code>: put it in <code>firebase-config.js</code> (OWNER_UID) and in the Firestore rules.`);
    } else if (user && !canEdit) {
      notice('This account can view the plan but not edit it.');
    } else notice('');
    if (canEdit && !exists && seed.length) {
      await fs.setDoc(ref, { done: Object.fromEntries(seed.map((id) => [id, true])) }, { merge: true });
    }
    render();
  });
}

(async () => {
  plan = await (await fetch('plan.json', { cache: 'no-store' })).json();
  const seed = await fetch('done.json', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : [])).catch(() => []);
  $('foot').textContent = `Plan generated ${plan.generated}.`;
  render();
  if (firebaseConfig) await startFirebase(seed);
  else await startLocal(seed);
  const t = $(`d-${todayStr()}`);
  if (t) t.scrollIntoView({ block: 'start' });
  setInterval(renderDays, 60000);
})().catch((e) => {
  setState('Error');
  notice(`Couldn't load the plan: ${esc(e.message)}`);
});
