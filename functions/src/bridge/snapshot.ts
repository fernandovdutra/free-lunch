import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import {
  calculateSpendingByCategory,
  type CategoryDoc,
  type TransactionDoc,
} from '../shared/aggregations.js';
import {
  amsterdamDayKey,
  amsterdamMonthKey,
  amsterdamMonthRangeUtc,
  amsterdamStartOfDay,
  shiftDayKey,
} from '../shared/amsterdamTime.js';
import { loadAdvisorMemory } from '../shared/memoryManager.js';
import { SNAPSHOT_SCHEMA_VERSION, type BridgeSnapshot } from './schema.js';

/** Rolling window of transactions included in each snapshot (plan §3.2/§4.6). */
export const SNAPSHOT_WINDOW_DAYS = 90;

function toIso(value: unknown): string | null {
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (value instanceof Date) return value.toISOString();
  return null;
}

/**
 * Serialize a doc's updateTime as the bridge optimistic-lock token.
 * Must be the floored millisecond value: the importer and the apply path
 * compare the token against `updateTime.toMillis()` (which floors), but
 * `Timestamp.toDate()` rounds the nanoseconds, so serializing via toDate()
 * can land 1ms above the real lock value and park an unchanged
 * transaction as stale.
 */
export function lockTimestampIso(updateTime: Timestamp): string {
  return new Date(updateTime.toMillis()).toISOString();
}

/**
 * Build the versioned snapshot document for one user. Server-side (Admin
 * SDK), single user — the same boundary as the MCP server and the insight
 * jobs. Unlike the frontend export (`src/lib/export.ts`), transactions carry
 * their Firestore `id`, `tags` and `note`: the corrections loop is keyed by
 * transaction ID and locks on `updatedAt` (the doc's Firestore updateTime).
 */
export async function buildSnapshot(
  db: Firestore,
  userId: string,
  now: Date = new Date()
): Promise<BridgeSnapshot> {
  const user = db.collection('users').doc(userId);
  const todayKey = amsterdamDayKey(now);
  const windowStart = amsterdamStartOfDay(shiftDayKey(todayKey, -SNAPSHOT_WINDOW_DAYS));
  const { start: monthStart, end: monthEnd } = amsterdamMonthRangeUtc(amsterdamMonthKey(now));

  const [categoriesSnap, txnSnap, budgetsSnap, goalsSnap, connectionsSnap, advisorMemory] =
    await Promise.all([
      user.collection('categories').get(),
      user
        .collection('transactions')
        .where('date', '>=', Timestamp.fromDate(windowStart))
        .orderBy('date', 'desc')
        .get(),
      user.collection('budgets').get(),
      user.collection('goals').get(),
      user.collection('bankConnections').get(),
      loadAdvisorMemory(userId),
    ]);

  const categories = new Map<string, CategoryDoc>();
  categoriesSnap.docs.forEach((d) => categories.set(d.id, d.data() as CategoryDoc));

  const monthRows = txnSnap.docs
    .map((d) => ({ id: d.id, doc: d.data() as TransactionDoc }))
    .filter(({ doc }) => {
      const date = doc.date?.toDate?.();
      return date != null && date >= monthStart && date <= monthEnd;
    });
  const spentByCategory = calculateSpendingByCategory(monthRows, categories);

  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    kind: 'free-lunch-snapshot',
    generatedAt: now.toISOString(),
    date: todayKey,
    windowDays: SNAPSHOT_WINDOW_DAYS,
    categories: categoriesSnap.docs.map((d) => ({
      id: d.id,
      name: (d.data().name as string) ?? '',
      parentId: (d.data().parentId as string | null) ?? null,
    })),
    transactions: txnSnap.docs.map((d) => {
      const data = d.data();
      const date = data.date instanceof Timestamp ? data.date.toDate() : null;
      return {
        id: d.id,
        date: date ? amsterdamDayKey(date) : '',
        amount: data.amount ?? 0,
        currency: data.currency ?? 'EUR',
        counterparty: data.counterparty ?? null,
        description: data.description ?? '',
        categoryId: data.categoryId ?? null,
        categorySource: data.categorySource ?? 'none',
        categoryConfidence: data.categoryConfidence ?? 0,
        isSplit: data.isSplit === true,
        splits: Array.isArray(data.splits) ? data.splits : null,
        tags: Array.isArray(data.tags) ? (data.tags as string[]) : [],
        note: (data.note as string | null) ?? null,
        reimbursement: data.reimbursement
          ? {
              type: data.reimbursement.type,
              status: data.reimbursement.status,
              ...(data.reimbursement.amount !== undefined
                ? { amount: data.reimbursement.amount }
                : {}),
              note: data.reimbursement.note ?? null,
              linkedTransactionId: data.reimbursement.linkedTransactionId ?? null,
              ...(data.reimbursement.allocations
                ? { allocations: data.reimbursement.allocations }
                : {}),
              ...(data.reimbursement.unallocatedAmount !== undefined
                ? { unallocatedAmount: data.reimbursement.unallocatedAmount }
                : {}),
              // A raw Timestamp would serialise as {_seconds, _nanoseconds}.
              clearedAt: toIso(data.reimbursement.clearedAt),
            }
          : null,
        bankAccountId: data.bankAccountId ?? null,
        source: data.source ?? null,
        // Optimistic-lock token (see lockTimestampIso).
        updatedAt: lockTimestampIso(d.updateTime!),
      };
    }),
    context: {
      budgets: budgetsSnap.docs
        .filter((d) => d.data().isActive !== false)
        .map((d) => {
          const data = d.data();
          return {
            id: d.id,
            name: data.name ?? '',
            categoryId: data.categoryId,
            categoryName: categories.get(data.categoryId)?.name ?? null,
            monthlyLimit: data.monthlyLimit ?? 0,
            alertThreshold: data.alertThreshold ?? 80,
            spentThisMonth: Math.round((spentByCategory.get(data.categoryId) ?? 0) * 100) / 100,
          };
        }),
      goals: goalsSnap.docs.map((d) => {
        const data = d.data();
        const target = data.targetAmount ?? 0;
        const current = data.currentAmount ?? 0;
        return {
          id: d.id,
          name: data.name ?? '',
          type: data.type ?? '',
          targetAmount: target,
          currentAmount: current,
          progressPct: target > 0 ? Math.round((current / target) * 1000) / 10 : 0,
          status: data.status ?? '',
          targetDate: toIso(data.targetDate),
        };
      }),
      advisorMemory: advisorMemory ?? null,
      bankConnections: connectionsSnap.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          bankName: (data.bankName as string) ?? null,
          status: (data.status as string) ?? null,
          lastSync: toIso(data.lastSync) ?? toIso(data.lastAutoSyncAt),
        };
      }),
    },
  };
}
