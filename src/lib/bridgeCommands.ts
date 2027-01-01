import { httpsCallable } from 'firebase/functions';
import { functions } from './firebase';

/**
 * Client wrappers for the AI bridge review queue callables
 * (functions/src/handlers/bridgeCommands.ts). The queue holds corrections
 * an external AI proposed through the Drive bridge; nothing is applied
 * until the owner approves an item here.
 */

export interface BridgeReimbursementProposal {
  type: 'work' | 'personal';
  status: 'pending' | 'cleared';
  amount?: number;
  linkedTransactionId: string | null;
  note: string | null;
}

export interface BridgeProposedChange {
  setCategoryId?: string | null;
  setSplits?: Array<{ amount: number; categoryId: string; note: string | null }>;
  addTags?: string[];
  removeTags?: string[];
  setNote?: string | null;
  setReimbursement?: BridgeReimbursementProposal;
  clearReimbursement?: boolean;
}

/** Transaction snapshot captured when the correction was imported. */
export interface BridgeReviewTransaction {
  date: string | null;
  amount: number | null;
  counterparty: string | null;
  description: string | null;
  categoryId: string | null;
}

export interface BridgeReviewItem {
  id: string;
  correctionId: string;
  transactionId: string;
  status: 'pending' | 'applied' | 'rejected' | 'stale' | 'failed' | 'undone';
  statusReason: string | null;
  reason: string;
  confidence: number;
  createdBy: string | null;
  forSnapshot: string | null;
  proposed: BridgeProposedChange;
  transaction: BridgeReviewTransaction | null;
}

export const listBridgeReviewQueue = httpsCallable<
  { status?: BridgeReviewItem['status']; limit?: number },
  { items: BridgeReviewItem[] }
>(functions, 'listBridgeReviewQueue');

export const approveBridgeCorrection = httpsCallable<
  { correctionId: string },
  { correctionId: string; status: string }
>(functions, 'approveBridgeCorrection');

export const rejectBridgeCorrection = httpsCallable<
  { correctionId: string },
  { correctionId: string; status: string }
>(functions, 'rejectBridgeCorrection');

export const undoBridgeCorrection = httpsCallable<
  { correctionId: string },
  { correctionId: string; status: string; conflict?: boolean }
>(functions, 'undoBridgeCorrection');
