import { randomUUID } from 'crypto';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { isAssignableCategory } from '../categorization/categoryRegistry.js';
import { validCurrent } from '../categorization/commandService.js';
import { parseCorrectionsFile, type BridgeCorrection } from './schema.js';
import {
  applyTransactionChanges,
  captureBefore,
  hasBundledReimbursement,
  BridgeStaleError,
  type TransactionBefore,
} from './transactionWrites.js';

/**
 * Bridge queue service: import -> pending review -> approve/reject -> apply
 * -> undo. Mirrors the categorization proposal machinery's shape
 * (`categorization/commandService.ts`) as a sibling implementation, per the
 * plan (§3.2c): the proposal system is built for rule/counterparty changes,
 * not arbitrary per-transaction edits.
 *
 * Collections (all under `users/{ownerId}/`):
 * - `bridgeCorrections/{correctionId}` — one doc per proposed correction,
 *   status `pending | applied | rejected | stale | failed | undone`.
 *   NOTHING is applied at import time unless the file carries Fernando's
 *   chat-approval block (see `schema.ts`): then each valid item is applied
 *   on import through the same path as an in-app approval, with the
 *   approval provenance recorded on the item. Validation and the stale
 *   lock apply exactly as for queued items.
 * - `bridgeOperations/{correctionId}` — audit record for an applied item
 *   (before/after values), in the style of `categorizationOperations`.
 * - `bridgeState/main` — last snapshot metadata, with bounded per-file
 *   processed Drive records under `bridgeState/main/processedFiles/{fileId}`
 *   (plus legacy map read fallback) and an in-flight snapshot poll lease at
 *   `bridgeState/snapshotLock`.
 */

export type BridgeCorrectionStatus =
  | 'pending'
  | 'applied'
  | 'rejected'
  | 'stale'
  | 'failed'
  | 'undone';

const UNDO_WINDOW_MS = 90 * 86400_000;
const APPLY_CLAIM_LEASE_MS = 2 * 60_000;

function ownerRoot(db: Firestore, ownerId: string) {
  return db.collection('users').doc(ownerId);
}

function cents(amount: number): number {
  return Math.round(amount * 100);
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export interface ImportSummary {
  fileError: string | null;
  /** Why a present approval block was rejected (file imported unapproved). */
  approvalError: string | null;
  created: number;
  skippedExisting: number;
  pending: number;
  rejected: number;
  stale: number;
  /** Items applied on import because the file carried a valid approval. */
  autoApplied: number;
  /** Approved items whose apply failed (parked as `failed`, see the item). */
  applyFailed: number;
}

interface CategoryShape {
  id: string;
  parentId: string | null;
  archived?: boolean;
  status?: string;
}

/**
 * Validate one corrections file's content against live data and write each
 * item into the review queue. Whole-file schema failures create nothing;
 * per-item problems (unknown IDs, split sums, staleness) are recorded on the
 * item itself with a machine-readable `statusReason`, so the reviewing AI
 * sees next day what did not land and why.
 */
export async function importCorrectionsContent(
  db: Firestore,
  ownerId: string,
  source: { fileId: string; fileName: string },
  raw: unknown
): Promise<ImportSummary> {
  const summary: ImportSummary = {
    fileError: null,
    approvalError: null,
    created: 0,
    skippedExisting: 0,
    pending: 0,
    rejected: 0,
    stale: 0,
    autoApplied: 0,
    applyFailed: 0,
  };

  const parsed = parseCorrectionsFile(raw);
  if (!parsed.ok) {
    summary.fileError = parsed.error;
    return summary;
  }
  const file = parsed.file;
  // A valid approval block means Fernando already approved these items in
  // chat: valid items are applied on import through the same path as an
  // in-app approval instead of waiting in the queue. A malformed block is
  // ignored (file imported as unapproved) but reported, never silent.
  const approval = parsed.approval;
  summary.approvalError = parsed.approvalError;
  if (parsed.approvalError) {
    console.warn(
      `Bridge importer: ${source.fileName} carries a malformed approval block ` +
        `(${parsed.approvalError}); importing as unapproved`
    );
  }

  const owner = ownerRoot(db, ownerId);
  const categoriesSnap = await owner.collection('categories').get();
  const categories: CategoryShape[] = categoriesSnap.docs.map((d) => ({
    id: d.id,
    parentId: (d.data().parentId as string | null) ?? null,
    archived: d.data().archived as boolean | undefined,
    status: d.data().status as string | undefined,
  }));

  const seenTransactions = new Set<string>();

  for (const correction of file.corrections) {
    const ref = owner.collection('bridgeCorrections').doc(correction.correctionId);
    const existing = await ref.get();
    if (existing.exists) {
      summary.skippedExisting++;
      continue;
    }

    let status: BridgeCorrectionStatus = 'pending';
    let statusReason: string | null = null;
    let before: TransactionBefore | null = null;
    let transactionSummary: Record<string, unknown> | null = null;

    const txnRef = owner.collection('transactions').doc(correction.transactionId);
    const txnSnap = correction.transactionId.includes('/')
      ? null
      : await txnRef.get();

    if (!txnSnap || !txnSnap.exists) {
      status = 'rejected';
      statusReason = 'unknown_transaction';
    } else {
      const data = txnSnap.data()!;
      before = captureBefore(data);
      transactionSummary = {
        date: data.date?.toDate?.()?.toISOString?.() ?? null,
        amount: data.amount ?? null,
        counterparty: data.counterparty ?? null,
        description: data.description ?? null,
        categoryId: data.categoryId ?? null,
      };

      if (
        correction.setCategoryId !== undefined &&
        correction.setSplits !== undefined
      ) {
        // After a split, the top-level category is meaningless (and the
        // command service refuses split transactions). One or the other.
        status = 'rejected';
        statusReason = 'conflicting_fields';
      } else if (correction.setCategoryId !== undefined && !validCurrent(data)) {
        status = 'rejected';
        statusReason =
          data.isSplit === true || (Array.isArray(data.splits) && data.splits.length > 0)
            ? 'transaction_is_split'
            : 'transaction_is_transfer';
      } else if (
        correction.setCategoryId != null &&
        !categories.some((c) => c.id === correction.setCategoryId)
      ) {
        status = 'rejected';
        statusReason = 'unknown_category';
      } else if (
        correction.setCategoryId != null &&
        !isAssignableCategory(correction.setCategoryId, categories)
      ) {
        status = 'rejected';
        statusReason = 'category_not_assignable';
      } else if (correction.setSplits !== undefined) {
        const splitCategoryBad = correction.setSplits.some(
          (s) => !isAssignableCategory(s.categoryId, categories)
        );
        const splitTotal = correction.setSplits.reduce((sum, s) => sum + cents(s.amount), 0);
        if (data.reimbursement != null) {
          status = 'rejected';
          statusReason = 'transaction_is_reimbursed';
        } else if (splitCategoryBad) {
          status = 'rejected';
          statusReason = 'unknown_category';
        } else if (splitTotal !== cents(Math.abs(data.amount ?? 0))) {
          status = 'rejected';
          statusReason = 'split_sum_mismatch';
        }
      }

      if (status === 'pending' && correction.setReimbursement !== undefined) {
        // Reimbursement validation mirrors the guards the app's own
        // reimbursement writes enforce (useMarkAsReimbursable /
        // recordReimbursement): no markings on split or non-expense
        // transactions, never overwrite bundled allocations, amounts
        // cent-exact and never above the transaction amount, and a linked
        // transaction that actually exists.
        const r = correction.setReimbursement;
        if (correction.clearReimbursement !== undefined || correction.setSplits !== undefined) {
          status = 'rejected';
          statusReason = 'conflicting_fields';
        } else if (
          data.isSplit === true ||
          (Array.isArray(data.splits) && data.splits.length > 0)
        ) {
          status = 'rejected';
          statusReason = 'transaction_is_split';
        } else if ((data.amount ?? 0) >= 0) {
          status = 'rejected';
          statusReason = 'transaction_not_expense';
        } else if (hasBundledReimbursement(data.reimbursement)) {
          status = 'rejected';
          statusReason = 'bundled_reimbursement_not_supported';
        } else if (
          r.amount !== undefined &&
          (Math.abs(Math.round(r.amount * 100) - r.amount * 100) > 0.000001 ||
            Math.round(r.amount * 100) > cents(Math.abs(data.amount ?? 0)))
        ) {
          status = 'rejected';
          statusReason = 'invalid_reimbursement_amount';
        } else if (r.linkedTransactionId != null) {
          const linkedId = r.linkedTransactionId;
          const linkedSnap =
            linkedId === correction.transactionId || linkedId.includes('/')
              ? null
              : await owner.collection('transactions').doc(linkedId).get();
          if (!linkedSnap || !linkedSnap.exists) {
            status = 'rejected';
            statusReason = 'unknown_linked_transaction';
          }
        }
      } else if (status === 'pending' && correction.clearReimbursement !== undefined) {
        if (correction.setSplits !== undefined) {
          status = 'rejected';
          statusReason = 'conflicting_fields';
        } else if (hasBundledReimbursement(data.reimbursement)) {
          status = 'rejected';
          statusReason = 'bundled_reimbursement_not_supported';
        }
      }

      if (status === 'pending' && seenTransactions.has(correction.transactionId)) {
        // Two valid corrections for one transaction in a single file would
        // race on the same optimistic lock; queue only the first.
        status = 'rejected';
        statusReason = 'duplicate_transaction_in_file';
      }

      if (status === 'pending') {
        const expectedMillis = Date.parse(correction.expectedUpdatedAt);
        if (!Number.isFinite(expectedMillis) || expectedMillis !== txnSnap.updateTime!.toMillis()) {
          status = 'stale';
          statusReason = 'stale_updated_at';
        }
      }
    }
    if (status === 'pending') {
      seenTransactions.add(correction.transactionId);
    }

    const proposed: Record<string, unknown> = {};
    if (correction.setCategoryId !== undefined) proposed.setCategoryId = correction.setCategoryId;
    if (correction.setSplits !== undefined) {
      proposed.setSplits = correction.setSplits.map((s) => ({
        amount: s.amount,
        categoryId: s.categoryId,
        note: s.note ?? null,
      }));
    }
    if (correction.addTags !== undefined) proposed.addTags = correction.addTags;
    if (correction.removeTags !== undefined) proposed.removeTags = correction.removeTags;
    if (correction.setNote !== undefined) proposed.setNote = correction.setNote;
    if (correction.setReimbursement !== undefined) {
      proposed.setReimbursement = {
        type: correction.setReimbursement.type,
        status: correction.setReimbursement.status,
        ...(correction.setReimbursement.amount !== undefined
          ? { amount: correction.setReimbursement.amount }
          : {}),
        linkedTransactionId: correction.setReimbursement.linkedTransactionId ?? null,
        note: correction.setReimbursement.note ?? null,
      };
    }
    if (correction.clearReimbursement !== undefined) proposed.clearReimbursement = true;

    await ref.set({
      correctionId: correction.correctionId,
      transactionId: correction.transactionId,
      status,
      statusReason,
      reason: correction.reason,
      confidence: correction.confidence,
      createdBy: file.createdBy ?? null,
      forSnapshot: file.forSnapshot ?? null,
      sourceFileId: source.fileId,
      sourceFileName: source.fileName,
      expectedUpdatedAt: correction.expectedUpdatedAt,
      proposed,
      before,
      transaction: transactionSummary,
      // Chat-approval provenance (null for unapproved files). Recorded on
      // every item of an approved file, including ones validation parks:
      // the approval was real, the parking is the safety lock doing its job.
      approval: approval
        ? {
            approvedBy: approval.approvedBy,
            approvedVia: approval.approvedVia,
            approvedAt: approval.approvedAt,
          }
        : null,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    summary.created++;

    if (status === 'pending' && approval) {
      // Chat-approved: apply now, through the exact path an in-app approval
      // uses (shared write logic, bridgeOperations audit record, undo
      // window). The stale lock is re-checked inside and still wins: a
      // transaction that changed since the snapshot is parked, never
      // forced. Any other apply failure leaves the item `failed` with the
      // error as its statusReason (approveBridgeCorrection does that
      // before throwing); it must not wedge the rest of the file.
      try {
        const result = await approveBridgeCorrection(db, ownerId, correction.correctionId);
        if (result.status === 'applied') {
          summary.autoApplied++;
          continue;
        }
        status = 'stale';
      } catch (err) {
        summary.applyFailed++;
        console.error(
          `Bridge importer: auto-apply of ${correction.correctionId} from ${source.fileName} failed:`,
          err instanceof Error ? err.message : err
        );
        continue;
      }
    }

    if (status === 'pending') summary.pending++;
    else if (status === 'rejected') summary.rejected++;
    else if (status === 'stale') summary.stale++;
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Review queue
// ---------------------------------------------------------------------------

export async function listBridgeReviewQueue(
  db: Firestore,
  ownerId: string,
  status: BridgeCorrectionStatus = 'pending',
  limit = 100
) {
  const snap = await ownerRoot(db, ownerId)
    .collection('bridgeCorrections')
    .where('status', '==', status)
    .orderBy('createdAt', 'asc')
    .limit(Math.min(500, Math.max(1, limit)))
    .get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function rejectBridgeCorrection(
  db: Firestore,
  ownerId: string,
  correctionId: string,
  actorId: string = ownerId
) {
  const ref = ownerRoot(db, ownerId).collection('bridgeCorrections').doc(correctionId);
  const nowMs = Date.now();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error(`Bridge correction not found: ${correctionId}`);
    const data = snap.data()!;
    if (data.status !== 'pending' && data.status !== 'stale') {
      throw new Error(`Correction is not pending or stale (status: ${data.status})`);
    }
    const existingClaim = data.applyClaim as
      | { id?: string; expiresAt?: { toMillis?: () => number } }
      | undefined;
    if (existingClaim?.id && (existingClaim.expiresAt?.toMillis?.() ?? 0) > nowMs) {
      throw new Error(`Correction is already being applied: ${correctionId}`);
    }
    const verb = data.status === 'stale' ? 'dismissed' : 'rejected';
    tx.update(ref, {
      status: 'rejected',
      statusReason: actorId === ownerId ? `${verb}_by_owner` : `${verb}_by_editor`,
      applyClaim: FieldValue.delete(),
      decidedBy: actorId,
      decidedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
  return { correctionId, status: 'rejected' };
}

// ---------------------------------------------------------------------------
// Apply / undo
// ---------------------------------------------------------------------------

/**
 * Apply one approved correction through the shared write path
 * (`transactionWrites.ts`). Claims `bridgeCorrections/{correctionId}` with a
 * transactional lease before mutating the transaction so concurrent approvals
 * cannot race or overwrite an in-flight/applied item to `stale`, and commits
 * completion or error transitions transactionally.
 */
export async function approveBridgeCorrection(
  db: Firestore,
  ownerId: string,
  correctionId: string,
  actorId: string = ownerId
) {
  const owner = ownerRoot(db, ownerId);
  const ref = owner.collection('bridgeCorrections').doc(correctionId);
  const claimId = randomUUID();
  const nowMs = Date.now();

  const claimResult = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error(`Bridge correction not found: ${correctionId}`);
    const itemData = snap.data()!;
    if (itemData.status === 'applied') return { kind: 'already_applied' as const };
    if (itemData.status !== 'pending') {
      throw new Error(`Correction is not pending (status: ${itemData.status})`);
    }
    const existingClaim = itemData.applyClaim as
      | { id?: string; expiresAt?: { toMillis?: () => number } }
      | undefined;
    if (existingClaim?.id && (existingClaim.expiresAt?.toMillis?.() ?? 0) > nowMs) {
      return { kind: 'in_flight' as const };
    }
    tx.update(ref, {
      applyClaim: {
        id: claimId,
        actorId,
        expiresAt: Timestamp.fromMillis(nowMs + APPLY_CLAIM_LEASE_MS),
      },
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { kind: 'claimed' as const, data: itemData };
  });

  if (claimResult.kind === 'already_applied') return { correctionId, status: 'applied' };
  if (claimResult.kind === 'in_flight') {
    throw new Error(`Correction is already being applied: ${correctionId}`);
  }
  const data = claimResult.data;

  const proposed = data.proposed as Record<string, unknown>;
  const correction: BridgeCorrection = {
    correctionId,
    transactionId: data.transactionId as string,
    expectedUpdatedAt: data.expectedUpdatedAt as string,
    ...(proposed.setCategoryId !== undefined
      ? { setCategoryId: proposed.setCategoryId as string | null }
      : {}),
    ...(proposed.setSplits !== undefined
      ? { setSplits: proposed.setSplits as BridgeCorrection['setSplits'] }
      : {}),
    ...(proposed.addTags !== undefined ? { addTags: proposed.addTags as string[] } : {}),
    ...(proposed.removeTags !== undefined ? { removeTags: proposed.removeTags as string[] } : {}),
    ...(proposed.setNote !== undefined ? { setNote: proposed.setNote as string | null } : {}),
    ...(proposed.setReimbursement !== undefined
      ? { setReimbursement: proposed.setReimbursement as BridgeCorrection['setReimbursement'] }
      : {}),
    ...(proposed.clearReimbursement !== undefined
      ? { clearReimbursement: true as const }
      : {}),
    reason: data.reason as string,
    confidence: data.confidence as number,
  };
  const expectedMillis = Date.parse(correction.expectedUpdatedAt);

  try {
    const applied = await applyTransactionChanges(
      db,
      ownerId,
      correction,
      expectedMillis,
      actorId
    );
    const opRef = owner.collection('bridgeOperations').doc(correctionId);
    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(ref);
      const currentStatus = fresh.data()?.status as BridgeCorrectionStatus | undefined;
      if (currentStatus === 'applied') return;
      tx.set(opRef, {
        correctionId,
        transactionId: correction.transactionId,
        actorId,
        status: 'applied',
        before: applied.before,
        after: applied.after,
        appliedFields: applied.appliedFields,
        categoryOperationId: applied.categoryOperationId,
        sourceFileId: data.sourceFileId ?? null,
        appliedAt: FieldValue.serverTimestamp(),
      });
      tx.update(ref, {
        status: 'applied',
        statusReason: null,
        applyClaim: FieldValue.delete(),
        decidedBy: actorId,
        decidedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
    return { correctionId, status: 'applied' };
  } catch (err) {
    if (err instanceof BridgeStaleError) {
      // Guard against races: if another caller already applied this item or
      // holds a newer claim, never overwrite it to `stale`.
      const finalStatus = await db.runTransaction(async (tx) => {
        const fresh = await tx.get(ref);
        const freshData = fresh.data();
        const currentStatus = freshData?.status as BridgeCorrectionStatus | undefined;
        if (currentStatus === 'applied') return 'applied' as const;
        const freshClaimId = (freshData?.applyClaim as { id?: string } | undefined)?.id;
        if (currentStatus === 'pending' && freshClaimId === claimId) {
          tx.update(ref, {
            status: 'stale',
            statusReason: 'stale_updated_at',
            applyClaim: FieldValue.delete(),
            updatedAt: FieldValue.serverTimestamp(),
          });
          return 'stale' as const;
        }
        return currentStatus ?? ('stale' as const);
      });
      return { correctionId, status: finalStatus };
    }
    const message = err instanceof Error ? err.message : 'Unknown error';
    const finalStatus = await db.runTransaction(async (tx) => {
      const fresh = await tx.get(ref);
      const freshData = fresh.data();
      const currentStatus = freshData?.status as BridgeCorrectionStatus | undefined;
      if (currentStatus === 'applied') return 'applied' as const;
      const freshClaimId = (freshData?.applyClaim as { id?: string } | undefined)?.id;
      if (currentStatus === 'pending' && freshClaimId === claimId) {
        tx.update(ref, {
          status: 'failed',
          statusReason: message,
          applyClaim: FieldValue.delete(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      return currentStatus ?? ('failed' as const);
    });
    if (finalStatus === 'applied') {
      return { correctionId, status: 'applied' };
    }
    throw err;
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Undo an applied correction by restoring its recorded before-values —
 * but only for fields whose current value still equals what the bridge set
 * (the same conflict rule `undoCorrection` uses). A transaction edited since
 * is left untouched and reported as a conflict.
 */
export async function undoBridgeCorrection(
  db: Firestore,
  ownerId: string,
  correctionId: string,
  actorId: string = ownerId
) {
  const owner = ownerRoot(db, ownerId);
  const opRef = owner.collection('bridgeOperations').doc(correctionId);
  const opSnap = await opRef.get();
  if (!opSnap.exists) throw new Error(`Bridge operation not found: ${correctionId}`);
  const op = opSnap.data()!;
  if (op.status !== 'applied') throw new Error(`Operation is not applied (status: ${op.status})`);
  const appliedAt = op.appliedAt?.toMillis?.() ?? 0;
  if (appliedAt && appliedAt < Date.now() - UNDO_WINDOW_MS) {
    throw new Error('Undo window expired');
  }

  const before = op.before as TransactionBefore;
  const after = op.after as TransactionBefore;
  const appliedFields = (op.appliedFields as string[]) ?? [];
  const txnRef = owner.collection('transactions').doc(op.transactionId as string);

  const restored = await db.runTransaction(async (tx) => {
    const snap = await tx.get(txnRef);
    if (!snap.exists) return false;
    const current = captureBefore(snap.data()!);

    if (appliedFields.includes('category')) {
      const categorization = snap.data()!.categorization as Record<string, unknown> | undefined;
      if (categorization?.operationId !== op.categoryOperationId) return false;
    }
    if (appliedFields.includes('splits')) {
      if (current.isSplit !== after.isSplit || !sameValue(current.splits, after.splits)) return false;
    }
    if (appliedFields.includes('tags') && !sameValue(current.tags, after.tags)) return false;
    if (appliedFields.includes('note') && current.note !== after.note) return false;
    if (
      appliedFields.includes('reimbursement') &&
      !sameValue(current.reimbursement, after.reimbursement)
    ) {
      return false;
    }

    const update: Record<string, unknown> = { updatedAt: FieldValue.serverTimestamp() };
    if (appliedFields.includes('category')) {
      update.categoryId = before.categoryId;
      update.categorySource = before.categorySource;
      update.categoryConfidence = before.categoryConfidence;
      update.categorization = before.categorization ?? FieldValue.delete();
    }
    if (appliedFields.includes('splits')) {
      update.isSplit = before.isSplit;
      update.splits = before.splits;
    }
    if (appliedFields.includes('tags')) update.tags = before.tags;
    if (appliedFields.includes('note')) update.note = before.note;
    if (appliedFields.includes('reimbursement')) {
      update.reimbursement = before.reimbursement;
    }
    tx.update(txnRef, update);
    return true;
  });

  if (!restored) {
    return { correctionId, status: 'applied', conflict: true };
  }

  const batch = db.batch();
  batch.update(opRef, {
    status: 'undone',
    undoneBy: actorId,
    undoneAt: FieldValue.serverTimestamp(),
  });
  batch.update(owner.collection('bridgeCorrections').doc(correctionId), {
    status: 'undone',
    undoneBy: actorId,
    updatedAt: FieldValue.serverTimestamp(),
  });
  await batch.commit();
  return { correctionId, status: 'undone', conflict: false };
}

// ---------------------------------------------------------------------------
// Importer bookkeeping (bridgeState)
// ---------------------------------------------------------------------------

/**
 * Check whether a Drive file ID has already been processed. Checks the
 * bounded per-file doc (`bridgeState/main/processedFiles/{fileId}`) first,
 * falling back to the legacy `bridgeState/main.processedFiles` map for files
 * recorded before the subcollection migration.
 */
export async function isBridgeFileProcessed(
  db: Firestore,
  ownerId: string,
  fileId: string
): Promise<boolean> {
  const stateRef = ownerRoot(db, ownerId).collection('bridgeState').doc('main');
  const fileSnap = await stateRef.collection('processedFiles').doc(fileId).get();
  if (fileSnap.exists) return true;
  const legacySnap = await stateRef.get();
  const processed = legacySnap.data()?.processedFiles as Record<string, unknown> | undefined;
  return !!processed && fileId in processed;
}

/**
 * Record a processed Drive file as its own document under
 * `bridgeState/main/processedFiles/{fileId}` so `bridgeState/main` never
 * grows unboundedly toward Firestore's 1 MiB document limit.
 */
export async function recordBridgeFileProcessed(
  db: Firestore,
  ownerId: string,
  fileId: string,
  outcome: Record<string, unknown>
): Promise<void> {
  await ownerRoot(db, ownerId)
    .collection('bridgeState')
    .doc('main')
    .collection('processedFiles')
    .doc(fileId)
    .set({
      fileId,
      ...outcome,
      at: FieldValue.serverTimestamp(),
    });
}

/**
 * Acquire a transactional lease for `pollBridgeSnapshotRequests` so a run
 * lasting >60s cannot overlap with the next 1-minute scheduled invocation.
 */
export async function acquireBridgeSnapshotPollLock(
  db: Firestore,
  ownerId: string,
  runId: string,
  leaseMs = 5 * 60_000,
  nowMs = Date.now()
): Promise<boolean> {
  const lockRef = ownerRoot(db, ownerId).collection('bridgeState').doc('snapshotLock');
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(lockRef);
    const data = snap.data();
    const expiresAtMs = data?.expiresAt?.toMillis?.() ?? 0;
    if (snap.exists && expiresAtMs > nowMs && data?.runId !== runId) {
      return false;
    }
    tx.set(lockRef, {
      runId,
      acquiredAt: FieldValue.serverTimestamp(),
      expiresAt: Timestamp.fromMillis(nowMs + leaseMs),
    });
    return true;
  });
}

/**
 * Release the snapshot poll lease if still owned by `runId` (so a slow run
 * whose lease expired cannot clear a newer run's lock).
 */
export async function releaseBridgeSnapshotPollLock(
  db: Firestore,
  ownerId: string,
  runId: string
): Promise<void> {
  const lockRef = ownerRoot(db, ownerId).collection('bridgeState').doc('snapshotLock');
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(lockRef);
    if (snap.exists && snap.data()?.runId === runId) {
      tx.delete(lockRef);
    }
  });
}

export async function recordBridgeSnapshot(
  db: Firestore,
  ownerId: string,
  info: { fileId: string; fileName: string; date: string }
): Promise<void> {
  await ownerRoot(db, ownerId)
    .collection('bridgeState')
    .doc('main')
    .set(
      {
        lastSnapshotFileId: info.fileId,
        lastSnapshotFileName: info.fileName,
        lastSnapshotDate: info.date,
        lastSnapshotAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
}
