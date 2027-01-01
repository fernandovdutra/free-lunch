import { randomUUID } from 'crypto';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { isAssignableCategory } from '../categorization/categoryRegistry.js';
import {
  previewCorrection,
  applyCorrection,
  validCurrent,
} from '../categorization/commandService.js';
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
 * - Reimbursement markings are written in the exact shape the app's own
 *   reimbursement hooks store (`ReimbursementInfo`); the MCP reimbursement
 *   tools only ever *match* two transactions, so a single-transaction
 *   marking has no MCP counterpart to mirror.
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
  reimbursement: Record<string, unknown> | null;
}

/**
 * Copy a stored reimbursement marking for the before/after audit records.
 * Shallow-copies the map (and its `allocations` rows) so later writes to the
 * transaction cannot mutate the captured values; scalar fields — including
 * the `clearedAt` Timestamp — are shared by reference, which is safe because
 * they are immutable.
 */
export function cloneReimbursement(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  return {
    ...r,
    ...(Array.isArray(r.allocations)
      ? {
          allocations: r.allocations.map((a) => ({
            ...(a as Record<string, unknown>),
          })),
        }
      : {}),
  };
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
    reimbursement: cloneReimbursement(data.reimbursement),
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
  appliedFields: Array<'category' | 'splits' | 'tags' | 'note' | 'reimbursement'>;
}

/** True when a reimbursement marking carries bundled-reimbursement state. */
export function hasBundledReimbursement(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    (Array.isArray(r.allocations) && r.allocations.length > 0) ||
    r.unallocatedAmount !== undefined
  );
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function isStalePreviewError(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith('Preview is stale');
}

function assertDirectFieldInvariants(
  data: FirebaseFirestore.DocumentData,
  correction: BridgeCorrection
): void {
  if (correction.setSplits !== undefined && data.reimbursement != null) {
    throw new Error('Cannot split a reimbursed transaction');
  }
  if (correction.setReimbursement !== undefined) {
    if (data.isSplit === true || (data.splits?.length ?? 0) > 0) {
      throw new Error('Cannot mark a split transaction as reimbursable');
    }
    if ((data.amount ?? 0) >= 0) {
      throw new Error('Cannot mark a non-expense transaction as reimbursable');
    }
    if (hasBundledReimbursement(data.reimbursement)) {
      throw new Error('Cannot overwrite bundled reimbursement allocations');
    }
  }
  if (
    correction.clearReimbursement !== undefined &&
    hasBundledReimbursement(data.reimbursement)
  ) {
    throw new Error('Cannot clear bundled reimbursement allocations');
  }
}

export async function applyTransactionChanges(
  db: Firestore,
  userId: string,
  correction: BridgeCorrection,
  expectedUpdateMillis: number,
  actorId: string = userId
): Promise<AppliedTransactionChange> {
  const userRef = db.collection('users').doc(userId);
  const ref = userRef.collection('transactions').doc(correction.transactionId);

  const initial = await ref.get();
  if (!initial.exists) throw new Error(`Transaction not found: ${correction.transactionId}`);
  if (initial.updateTime!.toMillis() !== expectedUpdateMillis) {
    throw new BridgeStaleError(correction.transactionId);
  }
  const initialData = initial.data()!;
  const before = captureBefore(initialData);

  const hasDirect =
    correction.setSplits !== undefined ||
    (correction.addTags?.length ?? 0) > 0 ||
    (correction.removeTags?.length ?? 0) > 0 ||
    correction.setNote !== undefined ||
    correction.setReimbursement !== undefined ||
    correction.clearReimbursement !== undefined;

  assertDirectFieldInvariants(initialData, correction);

  // When combining direct writes with a category change, pre-validate the
  // category invariants BEFORE committing direct fields so a failing category
  // check cannot leave partial direct writes behind. (Category-only changes
  // rely on previewCorrection's own checks without a duplicate categories read.)
  if (correction.setCategoryId !== undefined) {
    if (!validCurrent(initialData)) {
      throw new Error('Transaction missing or split/structural');
    }
    if (hasDirect && correction.setCategoryId !== null) {
      const categoriesSnap = await userRef.collection('categories').get();
      const categories = categoriesSnap.docs.map((d) => ({
        id: d.id,
        parentId: (d.data().parentId as string | null) ?? null,
        archived: d.data().archived as boolean | undefined,
        status: d.data().status as string | undefined,
      }));
      if (!isAssignableCategory(correction.setCategoryId, categories)) {
        throw new Error('Category is missing, archived, or not a leaf');
      }
    }
  }

  const appliedFields: AppliedTransactionChange['appliedFields'] = [];

  // 1) Direct field updates (splits / tags / note / reimbursement) in one
  //    guarded transaction. Build applied fields and the exact post-write
  //    direct state inside the callback so Firestore retries never duplicate
  //    entries and rollback never relies on an unlocked read.
  let directAfter: TransactionBefore | null = null;
  let categoryExpectedMillis = expectedUpdateMillis;

  if (hasDirect) {
    const directResult = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new Error(`Transaction not found: ${correction.transactionId}`);
      if (snap.updateTime!.toMillis() !== expectedUpdateMillis) {
        throw new BridgeStaleError(correction.transactionId);
      }
      const data = snap.data()!;
      assertDirectFieldInvariants(data, correction);
      const update: Record<string, unknown> = { updatedAt: FieldValue.serverTimestamp() };
      const txFields: AppliedTransactionChange['appliedFields'] = [];
      const nextState: TransactionBefore = captureBefore(data);

      if (correction.setSplits !== undefined) {
        const splits = correction.setSplits.map((s) => ({
          amount: s.amount,
          categoryId: s.categoryId,
          note: s.note ?? null,
        }));
        update.isSplit = true;
        update.splits = splits;
        nextState.isSplit = true;
        nextState.splits = splits;
        txFields.push('splits');
      }
      if ((correction.addTags?.length ?? 0) > 0 || (correction.removeTags?.length ?? 0) > 0) {
        const current = Array.isArray(data.tags) ? (data.tags as string[]) : [];
        const removed = new Set(normalizeTags(correction.removeTags ?? []));
        const tags = normalizeTags([...current, ...(correction.addTags ?? [])]).filter(
          (tag) => !removed.has(tag)
        );
        update.tags = tags;
        nextState.tags = tags;
        txFields.push('tags');
      }
      if (correction.setNote !== undefined) {
        update.note = correction.setNote;
        nextState.note = correction.setNote;
        txFields.push('note');
      }
      if (correction.clearReimbursement !== undefined) {
        update.reimbursement = null;
        nextState.reimbursement = null;
        txFields.push('reimbursement');
      }
      if (correction.setReimbursement !== undefined) {
        // The correction describes the complete desired marking (see
        // schema.ts). `clearedAt` is server-stamped: kept when the marking
        // was already cleared, stamped on the pending -> cleared
        // transition, and null while pending — the same lifecycle the app's
        // own reimbursement writes follow.
        const existing = cloneReimbursement(data.reimbursement);
        const r = correction.setReimbursement;
        const next: Record<string, unknown> = {
          type: r.type,
          note: r.note ?? null,
          status: r.status,
          linkedTransactionId: r.linkedTransactionId ?? null,
          clearedAt:
            r.status === 'cleared'
              ? existing?.status === 'cleared' && existing.clearedAt != null
                ? existing.clearedAt
                : Timestamp.now()
              : null,
        };
        if (r.amount !== undefined) next.amount = r.amount;
        update.reimbursement = next;
        nextState.reimbursement = cloneReimbursement(next);
        txFields.push('reimbursement');
      }
      tx.update(ref, update);
      return { txFields, directAfter: nextState };
    });
    appliedFields.push(...directResult.txFields);
    directAfter = directResult.directAfter;
  }

  const rollbackDirectFields = async () => {
    if (!hasDirect || !directAfter) return;
    const expected = directAfter;
    await db
      .runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return;
        const current = captureBefore(snap.data()!);
        const rollback: Record<string, unknown> = {};
        if (
          appliedFields.includes('splits') &&
          current.isSplit === expected.isSplit &&
          sameJsonValue(current.splits, expected.splits)
        ) {
          rollback.isSplit = before.isSplit;
          rollback.splits = before.splits;
        }
        if (appliedFields.includes('tags') && sameJsonValue(current.tags, expected.tags)) {
          rollback.tags = before.tags;
        }
        if (appliedFields.includes('note') && current.note === expected.note) {
          rollback.note = before.note;
        }
        if (
          appliedFields.includes('reimbursement') &&
          sameJsonValue(current.reimbursement, expected.reimbursement)
        ) {
          rollback.reimbursement = before.reimbursement;
        }
        if (Object.keys(rollback).length > 0) {
          rollback.updatedAt = FieldValue.serverTimestamp();
          tx.update(ref, rollback);
        }
      })
      .catch((rollbackErr) => {
        console.error(
          `Bridge write: failed to roll back direct fields for ${correction.transactionId}:`,
          rollbackErr
        );
      });
  };

  // 2) Category change through the categorization command service — the same
  //    path (and audit trail) as the MCP recategorize tool. Enforces
  //    `expectedUpdateMillis` (or the verified post-direct-write updateTime)
  //    through both previewCorrection and applyCorrection so a concurrent edit
  //    cannot slip in between reads, maps stale-preview rejections to
  //    BridgeStaleError, and rolls back direct writes on any failure.
  let categoryOperationId: string | null = null;
  if (correction.setCategoryId !== undefined) {
    try {
      if (hasDirect && directAfter) {
        const midSnap = await ref.get();
        if (!midSnap.exists) {
          throw new BridgeStaleError(correction.transactionId);
        }
        const midState = captureBefore(midSnap.data()!);
        const directIntact =
          (!appliedFields.includes('splits') ||
            (midState.isSplit === directAfter.isSplit &&
              sameJsonValue(midState.splits, directAfter.splits))) &&
          (!appliedFields.includes('tags') || sameJsonValue(midState.tags, directAfter.tags)) &&
          (!appliedFields.includes('note') || midState.note === directAfter.note) &&
          (!appliedFields.includes('reimbursement') ||
            sameJsonValue(midState.reimbursement, directAfter.reimbursement));
        if (!directIntact || midState.categoryId !== before.categoryId) {
          throw new BridgeStaleError(correction.transactionId);
        }
        categoryExpectedMillis = midSnap.updateTime!.toMillis();
      }

      const preview = await previewCorrection(db, userId, actorId, {
        transactionId: correction.transactionId,
        categoryId: correction.setCategoryId,
        past: false,
        future: false,
        expectedUpdateMillis: categoryExpectedMillis,
      });
      categoryOperationId = randomUUID();
      await applyCorrection(db, userId, actorId, preview.proposalId, categoryOperationId);
      appliedFields.push('category');
    } catch (err) {
      await rollbackDirectFields();
      if (isStalePreviewError(err)) {
        throw new BridgeStaleError(correction.transactionId);
      }
      throw err;
    }
  }

  const afterSnap = await ref.get();
  return { before, after: captureBefore(afterSnap.data()!), categoryOperationId, appliedFields };
}
