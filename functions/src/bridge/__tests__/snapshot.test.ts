import { describe, it, expect, vi } from 'vitest';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';

vi.mock('../../shared/memoryManager.js', () => ({
  loadAdvisorMemory: vi.fn().mockResolvedValue(null),
}));

import { buildSnapshot, lockTimestampIso, SNAPSHOT_WINDOW_DAYS } from '../snapshot.js';
import {
  amsterdamDayKey,
  amsterdamStartOfDay,
  shiftDayKey,
} from '../../shared/amsterdamTime.js';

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

describe('buildSnapshot', () => {
  function makeMockDb(collections: Record<string, Array<{ id: string; data: Record<string, unknown> }>>) {
    let capturedWindowStart: Date | null = null;
    const updateTime = new Timestamp(1767229449, 0);

    const makeDocs = (items: Array<{ id: string; data: Record<string, unknown> }>) => ({
      docs: items.map((item) => ({
        id: item.id,
        updateTime,
        data: () => item.data,
      })),
    });

    const db = {
      collection: () => ({
        doc: () => ({
          collection: (name: string) => {
            const items = collections[name] ?? [];
            return {
              get: async () => makeDocs(items),
              where: (_field: string, _op: string, value: Timestamp) => {
                capturedWindowStart = value.toDate();
                return {
                  orderBy: () => ({
                    get: async () => makeDocs(items),
                  }),
                };
              },
            };
          },
        }),
      }),
    };

    return {
      db: db as unknown as Firestore,
      getCapturedWindowStart: () => capturedWindowStart,
    };
  }

  it('rolls up subcategory spending into parent-category budgets and uses Europe/Amsterdam month/window boundaries', async () => {
    // 2026-06-30T22:30:00Z is 2026-07-01T00:30:00 in Europe/Amsterdam (CEST, UTC+2).
    const now = new Date('2026-06-30T22:30:00.000Z');
    const { db, getCapturedWindowStart } = makeMockDb({
      categories: [
        { id: 'food', data: { name: 'Food', parentId: null, icon: '', color: '#000', order: 1, isSystem: false } },
        { id: 'groceries', data: { name: 'Groceries', parentId: 'food', icon: '', color: '#000', order: 2, isSystem: false } },
        { id: 'dining', data: { name: 'Dining', parentId: 'food', icon: '', color: '#000', order: 3, isSystem: false } },
      ],
      transactions: [
        // 2026-06-30T22:05:00Z = 2026-07-01T00:05:00 CEST (IN July Amsterdam month)
        {
          id: 'txn-july-early',
          data: {
            date: Timestamp.fromDate(new Date('2026-06-30T22:05:00.000Z')),
            amount: -42.5,
            currency: 'EUR',
            description: 'Late night grocery',
            counterparty: 'AH',
            categoryId: 'groceries',
            categorySource: 'manual',
            categoryConfidence: 1,
            isSplit: false,
            splits: null,
            tags: [],
            note: null,
            reimbursement: null,
          },
        },
        // 2026-06-30T21:55:00Z = 2026-06-30T23:55:00 CEST (STILL June in Amsterdam — must NOT count in July)
        {
          id: 'txn-june-late',
          data: {
            date: Timestamp.fromDate(new Date('2026-06-30T21:55:00.000Z')),
            amount: -100,
            currency: 'EUR',
            description: 'June dinner',
            counterparty: 'Bistro',
            categoryId: 'dining',
            categorySource: 'manual',
            categoryConfidence: 1,
            isSplit: false,
            splits: null,
            tags: [],
            note: null,
            reimbursement: null,
          },
        },
      ],
      budgets: [
        {
          id: 'b-food',
          data: {
            name: 'Food parent budget',
            categoryId: 'food',
            monthlyLimit: 500,
            alertThreshold: 80,
            isActive: true,
          },
        },
        {
          id: 'b-groceries',
          data: {
            name: 'Groceries child budget',
            categoryId: 'groceries',
            monthlyLimit: 300,
            alertThreshold: 80,
            isActive: true,
          },
        },
      ],
      goals: [],
      bankConnections: [],
    });

    const snapshot = await buildSnapshot(db, 'u1', now);

    // Snapshot date is Amsterdam calendar day (July 1, not UTC June 30).
    expect(snapshot.date).toBe('2026-07-01');

    // Window start must be Amsterdam midnight 90 days before 2026-07-01.
    const expectedWindowStart = amsterdamStartOfDay(
      shiftDayKey(amsterdamDayKey(now), -SNAPSHOT_WINDOW_DAYS)
    );
    expect(getCapturedWindowStart()?.toISOString()).toBe(expectedWindowStart.toISOString());

    // Parent-category budget must include subcategory rollup (42.5), excluding June 30 23:55 CEST.
    const foodBudget = snapshot.context.budgets.find((b) => b.id === 'b-food');
    const groceriesBudget = snapshot.context.budgets.find((b) => b.id === 'b-groceries');
    expect(foodBudget?.spentThisMonth).toBe(42.5);
    expect(groceriesBudget?.spentThisMonth).toBe(42.5);
  });
});
