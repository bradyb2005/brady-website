// Study plan notifier (Cloudflare Worker).
// - Every minute (cron), finds plan blocks starting now and sends a Web Push to the owner's devices,
//   skipping blocks already checked off.
// - HTTP API used by the study plan page:
//     GET  /vapid        -> { publicKey }
//     POST /subscribe    { idToken, subscription }  (owner only; sends a confirmation push)
//     POST /unsubscribe  { idToken, endpoint }
//     POST /test         { idToken }                 (owner only; sends a test push to every device)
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

const vapidFor = (env) => ({ subject: env.VAPID_SUBJECT, publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY });

async function pushAll(env, message) {
  const vapid = vapidFor(env);
  const results = [];
  for (const { key, sub } of await subscriptions(env)) {
    // No Topic header: Apple's push service rejects it (BadWebPushTopic).
    try {
      const res = await sendPush(sub, message, vapid);
      if (res.status === 404 || res.status === 410) await env.SUBS.delete(key); // device unsubscribed
      results.push(res.status);
    } catch {
      results.push(0);
    }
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
  const h = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
  if (allowed.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

const json = (body, status, headers) =>
  new Response(JSON.stringify(body), { status, headers: { ...headers, 'Content-Type': 'application/json' } });

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env, new Date(event.scheduledTime)));
  },

  async fetch(req, env) {
    const h = cors(env, req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    const { pathname } = new URL(req.url);

    if (req.method === 'GET' && pathname === '/vapid') return json({ publicKey: env.VAPID_PUBLIC_KEY }, 200, h);

    if (req.method === 'POST' && ['/subscribe', '/unsubscribe', '/test'].includes(pathname)) {
      let body;
      try { body = await req.json(); } catch { return json({ error: 'bad json' }, 400, h); }
      if (!(await ownerFromToken(env, body.idToken))) return json({ error: 'not allowed' }, 403, h);

      if (pathname === '/subscribe') {
        const sub = body.subscription;
        if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return json({ error: 'bad subscription' }, 400, h);
        await env.SUBS.put(`sub:${await sha(sub.endpoint)}`, JSON.stringify(sub));
        let code = 0;
        try {
          const res = await sendPush(sub, {
            title: 'Notifications are on ✅', body: "You'll get a notification when each block starts.",
            tag: 'welcome', url: env.SITE_URL,
          }, vapidFor(env));
          code = res.status;
        } catch {}
        return json({ ok: code >= 200 && code < 300, status: [code] }, 200, h);
      }
      if (pathname === '/unsubscribe') {
        if (body.endpoint) await env.SUBS.delete(`sub:${await sha(body.endpoint)}`);
        return json({ ok: true }, 200, h);
      }
      const status = await pushAll(env, { title: 'Test notification', body: 'Notifications are working.', tag: 'test', url: env.SITE_URL });
      return json({ ok: status.length > 0 && status.every((c) => c >= 200 && c < 300), status }, 200, h);
    }
    return json({ error: 'not found' }, 404, h);
  },
};
