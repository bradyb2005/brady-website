// Study plan notifier (Cloudflare Worker).
// - Every minute (cron), finds plan blocks starting now and sends a Web Push to the owner's devices,
//   skipping blocks already checked off.
// - HTTP API used by the study plan page:
//     GET  /vapid        -> { publicKey }
//     POST /subscribe    { idToken, subscription }  (owner only; sends a confirmation push)
//     POST /unsubscribe  { idToken, endpoint }
//     POST /test         { idToken }                 (owner only; sends a test push to every device)
//     POST /timer/start  { idToken, title, url, w, b, n }  (owner only; runs a w/b ×n pomodoro, pushing at every switch)
//     POST /timer/stop   { idToken }
//     POST /timer/state  { idToken }                 -> { timer } (the running pomodoro, or null)
import { sendPush } from './webpush.js';

const TZ = 'America/Vancouver';

// ---------------------------------------------------------------- helpers
function localNow(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

function fmtTime(hm) {
  const [h, m] = hm.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')}${h < 12 ? 'am' : 'pm'}`;
}

async function sha(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Google APIs check the key's website restriction against the Referer header.
const googleHeaders = (env) => ({ Referer: env.SITE_URL, 'Content-Type': 'application/json' });

async function ownerFromToken(env, idToken) {
  if (!idToken) return false;
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${env.FIREBASE_API_KEY}`, {
    method: 'POST', headers: googleHeaders(env), body: JSON.stringify({ idToken }),
  });
  if (!r.ok) return false;
  const data = await r.json();
  return data.users?.[0]?.localId === env.OWNER_UID;
}

async function doneIds(env) {
  const url = `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT}/databases/(default)/documents/plans/main?key=${env.FIREBASE_API_KEY}`;
  try {
    const r = await fetch(url, { headers: googleHeaders(env) });
    if (!r.ok) return new Set();
    const doc = await r.json();
    return new Set(Object.keys(doc.fields?.done?.mapValue?.fields || {}));
  } catch {
    return new Set();
  }
}

async function subscriptions(env) {
  const list = await env.SUBS.list({ prefix: 'sub:' });
  const subs = [];
  for (const k of list.keys) {
    const v = await env.SUBS.get(k.name, 'json');
    if (v) subs.push({ key: k.name, sub: v });
  }
  return subs;
}

async function pushAll(env, message, opts) {
  const vapid = { subject: env.VAPID_SUBJECT, publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY };
  const results = [];
  for (const { key, sub } of await subscriptions(env)) {
    // No Topic header: Apple's push service rejects it (BadWebPushTopic).
    const res = await sendPush(sub, message, vapid, opts);
    if (res.status === 404 || res.status === 410) await env.SUBS.delete(key); // device unsubscribed
    results.push(res.status);
  }
  return results;
}

function messageFor(env, item, plan) {
  const course = plan.courses[item.course]?.name;
  const meta = [`${fmtTime(item.start)}–${fmtTime(item.end)}`, item.focus ? `${item.focus}h focus` : '', item.timer]
    .filter(Boolean).join(' · ');
  const detail = item.detail ? `\n${item.detail.replace(/\*\*?|`/g, '')}` : '';
  return {
    title: course ? `${course} · ${item.title}` : item.title,
    body: meta + detail,
    tag: item.id,
    url: `${env.SITE_URL}#i-${item.id}`,
  };
}

// Hidden items are encrypted in plan.json; with the AGENDA_KEY secret set, they get notifications too.
async function unseal(env, sealed) {
  if (!env.AGENDA_KEY || !sealed?.length) return [];
  const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', bytes(env.AGENDA_KEY.trim()), 'AES-GCM', false, ['decrypt']);
  const out = [];
  for (const s of sealed) {
    try {
      const b = bytes(typeof s === 'string' ? s : s.data);
      out.push(JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12) }, key, b.slice(12)))));
    } catch { /* wrong key */ }
  }
  return out;
}

// ---------------------------------------------------------------- pomodoro timer
// One timer at a time, stored in KV as { id, title, url, w, b, n, start, phases: [{ at, kind, round, sent }] }.
// Every switch is pushed to all devices: the cron wakes each minute and waits for any switch due before the next one.
const MIN = 60000;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

function buildTimer({ title, url, w, b, n }, start) {
  const phases = [];
  for (let r = 1; r <= n; r++) {
    const t = start + (r - 1) * (w + b) * MIN;
    if (r > 1) phases.push({ at: t, kind: 'focus', round: r });
    phases.push({ at: t + w * MIN, kind: r === n ? 'last-break' : 'break', round: r });
  }
  phases.push({ at: start + n * (w + b) * MIN, kind: 'done', round: n });
  return { id: crypto.randomUUID(), title, url, w, b, n, start, phases };
}

function timerMessage(env, t, ph) {
  const of = t.n > 1 ? ` (${ph.round} of ${t.n})` : '';
  const base = { tag: `pomo-${t.id}-${ph.kind}-${ph.round}`, url: t.url || env.SITE_URL };
  if (ph.kind === 'start') return { ...base, title: `🍅 Focus${of} · ${t.w} min`, body: `${t.title}\nPlan: ${t.w}/${t.b} ×${t.n}` };
  if (ph.kind === 'focus') return { ...base, title: `🍅 Break's over. Focus${of} · ${t.w} min`, body: t.title };
  if (ph.kind === 'break') return { ...base, title: `☕ Focus done${of}. Break · ${t.b} min`, body: `Next: focus ${ph.round + 1} of ${t.n}` };
  if (ph.kind === 'last-break') return { ...base, title: `☕ Last focus done. Break · ${t.b} min`, body: `${t.title}\nThat's ${plural(t.n * t.w, 'minute')} of focus 🎉` };
  return { ...base, title: '✅ Pomodoro block finished', body: t.title };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function timerTick(env, now) {
  const until = now + MIN; // the next cron run handles anything later
  for (;;) {
    const t = await env.SUBS.get('timer', 'json');
    if (!t) return;
    const ph = t.phases.find((p) => !p.sent);
    if (!ph) { await env.SUBS.delete('timer'); return; }
    if (ph.at >= until) return;
    if (ph.at > Date.now()) await sleep(ph.at - Date.now());
    // Stopped or replaced while we waited?
    const again = await env.SUBS.get('timer', 'json');
    if (!again || again.id !== t.id) return;
    const p = again.phases.find((x) => x.at === ph.at && x.kind === ph.kind);
    if (p.sent) continue;
    p.sent = true;
    await env.SUBS.put('timer', JSON.stringify(again));
    await pushAll(env, timerMessage(env, again, ph), { ttl: 300 });
  }
}

// ---------------------------------------------------------------- cron
async function tick(env, when) {
  const { date, time } = localNow(when);
  const plan = await (await fetch(env.PLAN_URL, { cf: { cacheTtl: 60 } })).json();
  const items = [...plan.items, ...(await unseal(env, plan.sealed))];
  const starting = items.filter((i) => i.date === date && i.start === time);
  if (!starting.length) return;
  const done = await doneIds(env);
  for (const item of starting) {
    if (done.has(item.id)) continue;
    await pushAll(env, messageFor(env, item, plan));
  }
}

// ---------------------------------------------------------------- http
function cors(env, req) {
  const origin = req.headers.get('Origin') || '';
  const allowed = env.ALLOWED_ORIGINS.split(',').map((s) => s.trim());
  return {
    'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

const json = (body, status, headers) =>
  new Response(JSON.stringify(body), { status, headers: { ...headers, 'Content-Type': 'application/json' } });

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.all([tick(env, new Date(event.scheduledTime)), timerTick(env, event.scheduledTime)]));
  },

  async fetch(req, env) {
    const h = cors(env, req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    const { pathname } = new URL(req.url);

    if (req.method === 'GET' && pathname === '/vapid') return json({ publicKey: env.VAPID_PUBLIC_KEY }, 200, h);

    if (req.method === 'POST' && ['/subscribe', '/unsubscribe', '/test', '/timer/start', '/timer/stop', '/timer/state'].includes(pathname)) {
      let body;
      try { body = await req.json(); } catch { return json({ error: 'bad json' }, 400, h); }
      if (!(await ownerFromToken(env, body.idToken))) return json({ error: 'not allowed' }, 403, h);

      if (pathname === '/subscribe') {
        const sub = body.subscription;
        if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return json({ error: 'bad subscription' }, 400, h);
        await env.SUBS.put(`sub:${await sha(sub.endpoint)}`, JSON.stringify(sub));
        const status = await pushAll(env, {
          title: 'Notifications are on ✅', body: "You'll get a notification when each block starts.",
          tag: 'welcome', url: env.SITE_URL,
        });
        return json({ ok: status.every((c) => c < 300), status }, 200, h);
      }
      if (pathname === '/timer/start') {
        const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
        const { w, b, n } = body;
        if (!int(w, 1, 180) || !int(b, 1, 60) || !int(n, 1, 12)) return json({ error: 'bad timer' }, 400, h);
        const title = String(body.title || 'Focus').slice(0, 200);
        const url = typeof body.url === 'string' && body.url.startsWith(env.SITE_URL) ? body.url : env.SITE_URL;
        const timer = buildTimer({ title, url, w, b, n }, Date.now());
        await env.SUBS.put('timer', JSON.stringify(timer));
        const status = await pushAll(env, timerMessage(env, timer, { kind: 'start', round: 1 }), { ttl: 300 });
        return json({ ok: true, timer, status }, 200, h);
      }
      if (pathname === '/timer/stop') {
        await env.SUBS.delete('timer');
        return json({ ok: true }, 200, h);
      }
      if (pathname === '/timer/state') {
        const timer = await env.SUBS.get('timer', 'json');
        const live = timer && timer.phases.some((p) => !p.sent) ? timer : null;
        return json({ timer: live, now: Date.now() }, 200, h);
      }
      if (pathname === '/unsubscribe') {
        if (body.endpoint) await env.SUBS.delete(`sub:${await sha(body.endpoint)}`);
        return json({ ok: true }, 200, h);
      }
      const status = await pushAll(env, { title: 'Test notification', body: 'Notifications are working.', tag: 'test', url: env.SITE_URL });
      return json({ ok: status.every((c) => c < 300), status }, 200, h);
    }
    return json({ error: 'not found' }, 404, h);
  },
};
