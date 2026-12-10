// The Voice sign-up form: the checks that don't need the page, kept here so tests/ can run them.

export const splitName = (name) => { const t = String(name || '').trim().replace(/\s+/g, ' '); const k = t.indexOf(' '); return k < 0 ? [t, ''] : [t.slice(0, k), t.slice(k + 1)]; };

// The info text saved before 10 Dec 2026 was the old default, so it counts as "not changed"
export const isOldDefault = (t) => /tie-breaker: We will call up the tied competitors/.test(t || '') && /not be more than 5 minutes long/.test(t || '');

// Key and tempo sliders: 0 in the middle
export const keyNum = (k) => { const n = parseInt(String(k ?? '').replace('−', '-'), 10); return Number.isFinite(n) ? Math.max(-6, Math.min(6, n)) : 0; };
export const tempoNum = (t) => { const n = parseInt(String(t ?? '').replace('−', '-'), 10); return Number.isFinite(n) ? Math.max(-50, Math.min(50, Math.round(n / 5) * 5)) : 0; };
export const keyText = (n) => (n === 0 ? '0 (Original Key)' : n > 0 ? `+${n}` : String(n));
export const tempoText = (n) => (n === 0 ? '0% (Original tempo)' : `${n > 0 ? '+' : ''}${n}%`);

// KaraFun: karafun-songs.txt has one "Title<TAB>Artist" per line
export const kfNorm = (t) => String(t || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/\(.*?\)|\[.*?\]/g, ' ')
  .replace(/&/g, ' and ').replace(/\b(feat|ft|featuring)\b.*$/, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
export const artistMatch = (a, b) => !a || !b || a === b || a.includes(b) || b.includes(a);
export const parseSongList = (text) => String(text).split('\n').filter(Boolean)
  .map((l) => { const [title, artist = ''] = l.split('\t'); return { title, artist, nt: kfNorm(title), na: kfNorm(artist) }; });
// The first song with this title whose artist matches (any artist when none is given)
export const findSong = (list, song, artist) => { const ns = kfNorm(song), na = kfNorm(artist); return list.find((x) => x.nt === ns && artistMatch(x.na, na)) || null; };
// Up to 8 suggestions: titles that start with what they typed first, then titles that contain it
export function suggestFor(list, typed, max = 8) {
  const q = kfNorm(typed);
  if (q.length < 2) return [];
  const starts = [], has = [];
  for (const x of list) { if (x.nt.startsWith(q)) starts.push(x); else if (has.length < max && x.nt.includes(q)) has.push(x); if (starts.length >= max) break; }
  return [...starts, ...has].slice(0, max);
}

// Instagram: accept "@name", "name" or a profile link, and check the username's shape
export const igClean = (raw) => String(raw || '').trim().replace(/^@+/, '').replace(/^https?:\/\/(www\.)?instagram\.com\//i, '').replace(/[/?#].*$/, '');
const IG_RE = /^(?!.*\.\.)(?!\.)(?!.*\.$)[a-z0-9._]{1,30}$/i;
export function igCheck(raw) {
  const u = igClean(raw);
  if (!u) return { ok: true, empty: true, user: '', msg: '' };
  if (IG_RE.test(u)) return { ok: true, user: u, msg: '✓ Looks like a valid username.' };
  return { ok: false, user: u, msg: u.length > 30 ? 'Instagram usernames are 30 characters at most.'
    : 'Instagram usernames only use letters, numbers, periods and underscores (no spaces, and no period at the start or end or two in a row).' };
}

// "Import emails": one singer per line, names optional. haveEmails = emails already in the list (lowercase).
export function parseImport(text, haveEmails = new Set()) {
  const seen = new Set(), rows = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/[^\s,;<>()"'\t]+@[^\s,;<>()"'\t]+\.[a-z]{2,}/i);
    if (!m) continue;
    const email = m[0].toLowerCase();
    if (seen.has(email)) continue;
    seen.add(email);
    // Whatever else is on the line is the name: "First, Last, email", "First Last <email>", or columns from a sheet
    const parts = line.replace(m[0], '\t').split(/[\t,;]/).map((x) => x.replace(/[<>()"]/g, '').trim()).filter((x) => x && !/@/.test(x));
    let first = '', last = '';
    if (parts.length >= 2) [first, last] = parts;
    else if (parts.length === 1) [first, last] = splitName(parts[0]);
    rows.push({ email, first: first.slice(0, 30), last: last.slice(0, 30), dup: haveEmails.has(email) });
  }
  return rows;
}
