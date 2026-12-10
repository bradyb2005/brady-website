// Family Feud survey: the logic that doesn't need the page, kept here so tests/ can run it.

// Move one item to a new position (a new array; the input is left alone)
export function moveItem(arr, from, to) {
  if (to < 0 || to >= arr.length || from === to) return arr.slice();
  const out = arr.slice();
  const [x] = out.splice(from, 1);
  out.splice(to, 0, x);
  return out;
}

const answered = (responses, qid) => responses.filter((r) => String(r.answers?.[qid] || '').trim()).length;
// Which questions are full, and whether the response limit is reached.
// responses = the ones that count; total = every response; lim = { n, per: 'question' | 'total' } or null
export function limitStatus(questions, responses, total, lim) {
  const full = lim ? questions.filter((q) => answered(responses, q.id) >= lim.n).map((q) => q.id) : [];
  const reached = !!lim && (lim.per === 'question' ? full.length === questions.length && full.length > 0 : total >= lim.n);
  return { full, reached };
}
