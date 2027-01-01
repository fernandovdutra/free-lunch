import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  db: {} as unknown,
  resolveDataOwner: vi.fn(),
  requireRole: vi.fn(),
  approveBridgeCorrection: vi.fn(),
  rejectBridgeCorrection: vi.fn(),
  undoBridgeCorrection: vi.fn(),
  listBridgeReviewQueue: vi.fn(),
}));

vi.mock('firebase-functions/v2/https', () => ({
  onCall: (_opts: unknown, handler: (req: unknown) => Promise<unknown>) => handler,
  HttpsError: class HttpsError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  },
}));

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => mocks.db,
}));

vi.mock('../../shared/dataOwner.js', () => ({
  resolveDataOwner: (...args: unknown[]) => mocks.resolveDataOwner(...args),
  requireRole: (...args: unknown[]) => mocks.requireRole(...args),
}));

vi.mock('../../bridge/service.js', () => ({
  listBridgeReviewQueue: (...args: unknown[]) => mocks.listBridgeReviewQueue(...args),
  approveBridgeCorrection: (...args: unknown[]) => mocks.approveBridgeCorrection(...args),
  rejectBridgeCorrection: (...args: unknown[]) => mocks.rejectBridgeCorrection(...args),
  undoBridgeCorrection: (...args: unknown[]) => mocks.undoBridgeCorrection(...args),
}));

import {
  approveBridgeCorrection,
  rejectBridgeCorrection,
  undoBridgeCorrection,
} from '../bridgeCommands.js';

describe('bridgeCommands actorId attribution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveDataOwner.mockResolvedValue('owner-1');
    mocks.requireRole.mockResolvedValue(undefined);
    mocks.approveBridgeCorrection.mockResolvedValue({ correctionId: 'c-1', status: 'applied' });
    mocks.rejectBridgeCorrection.mockResolvedValue({ correctionId: 'c-1', status: 'rejected' });
    mocks.undoBridgeCorrection.mockResolvedValue({
      correctionId: 'c-1',
      status: 'undone',
      conflict: false,
    });
  });

  it('passes request.auth.uid as actorId distinct from ownerId for approve, reject, and undo', async () => {
    const req = { auth: { uid: 'editor-99' }, data: { correctionId: 'c-1' } };

    await (approveBridgeCorrection as unknown as (r: unknown) => Promise<unknown>)(req);
    expect(mocks.approveBridgeCorrection).toHaveBeenCalledWith(
      mocks.db,
      'owner-1',
      'c-1',
      'editor-99'
    );

    await (rejectBridgeCorrection as unknown as (r: unknown) => Promise<unknown>)(req);
    expect(mocks.rejectBridgeCorrection).toHaveBeenCalledWith(
      mocks.db,
      'owner-1',
      'c-1',
      'editor-99'
    );

    await (undoBridgeCorrection as unknown as (r: unknown) => Promise<unknown>)(req);
    expect(mocks.undoBridgeCorrection).toHaveBeenCalledWith(
      mocks.db,
      'owner-1',
      'c-1',
      'editor-99'
    );
  });
});
