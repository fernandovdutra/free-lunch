import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore } from 'firebase-admin/firestore';
import { z } from 'zod';
import { resolveDataOwner, requireRole } from '../shared/dataOwner.js';
import {
  listBridgeReviewQueue as listQueue,
  approveBridgeCorrection as approveItem,
  rejectBridgeCorrection as rejectItem,
  undoBridgeCorrection as undoItem,
} from '../bridge/service.js';
import { createGoogleDrive } from '../bridge/drive.js';
import { runExportBridgeSnapshot } from './exportBridgeSnapshot.js';

/**
 * Callable handlers for the bridge review queue — the server half of the
 * approval flow (plan §3.2c). The Settings "Bridge review" card that renders
 * this queue is modelled on `CategorizationReviewCard.tsx` and calls these,
 * exactly as that card calls the categorization command handlers. Also home
 * to `runBridgeSnapshotNow`, the on-demand snapshot trigger for a future
 * in-app button.
 */

const correctionId = z.object({
  correctionId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[\w-]+$/),
});

function invalid(err: unknown): never {
  throw new HttpsError('failed-precondition', err instanceof Error ? err.message : 'Bridge failed');
}

async function owner(request: { auth?: { uid: string } }, roles: Array<'owner' | 'editor' | 'viewer'>) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in');
  const ownerId = await resolveDataOwner(request.auth.uid);
  await requireRole(request.auth.uid, ownerId, roles);
  return ownerId;
}

export const listBridgeReviewQueue = onCall(
  { region: 'europe-west1', cors: true },
  async (request) => {
    const ownerId = await owner(request, ['owner', 'editor', 'viewer']);
    const parsed = z
      .object({
        status: z.enum(['pending', 'applied', 'rejected', 'stale', 'failed', 'undone']).optional(),
        limit: z.number().int().positive().optional(),
      })
      .safeParse(request.data ?? {});
    if (!parsed.success) throw new HttpsError('invalid-argument', parsed.error.message);
    try {
      const items = await listQueue(
        getFirestore(),
        ownerId,
        parsed.data.status ?? 'pending',
        parsed.data.limit ?? 100
      );
      return { items };
    } catch (err) {
      invalid(err);
    }
  }
);

export const approveBridgeCorrection = onCall(
  { region: 'europe-west1', cors: true },
  async (request) => {
    const ownerId = await owner(request, ['owner', 'editor']);
    const parsed = correctionId.safeParse(request.data);
    if (!parsed.success) throw new HttpsError('invalid-argument', parsed.error.message);
    try {
      return await approveItem(getFirestore(), ownerId, parsed.data.correctionId);
    } catch (err) {
      invalid(err);
    }
  }
);

export const rejectBridgeCorrection = onCall(
  { region: 'europe-west1', cors: true },
  async (request) => {
    const ownerId = await owner(request, ['owner', 'editor']);
    const parsed = correctionId.safeParse(request.data);
    if (!parsed.success) throw new HttpsError('invalid-argument', parsed.error.message);
    try {
      return await rejectItem(getFirestore(), ownerId, parsed.data.correctionId);
    } catch (err) {
      invalid(err);
    }
  }
);

/**
 * On-demand snapshot — the server half of a future in-app "Snapshot now"
 * button (and the immediate alternative to the Drive `request-snapshot.json`
 * trigger). Runs the exact export the daily schedule runs, for the caller's
 * data owner, and returns a small summary for the UI to confirm with.
 */
export const runBridgeSnapshotNow = onCall(
  { region: 'europe-west1', cors: true, timeoutSeconds: 300, memory: '512MiB' },
  async (request) => {
    const ownerId = await owner(request, ['owner', 'editor']);
    try {
      const summary = await runExportBridgeSnapshot(createGoogleDrive(), new Date(), ownerId);
      if (!summary) {
        throw new HttpsError('failed-precondition', 'Bridge snapshot is not configured');
      }
      return {
        fileName: summary.fileName,
        date: summary.date,
        transactionCount: summary.transactionCount,
      };
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      invalid(err);
    }
  }
);

export const undoBridgeCorrection = onCall(
  { region: 'europe-west1', cors: true },
  async (request) => {
    const ownerId = await owner(request, ['owner', 'editor']);
    const parsed = correctionId.safeParse(request.data);
    if (!parsed.success) throw new HttpsError('invalid-argument', parsed.error.message);
    try {
      return await undoItem(getFirestore(), ownerId, parsed.data.correctionId);
    } catch (err) {
      invalid(err);
    }
  }
);
