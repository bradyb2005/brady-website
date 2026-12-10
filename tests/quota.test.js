// The "free daily limit used up" message. Run all tests with:  node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isQuotaError, untilPacificMidnight, resetClock, quotaMessage } from '../projects/quota.js';

test('spots Firestore quota errors', () => {
  assert.equal(isQuotaError("Couldn't change the code: resource-exhausted"), true);
  assert.equal(isQuotaError('Quota exceeded.'), true);
  assert.equal(isQuotaError("Couldn't save: permission-denied"), false);
  assert.equal(isQuotaError(''), false);
});

test('counts down to midnight Pacific time', () => {
  assert.equal(untilPacificMidnight(new Date('2026-12-10T23:16:00Z')), '8h 44m'); // 3:16 PM PST
  assert.equal(untilPacificMidnight(new Date('2026-12-11T07:50:00Z')), '10m'); // 11:50 PM PST
  assert.equal(untilPacificMidnight(new Date('2026-07-01T06:30:00Z')), '30m'); // 11:30 PM PDT (summer time)
  assert.match(quotaMessage(new Date('2026-12-10T23:16:00Z'), 'America/Los_Angeles'), /resets at 12:00 AM your time \(in 8h 44m\)/);
});

test('shows the reset in your own time zone', () => {
  const now = new Date('2026-12-10T22:19:32Z'); // 2:19 PM in California
  assert.equal(resetClock(now, 'America/Los_Angeles'), '12:00 AM');
  assert.equal(resetClock(now, 'America/Toronto'), '3:00 AM');
  assert.equal(resetClock(now, 'Etc/GMT+7'), '1:00 AM'); // a UTC-7 clock, like BC's in winter now
});
