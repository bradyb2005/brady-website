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

// Backing track upload: audio only, up to 30 MB. Returns the content type to store it with.
export const TRACK_MAX_MB = 30;
const TRACK_TYPES = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac', aiff: 'audio/aiff', aif: 'audio/aiff' };
export function checkTrackFile({ name = '', size = 0, type = '' } = {}) {
  const ext = String(name).toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || '';
  const contentType = TRACK_TYPES[ext] || (/^audio\//.test(type) ? type : '');
  if (!contentType) return { ok: false, msg: 'That isn\'t an audio file. Upload an MP3, M4A or WAV of your song.' };
  if (size > TRACK_MAX_MB * 1024 * 1024) return { ok: false, msg: `That file is ${(size / 1048576).toFixed(0)} MB; the limit is ${TRACK_MAX_MB} MB. An MP3 of your song is usually under 10 MB.` };
  if (!size) return { ok: false, msg: 'That file is empty.' };
  return { ok: true, contentType, ext };
}
export const fileSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

// Song length: from MusicBrainz recordings, skipping live versions, remixes and the like; the middle value of the rest (seconds)
const ALT_VERSION = /\b(live|remix|mix|acoustic|demo|instrumental|karaoke|edit|version|session|reprise|cover|unplugged|orchestral)\b/i;
export function pickLength(recordings, song, artist) {
  const ns = kfNorm(song), na = kfNorm(artist);
  const lens = (recordings || []).filter((r) => r.length && !ALT_VERSION.test(r.title || '') && !ALT_VERSION.test(r.disambiguation || '')
      && kfNorm(r.title) === ns && artistMatch(kfNorm((r['artist-credit'] || []).map((c) => `${c.name}${c.joinphrase || ''}`).join('')), na))
    .map((r) => r.length / 1000).sort((a, b) => a - b);
  if (!lens.length) return null;
  const m = lens.length >> 1;
  return Math.round(lens.length % 2 ? lens[m] : (lens[m - 1] + lens[m]) / 2);
}
// 270 -> "4m 30s", 240 -> "4m" (to the nearest 5 seconds)
export function fmtLength(sec) {
  const s = Math.round(sec / 5) * 5, m = Math.floor(s / 60), r = s % 60;
  return r ? `${m}m ${r}s` : `${m}m`;
}
export const SONG_LIMIT = 240;
export const lengthWarning = (sec) => (sec != null && Math.round(sec / 5) * 5 > SONG_LIMIT
  ? `⚠️ The original recording is about ${fmtLength(sec)}. If the KaraFun version is over 4m, you'll need to pick a different song.` : '');
export const musicBrainzUrl = (song, artist) => {
  const q = (t) => String(t).replace(/["\\]/g, ' ');
  return `https://musicbrainz.org/ws/2/recording?fmt=json&limit=40&query=${encodeURIComponent(`recording:"${q(song)}" AND artist:"${q(artist)}" AND status:official AND video:false`)}`;
};
