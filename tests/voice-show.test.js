// The Voice show rules: scoring, running order, the results finale, timers, audio balance and the pre-show slides.
// Run all tests with:  node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../projects/the-voice/show-logic.js';

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg ?? ''} expected ${b}, got ${a}`);
const singers = (n) => Array.from({ length: n }, (_, i) => ({ id: `p${i + 1}`, name: `Singer ${i + 1}` }));
const ids = (list) => list.map((p) => p.id);

// ---------------------------------------------------------------- judges
test('a judge keeps the id they have, or gets one from their email that never changes', () => {
  assert.equal(L.judgeId({ id: 'abc', email: 'x@y.z' }), 'abc');
  const a = L.judgeId({ email: 'Judge@Example.com' });
  assert.equal(a, L.judgeId({ email: 'judge@example.com', name: 'Other name' }));
  assert.match(a, /^j[0-9a-z]+$/);
  assert.notEqual(a, L.judgeId({ email: 'judge2@example.com' }));
  assert.equal(L.judgeId({ name: 'No Email' }), L.judgeId({ name: 'no email' }));
});

test('introducing the judges: one step per judge, stops at both ends', () => {
  assert.equal(L.judgesStep(4, 0, 1), 1);
  assert.equal(L.judgesStep(4, undefined, 1), 1);
  assert.equal(L.judgesStep(4, 4, 1), null);
  assert.equal(L.judgesStep(4, 0, -1), null);
  assert.equal(L.judgesStep(4, 2, -1), 1);
  assert.equal(L.judgesStep(0, 0, 1), null);
});

// ---------------------------------------------------------------- scoring
const J = [{ email: 'a@x', name: 'A' }, { email: 'b@x', name: 'B' }, { email: 'c@x', name: 'C' }, { email: 'd@x', name: 'D' }];
const js = (pid, ...scores) => scores.map((score, i) => ({ pid, email: J[i].email, score, note: `n${i}` }));
const vs = (pid, ...scores) => scores.map((score, i) => ({ pid, uid: `u${i}`, score }));
const everyone = new Set(['u0', 'u1', 'u2', 'u3', 'u4', 'u5']);

test('final score: four judges and the audience average, all weighted 1, is (J1+J2+J3+J4+avg)/5', () => {
  const s = L.scoreFor('p1', { judges: J, jscores: js('p1', 8, 7, 9, 6), votes: vs('p1', 10, 6, 8), voters: everyone });
  assert.equal(s.audienceAvg, 8);
  assert.equal(s.audienceVotes, 3);
  near(s.final, (8 + 7 + 9 + 6 + 8) / 5);
  assert.equal(s.complete, true);
  assert.deepEqual(s.judges.map((j) => [j.name, j.score, j.weight, j.note]), [['A', 8, 1, 'n0'], ['B', 7, 1, 'n1'], ['C', 9, 1, 'n2'], ['D', 6, 1, 'n3']]);
});

test('weights: a judge worth 2 counts twice, weight 0 is left out, audience weight changes its share', () => {
  const judges = [{ ...J[0], weight: 2 }, { ...J[1], weight: 0 }];
  const s = L.scoreFor('p1', { judges, jscores: js('p1', 9, 1), votes: vs('p1', 6), voters: everyone, audienceWeight: 1 });
  near(s.final, (2 * 9 + 6) / 3);
  const s2 = L.scoreFor('p1', { judges, jscores: js('p1', 9, 1), votes: vs('p1', 6), voters: everyone, audienceWeight: 0 });
  near(s2.final, 9);
  assert.equal(s2.complete, true, 'a weight-0 judge and a weight-0 audience are not waited for');
  const s3 = L.scoreFor('p1', { judges: [J[0]], jscores: js('p1', 9), votes: vs('p1', 6), voters: everyone, audienceWeight: '3' });
  near(s3.final, (9 + 3 * 6) / 4);
});

test('scores still missing: the final uses what is in, and it is not complete', () => {
  const s = L.scoreFor('p1', { judges: J, jscores: js('p1', 8, 6), votes: [], voters: everyone });
  near(s.final, 7);
  assert.equal(s.audienceAvg, null);
  assert.equal(s.complete, false);
  const none = L.scoreFor('p1', { judges: J, jscores: [], votes: [], voters: everyone });
  assert.equal(none.final, null);
});

test("votes from people who were removed, and other singers' votes, don't count", () => {
  const votes = [...vs('p1', 10, 2), { pid: 'p2', uid: 'u0', score: 1 }];
  const s = L.scoreFor('p1', { judges: [], votes, voters: new Set(['u0']) });
  assert.equal(s.audienceAvg, 10);
  assert.equal(s.audienceVotes, 1);
  near(s.final, 10);
});

test("a judge's score for one singer isn't used for another", () => {
  const s = L.scoreFor('p2', { judges: J, jscores: js('p1', 10, 10, 10, 10), votes: [], voters: everyone });
  assert.equal(s.final, null);
});

test('the bar chart counts each score 0-10, members only', () => {
  const votes = [...vs('p1', 10, 10, 3), { pid: 'p1', uid: 'gone', score: 5 }, { pid: 'p2', uid: 'u0', score: 7 }];
  const c = L.voteCounts(votes, 'p1', everyone);
  assert.equal(c.length, 11);
  assert.equal(c[10], 2);
  assert.equal(c[3], 1);
  assert.equal(c[5], 0);
  assert.equal(c[7], 0);
});

// ---------------------------------------------------------------- running order
test('next singer: the one after the current who has not sung, else the first who has not', () => {
  const list = singers(5);
  assert.equal(L.nextPerformer(list, null, []).id, 'p1');
  assert.equal(L.nextPerformer(list, 'p2', ['p1', 'p2']).id, 'p3');
  assert.equal(L.nextPerformer(list, 'p2', ['p1', 'p2', 'p3']).id, 'p4');
  assert.equal(L.nextPerformer(list, 'p5', ['p2', 'p5']).id, 'p1', 'wraps back to the top for anyone skipped');
  assert.equal(L.nextPerformer(list, 'p5', ids(list)), undefined);
});

// ---------------------------------------------------------------- results finale
const scored = (finals) => (pid) => ({ final: finals[pid]?.[0] ?? null, audienceAvg: finals[pid]?.[1] ?? null, complete: true });

test('ranking: only those who sang, best first, the audience average breaks a tie', () => {
  const list = singers(4);
  const r = L.ranking(list, ['p1', 'p2', 'p3'], scored({ p1: [7, 5], p2: [8, 6], p3: [7, 9], p4: [10, 10] }));
  assert.deepEqual(r.map((x) => x.p.id), ['p2', 'p3', 'p1']);
  const r2 = L.ranking(list, ['p1', 'p2'], scored({ p2: [6, 6] }));
  assert.deepEqual(r2.map((x) => x.p.id), ['p2', 'p1'], 'no score goes last');
});

test('finale with 12 singers: top 10 and top 5 in running order, places by rank', () => {
  const order = ids(singers(12));
  const ranked = ['p6', 'p10', 'p2', 'p12', 'p4', 'p8', 'p1', 'p3', 'p5', 'p7', 'p9', 'p11'];
  const f = L.buildFinale(order, ranked);
  assert.deepEqual(f.top10, ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p10', 'p12']);
  assert.ok(!f.top10.includes('p9') && !f.top10.includes('p11'), 'the bottom two are not in the top 10');
  assert.deepEqual(f.top5, ['p2', 'p4', 'p6', 'p10', 'p12']);
  assert.deepEqual(f.places, ['p6', 'p10', 'p2']);
});

test('small shows skip the top lists they would give away', () => {
  assert.deepEqual(L.buildFinale(['a', 'b', 'c', 'd', 'e'], ['c', 'a', 'e', 'b', 'd']), { top10: [], top5: [], places: ['c', 'a', 'e'] });
  const six = L.buildFinale(['a', 'b', 'c', 'd', 'e', 'f'], ['f', 'e', 'd', 'c', 'b', 'a']);
  assert.deepEqual(six.top10, []);
  assert.deepEqual(six.top5, ['b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(L.buildFinale(['a', 'b'], ['b', 'a']).places, ['b', 'a']);
});

test('finale slides: soon, top 10, top 5, 3rd, 2nd, 1st, thanks (only the ones there are)', () => {
  const f = { top10: ids(singers(10)), top5: ids(singers(5)), places: ['p1', 'p2', 'p3'] };
  assert.deepEqual(L.finaleSteps(f), ['soon', 'top10', 'top5', 'p3', 'p2', 'p1', 'thanks']);
  assert.deepEqual(L.finaleSteps({ top10: [], top5: [], places: ['a', 'b'] }), ['soon', 'p2', 'p1', 'thanks']);
  assert.deepEqual(L.finaleSteps(undefined), ['soon', 'thanks']);
  assert.equal(L.finaleItems(f, 'top10'), 10);
  assert.equal(L.finaleItems(f, 'p2'), 1);
  assert.equal(L.finaleItems(f, 'soon'), 0);
  assert.equal(L.finalePid(f, 'top5', 2), 'p3');
  assert.equal(L.finalePid(f, 'p1', 0), 'p1');
  assert.equal(L.finalePid(f, 'p3', 0), 'p3');
});

test('finale clicks: one reveal per click, back undoes one, both ends stop', () => {
  const f = { top10: ids(singers(10)), top5: ids(singers(5)), places: ['p1', 'p2', 'p3'] };
  let pos = { step: 0, shown: 0 }, clicks = 0;
  const seen = [];
  for (;;) {
    const n = L.finaleMove(f, pos.step, pos.shown, 1);
    if (!n) break;
    pos = n; clicks++;
    seen.push(`${L.finaleSteps(f)[pos.step]}:${pos.shown}`);
  }
  // soon→top10, 10 reveals, →top5, 5 reveals, →3rd, reveal, →2nd, reveal, →1st, reveal, →thanks
  assert.equal(clicks, 1 + 10 + 1 + 5 + 1 + 1 + 1 + 1 + 1 + 1 + 1);
  assert.deepEqual(seen.slice(0, 3), ['top10:0', 'top10:1', 'top10:2']);
  assert.equal(seen.at(-1), 'thanks:0');
  assert.deepEqual(L.finaleMove(f, 1, 3, -1), { step: 1, shown: 2 }, 'back hides the last reveal');
  assert.deepEqual(L.finaleMove(f, 2, 0, -1), { step: 1, shown: 10 }, 'back from a new slide shows the last one fully revealed');
  assert.equal(L.finaleMove(f, 0, 0, -1), null);
});

test("the host's finale labels say what is showing and what the next click reveals", () => {
  const names = { p1: 'Ava', p2: 'Ben', p3: 'Cleo', p4: 'Dev' };
  const nameOf = (pid) => names[pid] || '?';
  const f = { top10: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10'], top5: ['p1', 'p2', 'p3', 'p4', 'p5'], places: ['p4', 'p2', 'p1'] };
  assert.equal(L.finaleNextLabel(f, 0, 0, nameOf), 'Next: The top 10 slide');
  assert.equal(L.finaleNextLabel(f, 1, 3, nameOf), 'Reveal Dev (4 of 10)');
  assert.equal(L.finaleNextLabel(f, 1, 10, nameOf), 'Next: The top 5 slide');
  assert.equal(L.finaleNextLabel(f, 2, 5, nameOf), 'Next: 3rd place slide');
  assert.equal(L.finaleNextLabel(f, 3, 0, nameOf), 'Reveal 3rd place: Ava');
  assert.equal(L.finaleNextLabel(f, 5, 0, nameOf), 'Reveal 1st place: Dev');
  assert.equal(L.finaleNextLabel(f, 5, 1, nameOf), 'Next: Thank you slide');
  assert.equal(L.finaleNextLabel(f, 6, 0, nameOf), '', 'nothing left after thanks');
  assert.equal(L.finaleStepLabel(f, 'soon', 0, nameOf), 'Results coming shortly');
  assert.equal(L.finaleStepLabel(f, 'top10', 4, nameOf), 'The top 10 (4 of 10 shown)');
  assert.equal(L.finaleStepLabel(f, 'p2', 0, nameOf), '2nd place (winner hidden)');
  assert.equal(L.finaleStepLabel(f, 'p2', 1, nameOf), '2nd place: Ben');
  assert.equal(L.finaleStepLabel(f, 'thanks', 0, nameOf), 'Thank you for attending');
});

test('before locking the finale in, the host is warned about missing scores, ties and open voting', () => {
  const r = (name, final, complete = true) => ({ p: { name }, s: { final, complete } });
  assert.deepEqual(L.finaleWarnings([r('A', 9), r('B', 8), r('C', 7)], false), []);
  const w = L.finaleWarnings([r('A', 9.001), r('B', 8.999), r('C', 7, false)], true);
  assert.equal(w.length, 3);
  assert.match(w[0], /missing scores for: C\./);
  assert.match(w[1], /^Tie for 1st: A and B \(9\.00\)/);
  assert.match(w[2], /Voting is still open/);
  const ten = Array.from({ length: 11 }, (_, i) => r(`S${i + 1}`, 20 - i));
  ten[10].s.final = ten[9].s.final;
  assert.match(L.finaleWarnings(ten, false)[0], /^Tie for the top 10: S10 and S11/);
  assert.deepEqual(L.finaleWarnings([r('A', null), r('B', null)], false), [], 'no score is not a tie');
});

// ---------------------------------------------------------------- timers
test('voting countdown: whole seconds rounded up, never below 0, nothing when not voting', () => {
  assert.equal(L.secondsLeft('voting', 10_000, 0), 10);
  assert.equal(L.secondsLeft('voting', 10_000, 1), 10);
  assert.equal(L.secondsLeft('voting', 10_000, 9_001), 1);
  assert.equal(L.secondsLeft('voting', 10_000, 20_000), 0);
  assert.equal(L.secondsLeft('voting', null, 0), null);
  assert.equal(L.secondsLeft('closed', 10_000, 0), null);
  assert.equal(L.mmss(75), '1:15');
  assert.equal(L.mmss(9), '0:09');
  assert.equal(L.mmss(600), '10:00');
});

test('break length takes 1-90 minutes, the vote timer 0-600 seconds', () => {
  assert.equal(L.cleanBreakMins('10'), 10);
  assert.equal(L.cleanBreakMins(2.6), 3);
  assert.equal(L.cleanBreakMins(0), null);
  assert.equal(L.cleanBreakMins(91), null);
  assert.equal(L.cleanBreakMins('abc'), null);
  assert.equal(L.cleanVoteSecs('0'), 0, '0 = no timer');
  assert.equal(L.cleanVoteSecs('600'), 600);
  assert.equal(L.cleanVoteSecs('601'), null);
  assert.equal(L.cleanVoteSecs(''), null);
  assert.equal(L.cleanVoteSecs('  '), null);
  assert.equal(L.cleanVoteSecs(-5), null);
});

test('intermission says roughly when the show resumes', () => {
  assert.equal(L.resumeText(null), 'in a few minutes');
  assert.equal(L.resumeText(0), 'any moment now');
  assert.equal(L.resumeText(30_000), 'in about a minute');
  assert.equal(L.resumeText(60_000), 'in about a minute');
  assert.equal(L.resumeText(61_000), 'in about 2 minutes');
  assert.equal(L.resumeText(5 * 60_000), 'in about 5 minutes');
});

test('countdown to the show: days, hours or minutes depending on how far off', () => {
  const s = 1000, m = 60 * s, h = 60 * m, d = 24 * h;
  assert.equal(L.untilText(3 * d + 4 * h + 5 * m + 9 * s, 0), '3d 4h 05m');
  assert.equal(L.untilText(2 * h + 5 * m + 9 * s + 999, 0), '2h 05m 09s');
  assert.equal(L.untilText(4 * m + 9 * s, 0), '4:09');
  assert.equal(L.untilText(0, 5000), '0:00', 'never negative');
});

// ---------------------------------------------------------------- flags
test('country codes become flags', () => {
  assert.equal(L.codeToFlag('CA'), '🇨🇦');
  assert.equal(L.codeToFlag('GB'), '🇬🇧');
  assert.ok(L.hasFlag('Toronto 🇨🇦'));
  assert.ok(!L.hasFlag('Toronto, ON'));
});

// ---------------------------------------------------------------- audio balance
test('audio balance: loud clips come down to -20 dB, quiet ones are never pushed up', () => {
  near(L.levelGain(-20, -20), 1);
  near(L.levelGain(-10, -20), 10 ** (-10 / 20));
  near(L.levelGain(0, -20), 0.1);
  near(L.levelGain(-35, -20), 1);
  near(L.levelGain(null, -20), 1, 'not measured yet');
  near(L.levelGain(-Infinity, -20), 1, 'silent clip');
  near(L.manualVol({ a: 0.4 }, 'a'), 0.4);
  near(L.manualVol({}, 'a'), 1);
  near(L.manualVol(undefined, 'a'), 1);
  near(L.manualVol({ a: 3 }, 'a'), 1);
  near(L.manualVol({ a: -1 }, 'a'), 0);
});

// ---------------------------------------------------------------- pre-show slides
const IDS = ['welcome', 'sponsors', 'singers', 'prizes', 'judges', 'thanks', 'scan'];

test('slide lengths: each its own, else the "all slides" length, 10 by default, never under 3', () => {
  assert.equal(L.slideAll(undefined), 10);
  assert.equal(L.slideAll({ all: 4 }), 4);
  assert.equal(L.slideAll({ all: 1 }), 3);
  assert.equal(L.slideSecs({ all: 4, welcome: 7 }, 'welcome'), 7);
  assert.equal(L.slideSecs({ all: 4, judges: null }, 'judges'), 4);
  assert.equal(L.slideSecs({ all: 4, scan: '' }, 'scan'), 4);
  assert.equal(L.slideSecs({}, 'scan'), 10);
  assert.equal(L.slideSecs({ scan: 2 }, 'scan'), 3);
});

test('slides that are switched off or have nothing to show are skipped; welcome alone if none are left', () => {
  const secs = { all: 4, welcome: 7 };
  const empty = new Set(['thanks']);
  const list = L.cycleList(IDS, ['singers'], (id) => !empty.has(id), (id) => L.slideSecs(secs, id));
  assert.deepEqual(list, [{ id: 'welcome', secs: 7 }, { id: 'sponsors', secs: 4 }, { id: 'prizes', secs: 4 }, { id: 'judges', secs: 4 }, { id: 'scan', secs: 4 }]);
  assert.deepEqual(L.cycleList(IDS, IDS, () => true, () => 5), [{ id: 'welcome', secs: 60 }]);
});

test('the slides run in order, each for its own length, then start over', () => {
  const list = [{ id: 'welcome', secs: 7 }, { id: 'sponsors', secs: 4 }, { id: 'scan', secs: 4 }];
  const at = (t) => L.cycleAt(list, t).id;
  assert.equal(at(0), 'welcome');
  assert.equal(at(6.99), 'welcome');
  assert.equal(at(7), 'sponsors');
  assert.equal(at(10.9), 'sponsors');
  assert.equal(at(11), 'scan');
  assert.equal(at(15), 'welcome', 'starts over');
  assert.equal(at(15 * 100 + 8), 'sponsors');
  assert.equal(at(-1), 'scan', 'a clock slightly behind the host still lands on a slide');
  // Every whole second in two loops lands on the expected slide
  const seq = Array.from({ length: 30 }, (_, t) => at(t));
  assert.deepEqual(seq.slice(0, 15), [...Array(7).fill('welcome'), ...Array(4).fill('sponsors'), ...Array(4).fill('scan')]);
  assert.deepEqual(seq.slice(15), seq.slice(0, 15));
});

test('photo grids: one row up to 5, two up to 10, then three, never wider than the screen', () => {
  assert.match(L.circleGrid(3, 30), /^--cols:3;--d:min\(30vh/);
  assert.match(L.circleGrid(8, 30), /^--cols:4;--d:min\(16\.5vh/);
  assert.match(L.circleGrid(14, 30), /^--cols:5;--d:min\(11\.4vh/);
  assert.match(L.circleGrid(31, 30), /^--cols:11;/);
  assert.match(L.circleGrid(6, 30, 7), /^--cols:6;--d:min\(30vh/, 'one row can hold more when asked');
});

test('pre-show controls: pause holds a slide, jumping restarts the loop from that slide', () => {
  const list = [{ id: 'welcome', secs: 10 }, { id: 'sponsors', secs: 5 }, { id: 'scan', secs: 10 }];
  assert.equal(L.cycleOffset(list, 'welcome'), 0);
  assert.equal(L.cycleOffset(list, 'scan'), 15);
  assert.equal(L.cycleOffset(list, 'judges'), null, 'a slide that is off or empty');
  assert.deepEqual(L.cycleState(list, 12.5, null), { id: 'sponsors', secs: 5, into: 0.5, paused: false });
  assert.deepEqual(L.cycleState(list, 12.5, 'scan'), { id: 'scan', secs: 10, into: 0, paused: true });
  assert.equal(L.cycleState(list, 12.5, 'judges').id, 'sponsors', 'paused on a slide that has since been switched off: keeps going');
  assert.equal(L.cycleState(list, 25, null).id, 'welcome');
  // Jump to "scan" at 100s: the loop now starts 15s earlier, so scan is on, from its start
  const start = L.cycleStartFor(list, 'scan', 100_000);
  assert.equal(start, 85_000);
  assert.deepEqual(L.cycleState(list, (100_000 - start) / 1000, null), { id: 'scan', secs: 10, into: 0, paused: false });
  assert.equal(L.cycleStartFor(list, 'sponsors', 100_000, 500), 95_000, 'fast test clock');
});
