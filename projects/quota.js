// Firebase's free plan (Spark) allows 50,000 reads and 20,000 writes a day, reset at midnight Pacific time.
// When they run out, Firestore answers "resource-exhausted". Shared by The Voice and Family Feud.

export const isQuotaError = (text) => /resource-exhausted|quota exceeded/i.test(String(text || ''));

// Minutes left until midnight in California (where Firebase's day ends)
function minutesToReset(now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23', hour: 'numeric', minute: 'numeric' })
    .formatToParts(now).filter((x) => x.type !== 'literal').map((x) => [x.type, Number(x.value)]));
  return 24 * 60 - (p.hour * 60 + p.minute);
}
// "3h 12m" until the reset
export function untilPacificMidnight(now = new Date()) {
  const mins = minutesToReset(now), h = Math.floor(mins / 60), m = mins % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}
// The reset as a clock time where you are ("1:00 AM" in BC, "12:00 AM" in California)
export function resetClock(now = new Date(), timeZone) {
  const at = new Date(Math.ceil((now.getTime() + minutesToReset(now) * 60000) / 60000) * 60000 - (now.getSeconds() * 1000 + now.getMilliseconds()));
  return at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', ...(timeZone ? { timeZone } : {}) });
}

export const quotaMessage = (now = new Date(), timeZone) => `Firebase's free daily limit is used up, so nothing can load or save right now. It resets at ${resetClock(now, timeZone)} your time (in ${untilPacificMidnight(now)}). Nothing saved before is lost.`;
