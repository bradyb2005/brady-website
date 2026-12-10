// Firebase's free plan (Spark) allows 50,000 reads and 20,000 writes a day, reset at midnight Pacific time.
// When they run out, Firestore answers "resource-exhausted". Shared by The Voice and Family Feud.

export const isQuotaError = (text) => /resource-exhausted|quota exceeded/i.test(String(text || ''));

// Time left until midnight in Los Angeles, as "3h 12m"
export function untilPacificMidnight(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23', hour: 'numeric', minute: 'numeric' })
    .formatToParts(now).filter((x) => x.type !== 'literal').map((x) => [x.type, Number(x.value)]));
  const mins = 24 * 60 - (p.hour * 60 + p.minute);
  const h = Math.floor(mins / 60), m = mins % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}

export const quotaMessage = (now) => `Firebase's free daily limit is used up, so nothing can load or save right now. It resets at midnight Pacific time (in ${untilPacificMidnight(now)}). Nothing saved before is lost.`;
