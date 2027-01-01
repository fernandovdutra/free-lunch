import { z } from 'zod';

/**
 * Wire formats for the AI bridge file exchange (see
 * ~/workspace/free-lunch-bridge/plan.md §3.2). Both formats are versioned;
 * unknown versions are rejected, never guessed at.
 *
 * The corrections file is UNTRUSTED input even though Fernando controls the
 * Drive folder: strict schema, allow-listed fields only (zod strips unknown
 * keys), no deletes (mirroring the MCP server's no-delete rule).
 */

export const SNAPSHOT_SCHEMA_VERSION = 1;
export const CORRECTIONS_SCHEMA_VERSION = 1;

// ---------------------------------------------------------------------------
// Snapshot (Free Lunch -> AI)
// ---------------------------------------------------------------------------

export interface BridgeSnapshotTransaction {
  /** Firestore doc ID — the corrections key. */
  id: string;
  date: string; // yyyy-MM-dd (Europe/Amsterdam)
  amount: number;
  currency: string;
  counterparty: string | null;
  description: string;
  categoryId: string | null;
  categorySource: string;
  categoryConfidence: number;
  isSplit: boolean;
  splits: Array<{ amount: number; categoryId: string; note: string | null }> | null;
  tags: string[];
  note: string | null;
  reimbursement: unknown;
  bankAccountId: string | null;
  source: string | null;
  /** Firestore updateTime as ISO string — the optimistic-lock token. */
  updatedAt: string;
}

export interface BridgeSnapshot {
  schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION;
  kind: 'free-lunch-snapshot';
  generatedAt: string;
  /** yyyy-MM-dd (Europe/Amsterdam) — the day the snapshot was generated. */
  date: string;
  windowDays: number;
  categories: Array<{ id: string; name: string; parentId: string | null }>;
  transactions: BridgeSnapshotTransaction[];
  context: {
    budgets: Array<{
      id: string;
      name: string;
      categoryId: string;
      categoryName: string | null;
      monthlyLimit: number;
      alertThreshold: number;
      spentThisMonth: number;
    }>;
    goals: Array<{
      id: string;
      name: string;
      type: string;
      targetAmount: number;
      currentAmount: number;
      progressPct: number;
      status: string;
      targetDate: string | null;
    }>;
    advisorMemory: unknown;
    bankConnections: Array<{
      id: string;
      bankName: string | null;
      status: string | null;
      lastSync: string | null;
    }>;
  };
}

// ---------------------------------------------------------------------------
// Corrections (AI -> Free Lunch)
// ---------------------------------------------------------------------------

const splitSchema = z.object({
  // Stored convention (src/lib/splits.ts, useSetTransactionSplit): split
  // amounts are POSITIVE euros, at least 2 rows, summing cent-exactly to
  // abs(transaction.amount). The sum itself is checked by the importer,
  // which knows the transaction amount.
  amount: z.number().finite().positive(),
  categoryId: z.string().min(1),
  note: z.string().nullable().optional(),
});

/**
 * Reimbursement marking to write onto the transaction, mirroring the shape
 * the app itself stores (`ReimbursementInfo` in src/types/index.ts). The
 * object describes the complete desired marking:
 * - `type` is the app's closed union ('work' | 'personal'); the data model
 *   has no third type, so the bridge cannot invent one.
 * - `status` is 'pending' (awaiting repayment) or 'cleared' (repaid).
 * - An omitted `amount` means the full transaction amount (the stored
 *   convention omits the field for full reimbursements).
 * - An omitted/null `linkedTransactionId` or `note` clears that field.
 * - `clearedAt` is never taken from the file; the server stamps it when a
 *   marking transitions to cleared, and clears it for pending.
 */
const reimbursementSchema = z.object({
  type: z.enum(['work', 'personal']),
  status: z.enum(['pending', 'cleared']),
  amount: z.number().finite().positive().optional(),
  linkedTransactionId: z.string().min(1).max(256).nullable().optional(),
  note: z.string().max(2000).nullable().optional(),
});

export const correctionSchema = z
  .object({
    /** Unique per correction; the Firestore doc ID, which makes retries safe. */
    correctionId: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[\w-]+$/, 'correctionId may only contain letters, digits, "_" and "-"'),
    transactionId: z.string().min(1).max(256),
    /** The snapshot's `updatedAt` for this transaction (optimistic lock). */
    expectedUpdatedAt: z.string().datetime(),
    /** Category to set; null clears it. Omit = unchanged. */
    setCategoryId: z.string().min(1).nullable().optional(),
    /** Replace the split allocation wholesale. Omit = unchanged. */
    setSplits: z.array(splitSchema).min(2).max(50).optional(),
    addTags: z.array(z.string().min(1).max(80)).max(50).optional(),
    removeTags: z.array(z.string().min(1).max(80)).max(50).optional(),
    /** Note to set; null clears it. Omit = unchanged. */
    setNote: z.string().max(4000).nullable().optional(),
    /** Reimbursement marking to set (see reimbursementSchema). Omit = unchanged. */
    setReimbursement: reimbursementSchema.optional(),
    /** Remove the reimbursement marking entirely. Omit = unchanged. */
    clearReimbursement: z.literal(true).optional(),
    /** The reviewing AI's human-readable explanation. */
    reason: z.string().min(1).max(2000),
    confidence: z.number().min(0).max(1),
  })
  .refine(
    (c) =>
      c.setCategoryId !== undefined ||
      c.setSplits !== undefined ||
      (c.addTags?.length ?? 0) > 0 ||
      (c.removeTags?.length ?? 0) > 0 ||
      c.setNote !== undefined ||
      c.setReimbursement !== undefined ||
      c.clearReimbursement !== undefined,
    { message: 'Correction proposes no change' }
  );

export type BridgeCorrection = z.infer<typeof correctionSchema>;
export type BridgeSplit = z.infer<typeof splitSchema>;
export type BridgeReimbursement = z.infer<typeof reimbursementSchema>;

/**
 * Chat-approval marker for a whole corrections file: Fernando reviewed the
 * file's items in chat with the AI and approved them there, so the importer
 * applies them on import instead of queueing them for a second, in-app
 * approval (see docs/AI_BRIDGE.md for the trust model).
 *
 * The block is deliberately NOT part of `correctionsFileSchema`: it is
 * validated separately in `parseCorrectionsFile`, so a malformed block can
 * never fail the whole file — the file is imported as unapproved (queued as
 * usual) and the problem is reported via `approvalError`.
 */
const approvalSchema = z.object({
  /** Who approved the file (e.g. "Fernando"). */
  approvedBy: z.string().trim().min(1).max(200),
  /** Where the approval happened (e.g. "chat"). */
  approvedVia: z.string().trim().min(1).max(200),
  /** When the approval happened (ISO timestamp). */
  approvedAt: z.string().datetime(),
});

export type BridgeApproval = z.infer<typeof approvalSchema>;

export const correctionsFileSchema = z.object({
  schemaVersion: z.literal(CORRECTIONS_SCHEMA_VERSION),
  kind: z.literal('free-lunch-corrections'),
  /** Snapshot date (yyyy-MM-dd) this file answers. Informational. */
  forSnapshot: z.string().optional(),
  createdBy: z.string().max(200).optional(),
  corrections: z.array(correctionSchema).max(500),
});

export type BridgeCorrectionsFile = z.infer<typeof correctionsFileSchema>;

export type ParseCorrectionsResult =
  | {
      ok: true;
      file: BridgeCorrectionsFile;
      /** Valid chat-approval marker, or null when the file is unapproved. */
      approval: BridgeApproval | null;
      /**
       * Why a present approval block was rejected (malformed). The file is
       * still imported, as unapproved; this is surfaced in the import
       * summary so a broken marker never silently looks like an approval —
       * and never triggers one either.
       */
      approvalError: string | null;
    }
  | { ok: false; error: string };

/** Validate an untrusted corrections payload against the file schema. */
export function parseCorrectionsFile(input: unknown): ParseCorrectionsResult {
  const parsed = correctionsFileSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
  }

  let approval: BridgeApproval | null = null;
  let approvalError: string | null = null;
  if (
    typeof input === 'object' &&
    input !== null &&
    'approval' in input &&
    (input as { approval?: unknown }).approval !== undefined
  ) {
    const marker = approvalSchema.safeParse((input as { approval?: unknown }).approval);
    if (marker.success) {
      approval = marker.data;
    } else {
      approvalError = marker.error.issues
        .map((i) => `approval.${i.path.join('.')}: ${i.message}`)
        .join('; ');
    }
  }
  return { ok: true, file: parsed.data, approval, approvalError };
}
