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

/**
 * Callable handlers for the bridge review queue — the server half of the
 * approval flow (plan §3.2c). The Settings "Bridge review" card that renders
 * this queue is modelled on `CategorizationReviewCard.tsx` and calls these,
 * exactly as that card calls the categorization command handlers.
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

async function resolveActor(
  request: { auth?: { uid: string } },
  roles: Array<'owner' | 'editor' | 'viewer'>
) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in');
  const actorId = request.auth.uid;
  const ownerId = await resolveDataOwner(actorId);
  await requireRole(actorId, ownerId, roles);
  return { ownerId, actorId };
}

export const listBridgeReviewQueue = onCall(
  { region: 'europe-west1', cors: true },
  async (request) => {
    const { ownerId } = await resolveActor(request, ['owner', 'editor', 'viewer']);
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
    const { ownerId, actorId } = await resolveActor(request, ['owner', 'editor']);
    const parsed = correctionId.safeParse(request.data);
    if (!parsed.success) throw new HttpsError('invalid-argument', parsed.error.message);
    try {
      return await approveItem(getFirestore(), ownerId, parsed.data.correctionId, actorId);
    } catch (err) {
      invalid(err);
    }
  }
);

export const rejectBridgeCorrection = onCall(
  { region: 'europe-west1', cors: true },
  async (request) => {
    const { ownerId, actorId } = await resolveActor(request, ['owner', 'editor']);
    const parsed = correctionId.safeParse(request.data);
    if (!parsed.success) throw new HttpsError('invalid-argument', parsed.error.message);
    try {
      return await rejectItem(getFirestore(), ownerId, parsed.data.correctionId, actorId);
    } catch (err) {
      invalid(err);
    }
  }
);

export const undoBridgeCorrection = onCall(
  { region: 'europe-west1', cors: true },
  async (request) => {
    const { ownerId, actorId } = await resolveActor(request, ['owner', 'editor']);
    const parsed = correctionId.safeParse(request.data);
    if (!parsed.success) throw new HttpsError('invalid-argument', parsed.error.message);
    try {
      return await undoItem(getFirestore(), ownerId, parsed.data.correctionId, actorId);
    } catch (err) {
      invalid(err);
    }
  }
);
