// The Voice UBCO 2027: the show's rules, kept apart from the page so they can be tested in a second.
// Nothing here reads the page, the database or the clock: voice.js passes in what each one needs.
// Tests: tests/voice-show.test.js  (node --test tests/)

// ---------------------------------------------------------------- numbers
export const fmt = (n, d = 2) => (n == null || Number.isNaN(n) ? '–' : Number(n).toFixed(d));
export const r2 = (n) => (n == null ? null : Math.round(n * 100) / 100);
// 75 -> "1:15"
export const mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

// ---------------------------------------------------------------- judges
// Judges saved before photos existed have no id. Give them one that never changes (from their email),
// so a photo uploaded for them is still found after the page redraws.
export function judgeId(j) {
  if (j.id) return j.id;
  let h = 5381;
  for (const c of String(j.email || j.name || '').toLowerCase()) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0;
  return 'j' + h.toString(36);
}
// "Introducing your judges": step 0 is the heading, then one step per judge. Returns the new step, or null if it can't move.
export function judgesStep(n, step, dir) {
  const i = Math.max(0, Math.min(n, (step || 0) + dir));
  return i === (step || 0) ? null : i;
}

// ---------------------------------------------------------------- scoring
// Final score = weighted average of each judge's score and the audience's average (which counts as one judge).
// voters: the uids still checked in (removed people's votes don't count).
export function scoreFor(pid, { votes = [], jscores = [], judges = [], audienceWeight, voters }) {
  const vs = votes.filter((v) => v.pid === pid && voters.has(v.uid));
  const audienceAvg = vs.length ? vs.reduce((s, v) => s + v.score, 0) / vs.length : null;
  const js = judges.map((j) => {
    const s = jscores.find((x) => x.pid === pid && x.email === j.email);
    return { id: judgeId(j), name: j.name, email: j.email, weight: Number(j.weight ?? 1), score: s ? s.score : null, note: s?.note || '' };
  });
  const aw = Number(audienceWeight ?? 1);
  let num = 0, den = 0;
  for (const j of js) if (j.score != null && j.weight > 0) { num += j.weight * j.score; den += j.weight; }
  if (audienceAvg != null && aw > 0) { num += aw * audienceAvg; den += aw; }
  const final = den ? num / den : null;
  const complete = js.every((j) => j.score != null || j.weight === 0) && (audienceAvg != null || aw === 0);
  return { pid, audienceAvg, audienceVotes: vs.length, judges: js, final, complete };
}
// How many people gave each score 0-10 (the host's bar chart)
export function voteCounts(votes, pid, voters) {
  const counts = Array(11).fill(0);
  for (const v of votes) if (v.pid === pid && voters.has(v.uid)) counts[v.score]++;
  return counts;
}

// ---------------------------------------------------------------- running order
// The next singer who hasn't been on yet: after the current one, else from the top
export function nextPerformer(performers, current, opened = []) {
  const i = performers.findIndex((p) => p.id === current);
  return performers.slice(i + 1).find((p) => !opened.includes(p.id)) || performers.find((p) => !opened.includes(p.id));
}

// ---------------------------------------------------------------- results finale
export const PLACE = { 1: '1st', 2: '2nd', 3: '3rd' };
// Everyone who has sung, best first (the audience average breaks a tie). score: pid -> scoreFor result
export function ranking(performers, opened, score) {
  return performers.filter((p) => opened.includes(p.id)).map((p) => ({ p, s: score(p.id) }))
    .sort((a, b) => (b.s.final ?? -1) - (a.s.final ?? -1) || (b.s.audienceAvg ?? -1) - (a.s.audienceAvg ?? -1));
}
// What gets locked in: the top 10 and top 5 in running order (so they give nothing away), and the top 3 by place
export function buildFinale(order, rankedIds) {
  const inOrder = (n) => order.filter((id) => rankedIds.slice(0, n).includes(id));
  return { top10: rankedIds.length > 10 ? inOrder(10) : [], top5: rankedIds.length > 5 ? inOrder(5) : [], places: rankedIds.slice(0, 3) };
}
// What the host is warned about before locking it in. ranked: from ranking()
export function finaleWarnings(ranked, votingOpen) {
  const warn = [];
  const unfinished = ranked.filter((r) => !r.s.complete).map((r) => r.p.name);
  if (unfinished.length) warn.push(`Still missing scores for: ${unfinished.join(', ')}.`);
  for (const n of [10, 5, 3, 2, 1]) {
    const a = ranked[n - 1], b = ranked[n];
    if (a && b && a.s.final != null && r2(a.s.final) === r2(b.s.final)) warn.push(`Tie for ${n === 1 ? '1st' : `the top ${n}`}: ${a.p.name} and ${b.p.name} (${fmt(a.s.final)}). The audience average decides it unless you change a score.`);
  }
  if (votingOpen) warn.push('Voting is still open for the current singer; it will close.');
  return warn;
}
// Slides: results coming shortly, top 10, top 5, 3rd, 2nd, 1st, thank you (the top lists only when there are more singers than that)
export function finaleSteps(f = {}) {
  return ['soon', ...(f.top10?.length ? ['top10'] : []), ...(f.top5?.length ? ['top5'] : []),
    ...[3, 2, 1].filter((n) => f.places?.[n - 1]).map((n) => `p${n}`), 'thanks'];
}
// How many reveals a slide has: each name on the top lists, the winner on a place slide
export function finaleItems(f = {}, step) {
  return step === 'top10' ? f.top10.length : step === 'top5' ? f.top5.length : /^p\d$/.test(step) ? 1 : 0;
}
export const finalePid = (f = {}, step, k) => (step === 'top10' ? f.top10[k] : step === 'top5' ? f.top5[k] : f.places?.[Number(step[1]) - 1]);
// One click = one reveal, then on to the next slide. Returns the new { step, shown }, or null at either end.
export function finaleMove(f, step, shown, dir) {
  const steps = finaleSteps(f);
  let i = step || 0, k = shown || 0;
  if (dir > 0) {
    if (k < finaleItems(f, steps[i])) k++;
    else if (i + 1 < steps.length) { i++; k = 0; } else return null;
  } else if (k > 0) k--;
  else if (i > 0) { i--; k = finaleItems(f, steps[i]); } else return null;
  return { step: i, shown: k };
}
// The host's label for a slide. nameOf: pid -> name
export function finaleStepLabel(f, step, shown, nameOf) {
  if (step === 'soon') return 'Results coming shortly';
  if (step === 'thanks') return 'Thank you for attending';
  if (step === 'top10' || step === 'top5') return `The top ${step.slice(3)} (${shown} of ${finaleItems(f, step)} shown)`;
  const n = Number(step[1]);
  return shown ? `${PLACE[n]} place: ${nameOf(finalePid(f, step, 0))}` : `${PLACE[n]} place (winner hidden)`;
}
// What the host's next click does
export function finaleNextLabel(f, step, shown, nameOf) {
  const steps = finaleSteps(f), i = step || 0, k = shown || 0, cur = steps[i];
  if (k < finaleItems(f, cur)) {
    const name = nameOf(finalePid(f, cur, k));
    return /^p\d$/.test(cur) ? `Reveal ${PLACE[cur[1]]} place: ${name}` : `Reveal ${name} (${k + 1} of ${finaleItems(f, cur)})`;
  }
  if (i + 1 >= steps.length) return '';
  const n = steps[i + 1];
  return n === 'thanks' ? 'Next: Thank you slide' : n === 'top10' || n === 'top5' ? `Next: The top ${n.slice(3)} slide` : /^p\d$/.test(n) ? `Next: ${PLACE[n[1]]} place slide` : 'Next';
}

// ---------------------------------------------------------------- timers
export const cleanBreakMins = (v) => { const n = Math.round(Number(v)); return n >= 1 && n <= 90 ? n : null; };
export const cleanVoteSecs = (v) => { const n = Math.round(Number(v)); return String(v).trim() !== '' && n >= 0 && n <= 600 ? n : null; };
// Seconds left to vote, or null when there's no timer running
export const secondsLeft = (phase, endsAtMs, now) => (phase === 'voting' && endsAtMs ? Math.max(0, Math.ceil((endsAtMs - now) / 1000)) : null);
// Intermission: "We'll resume the show in about 5 minutes!" (ms: time left, or null when no end was set)
export function resumeText(ms) {
  if (ms == null) return 'in a few minutes';
  if (ms <= 0) return 'any moment now';
  const m = Math.ceil(ms / 60000);
  return m <= 1 ? 'in about a minute' : `in about ${m} minutes`;
}
// Countdown to the show: "3d 4h 05m", "2h 05m 09s" or "4:09"
export function untilText(ms, now) {
  const left = Math.max(0, ms - now), s = Math.floor(left / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const two = (n) => String(n).padStart(2, '0');
  return d ? `${d}d ${h}h ${two(m)}m` : h ? `${h}h ${two(m)}m ${two(sec)}s` : `${m}:${two(sec)}`;
}

// ---------------------------------------------------------------- flags
export const hasFlag = (t) => /[\u{1F1E6}-\u{1F1FF}]{2}/u.test(t);
export const codeToFlag = (code) => String.fromCodePoint(...[...code].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));

// ---------------------------------------------------------------- audio balance
// Turn a clip down so its loudness (dB, quiet parts ignored) matches the target. Never turned up (that would distort).
export const levelGain = (db, target) => (db == null || !Number.isFinite(db) ? 1 : Math.min(1, 10 ** ((target - db) / 20)));
// The host's slider for a clip (0 to 1, default 1)
export const manualVol = (volumes, key) => Math.max(0, Math.min(1, Number(volumes?.[key] ?? 1)));

// ---------------------------------------------------------------- pre-show slides
// Each slide's length in seconds: its own, else the "all slides" length (10 by default), at least 3
export const slideAll = (secs) => Math.max(3, Number(secs?.all) || 10);
export const slideSecs = (secs, id) => Math.max(3, Number(secs?.[id]) || slideAll(secs));
// The slides that run, in order: switched on and with something to show. has: id -> bool, secsFor: id -> seconds
export function cycleList(ids, off, has, secsFor) {
  const list = ids.filter((id) => !off.includes(id) && has(id)).map((id) => ({ id, secs: secsFor(id) }));
  return list.length ? list : [{ id: 'welcome', secs: 60 }];
}
// Which slide is up, this many seconds after the slides started
export function cycleAt(list, elapsed) {
  const total = list.reduce((a, x) => a + x.secs, 0);
  let t = elapsed % total;
  if (t < 0) t += total;
  for (const x of list) { if (t < x.secs) return x; t -= x.secs; }
  return list[0];
}
// Where a slide starts in the loop, in seconds (null if it isn't running)
export function cycleOffset(list, id) {
  let t = 0;
  for (const x of list) { if (x.id === id) return t; t += x.secs; }
  return null;
}
// The slide on screen and how far into it (0 to 1). Paused on a slide that's running: that slide, held at its start.
export function cycleState(list, elapsed, pausedId) {
  if (pausedId && cycleOffset(list, pausedId) != null) return { ...list.find((x) => x.id === pausedId), into: 0, paused: true };
  const cur = cycleAt(list, elapsed);
  const total = list.reduce((a, x) => a + x.secs, 0);
  let t = ((elapsed % total) + total) % total;
  const start = cycleOffset(list, cur.id);
  return { ...cur, into: Math.min(1, Math.max(0, (t - start) / cur.secs)), paused: false };
}
// To show slide id from now on, the slides' start time moves to (now - its offset). unit: ms in a slide "second"
export const cycleStartFor = (list, id, now, unit = 1000) => now - (cycleOffset(list, id) ?? 0) * unit;

// How many to a row, and how big (vh) each circle can be, for n circles
export function circleGrid(n, oneRowMax, oneRowUpTo = 5) {
  const rows = n <= oneRowUpTo ? 1 : n <= 10 ? 2 : 3, cols = Math.ceil(n / rows);
  return `--cols:${cols};--d:min(${rows === 1 ? oneRowMax : rows === 2 ? oneRowMax * 0.55 : oneRowMax * 0.38}vh, calc((82vw - ${cols - 1} * 3vw) / ${cols}))`;
}
