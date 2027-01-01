import { describe, it, expect } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { lockTimestampIso } from '../snapshot.js';

describe('lockTimestampIso', () => {
  it('floors the updateTime to the millisecond, matching updateTime.toMillis()', () => {
    // 600000 nanoseconds past the millisecond: Timestamp.toDate() rounds
    // this UP to the next millisecond, while toMillis() floors it. The
    // lock token must be the floored value or the importer parks the
    // (unchanged) transaction as stale.
    const updateTime = new Timestamp(1767229449, 538_600_000);
    expect(updateTime.toDate().toISOString()).toBe('2026-01-01T01:04:09.539Z');
    expect(lockTimestampIso(updateTime)).toBe('2026-01-01T01:04:09.538Z');
    expect(Date.parse(lockTimestampIso(updateTime))).toBe(updateTime.toMillis());
  });

  it('matches toDate() when the sub-millisecond fraction is below half', () => {
    const updateTime = new Timestamp(1767229449, 538_400_000);
    expect(lockTimestampIso(updateTime)).toBe(updateTime.toDate().toISOString());
    expect(Date.parse(lockTimestampIso(updateTime))).toBe(updateTime.toMillis());
  });
});
