import { randomUUID } from 'crypto';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { previewCorrection, applyCorrection } from '../categorization/commandService.js';
import type { BridgeCorrection } from './schema.js';

/**
 * The single write path for bridge corrections, mirroring the MCP write
 * tools (`mcp/writeTools.ts`) so the two can never drift apart in spirit:
 *
 * - Category changes go through the exact code the MCP `recategorize_transaction`
 *   tool uses: `previewCorrection` + `applyCorrection` from the categorization
 *   command service (stamps `categorySource: 'manual'`, writes its own audit).
 * - Note and tag changes are the same field updates the MCP
 *   `update_transaction_note` / `add_transaction_tags` / `remove_transaction_tags`
 *   tools perform (trim/dedupe tag normalisation copied from there).
 * - Splits have no MCP write path (plan §3.4); `setSplits` below is the new
 *   minimal one, writing exactly the shape the UI's `useSetTransactionSplit`
 *   writes: `isSplit: true` + positive split rows summing to abs(amount).
 *
 * Every write is guarded by the optimistic lock: the transaction's Firestore
 * updateTime must still equal the snapshot's `updatedAt` the correction was
 * written against, checked again inside the write transaction.
 */

export class BridgeStaleError extends Error {
  constructor(transactionId: string) {
    super(`Transaction changed since the snapshot was taken: ${transactionId}`);
    this.name = 'BridgeStaleError';
  }
}

export interface TransactionBefore {
  categoryId: string | null;
  categorySource: string | null;
  categoryConfidence: number | null;
  categorization: Record<string, unknown> | null;
  isSplit: boolean;
  splits: Array<{ amount: number; categoryId: string; note: string | null }> | null;
  tags: string[];
  note: string | null;
}

export function captureBefore(data: FirebaseFirestore.DocumentData): TransactionBefore {
  return {
    categoryId: (data.categoryId as string | null) ?? null,
    categorySource: (data.categorySource as string | null) ?? null,
    categoryConfidence: typeof data.categoryConfidence === 'number' ? data.categoryConfidence : null,
    categorization: (data.categorization as Record<string, unknown> | undefined) ?? null,
    isSplit: data.isSplit === true,
    splits: Array.isArray(data.splits) ? (data.splits as TransactionBefore['splits']) : null,
    tags: Array.isArray(data.tags) ? [...(data.tags as string[])] : [],
    note: (data.note as string | null) ?? null,
  };
}

/** Trim, drop empties, and dedupe a list of tags. (Same rule as writeTools.) */
export function normalizeTags(tags: string[]): string[] {
  return Array.from(new Set(tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0)));
}

export interface AppliedTransactionChange {
  before: TransactionBefore;
  after: TransactionBefore;
  /** categorizationOperations doc ID when a category change went through the command service. */
  categoryOperationId: string | null;
  appliedFields: Array<'category' | 'splits' | 'tags' | 'note'>;
}

export async function applyTransactionChanges(
  db: Firestore,
  userId: string,
  correction: BridgeCorrection,
  expectedUpdateMillis: number
): Promise<AppliedTransactionChange> {
  const ref = db
    .collection('users')
    .doc(userId)
    .collection('transactions')
    .doc(correction.transactionId);

  const initial = await ref.get();
  if (!initial.exists) throw new Error(`Transaction not found: ${correction.transactionId}`);
  if (initial.updateTime!.toMillis() !== expectedUpdateMillis) {
    throw new BridgeStaleError(correction.transactionId);
  }
  const before = captureBefore(initial.data()!);
  const appliedFields: AppliedTransactionChange['appliedFields'] = [];

  // 1) Direct field updates (splits / tags / note) in one guarded transaction.
  const hasDirect =
    correction.setSplits !== undefined ||
    (correction.addTags?.length ?? 0) > 0 ||
    (correction.removeTags?.length ?? 0) > 0 ||
    correction.setNote !== undefined;

  if (hasDirect) {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new Error(`Transaction not found: ${correction.transactionId}`);
      if (snap.updateTime!.toMillis() !== expectedUpdateMillis) {
        throw new BridgeStaleError(correction.transactionId);
      }
      const data = snap.data()!;
      const update: Record<string, unknown> = { updatedAt: FieldValue.serverTimestamp() };

      if (correction.setSplits !== undefined) {
        update.isSplit = true;
        update.splits = correction.setSplits.map((s) => ({
          amount: s.amount,
          categoryId: s.categoryId,
          note: s.note ?? null,
        }));
        appliedFields.push('splits');
      }
      if ((correction.addTags?.length ?? 0) > 0 || (correction.removeTags?.length ?? 0) > 0) {
        const current = Array.isArray(data.tags) ? (data.tags as string[]) : [];
        const removed = new Set(normalizeTags(correction.removeTags ?? []));
        update.tags = normalizeTags([...current, ...(correction.addTags ?? [])]).filter(
          (tag) => !removed.has(tag)
        );
        appliedFields.push('tags');
      }
      if (correction.setNote !== undefined) {
        update.note = correction.setNote;
        appliedFields.push('note');
      }
      tx.update(ref, update);
    });
  }

  // 2) Category change through the categorization command service — the same
  //    path (and audit trail) as the MCP recategorize tool. Runs after the
  //    direct writes because its preview pins the doc's updateTime.
  let categoryOperationId: string | null = null;
  if (correction.setCategoryId !== undefined) {
    const preview = await previewCorrection(db, userId, userId, {
      transactionId: correction.transactionId,
      categoryId: correction.setCategoryId,
      past: false,
      future: false,
    });
    categoryOperationId = randomUUID();
    await applyCorrection(db, userId, userId, preview.proposalId, categoryOperationId);
    appliedFields.push('category');
  }

  const afterSnap = await ref.get();
  return { before, after: captureBefore(afterSnap.data()!), categoryOperationId, appliedFields };
}
