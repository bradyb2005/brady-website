// The Voice UBCO: emails a singer when a host changes their details.
// The page posts { pid, fields } with the host's Firebase sign-in token. This worker never trusts the page:
// it reads Firestore *as that person*, so the database rules decide whether they're a host,
// and it looks up the singer's email itself. Only the field names (from a fixed list) go in the email, never the answers.

const LABELS = {
  email: 'Email', groupSize: 'Group size', first: 'First name', last: 'Last name', pronouns: 'Pronouns', hometown: 'Hometown', flag: 'Flag',
  studentNumber: 'Student number', captain: 'Team captain', captainName: 'Team captain name', song: 'Song', artist: 'Original artist',
  karafun: 'KaraFun', kfFound: 'Song found on KaraFun', key: 'Key', tempo: 'Tempo', trackLink: 'Backing track', about: 'About you',
  timing: 'When you perform', instagram: 'Instagram', photos: 'Photos',
};
const EMAIL_RE = /^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$/;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allowed = env.ALLOWED_ORIGINS.split(',').map((s) => s.trim()).includes(origin);
    const cors = { 'Access-Control-Allow-Origin': allowed ? origin : 'null', 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', Vary: 'Origin' };
    const reply = (status, msg) => new Response(JSON.stringify({ ok: status === 200, msg }), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!allowed) return reply(403, 'origin');
    if (req.method !== 'POST') return reply(405, 'method');

    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\b\s*/i, '').trim();
    let body;
    try { body = await req.json(); } catch { return reply(400, 'body'); }
    const pid = String(body?.pid || '');
    const fields = [...new Set(Array.isArray(body?.fields) ? body.fields : [])].filter((k) => typeof k === 'string' && LABELS[k]).slice(0, 40);
    if (!token || !/^[\w-]{1,64}$/.test(pid) || !fields.length) return reply(400, 'input');

    const read = (path) => fetch(`https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT}/databases/(default)/documents/${path}`,
      { headers: { Authorization: `Bearer ${token}` } });
    // voice/hosts can only be read by hosts (404 = it doesn't exist yet, which only the main host could know)
    const hosts = await read('voice/hosts');
    if (!(hosts.ok || hosts.status === 404)) return reply(403, 'not a host');
    const singer = await read(`voiceSingers/${pid}`);
    if (!singer.ok) return reply(404, 'singer');
    const f = (await singer.json()).fields || {};
    const to = f.email?.stringValue || f.loginEmail?.stringValue || '';
    if (!EMAIL_RE.test(to)) return reply(422, 'no email');
    const first = f.first?.stringValue || '';
    const list = [...new Set(fields.map((k) => LABELS[k]))];

    const text = `Hi${first ? ` ${first}` : ''},\n\nThe SUO Karaoke Club updated your details for The Voice UBCO: ${list.join(', ')}.\n\n`
      + `Sign in to see them: ${env.SITE_URL}\n\nIf something looks wrong, reply to the club or contact them on Instagram.`;
    const html = `<p>Hi${first ? ` ${esc(first)}` : ''},</p><p>The SUO Karaoke Club updated your details for <b>The Voice UBCO</b>:</p>`
      + `<ul>${list.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`
      + `<p><a href="${esc(env.SITE_URL)}">Sign in to see them</a>. The changes are highlighted when you tap <b>View details</b>.</p>`
      + `<p style="color:#666">If something looks wrong, contact the club.</p>`;
    const sent = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.FROM, to: [to], subject: 'Your details for The Voice UBCO were updated', text, html }),
    });
    return sent.ok ? reply(200, 'sent') : reply(502, 'mail');
  },
};
