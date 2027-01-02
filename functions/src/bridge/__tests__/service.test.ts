import { describe, it, expect, vi } from 'vitest';
import type { Firestore } from 'firebase-admin/firestore';

vi.mock('firebase-admin/firestore', () => ({
  FieldValue: {
    serverTimestamp: vi.fn(() => '__TS__'),
    delete: vi.fn(() => '__DELETE__'),
    increment: vi.fn((n: number) => `__INC_${n}__`),
  },
  Timestamp: {
    fromDate: vi.fn((d: Date) => ({ toDate: () => d, toMillis: () => d.getTime() })),
    fromMillis: vi.fn((ms: number) => ({ toDate: () => new Date(ms), toMillis: () => ms })),
    now: vi.fn(() => ({ toDate: () => new Date(), toMillis: () => Date.now() })),
  },
}));

const commandServiceSpy = vi.hoisted(() => ({
  actors: [] as string[],
  failPreviewOnce: false,
  staleApplyOnce: false,
  onBeforePreview: null as null | (() => void | Promise<void>),
}));

// Stand-in for the categorization command service, forwarding the real
// `validCurrent` export and overriding only previewCorrection/applyCorrection.
vi.mock('../../categorization/commandService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../categorization/commandService.js')>();
  return {
    ...actual,
    previewCorrection: async (
      db: Firestore,
      userId: string,
      actor: string,
      input: {
        transactionId: string;
        categoryId: string | null;
        expectedUpdateMillis?: number;
      }
    ) => {
      commandServiceSpy.actors.push(`preview:${actor}`);
      if (commandServiceSpy.onBeforePreview) {
        const hook = commandServiceSpy.onBeforePreview;
        commandServiceSpy.onBeforePreview = null;
        await hook();
      }
      if (commandServiceSpy.failPreviewOnce) {
        commandServiceSpy.failPreviewOnce = false;
        throw new Error('Injected preview failure');
      }
      const snap = await db
        .collection('users')
        .doc(userId)
        .collection('transactions')
        .doc(input.transactionId)
        .get();
      if (!snap.exists || !actual.validCurrent(snap.data()!)) {
        throw new Error('Transaction missing or split/structural');
      }
      if (
        input.expectedUpdateMillis !== undefined &&
        snap.updateTime!.toMillis() !== input.expectedUpdateMillis
      ) {
        throw new Error('Preview is stale; review the changed transaction or rule');
      }
      return {
        proposalId: `prop:${input.transactionId}:${input.categoryId ?? 'null'}:${
          input.expectedUpdateMillis ?? snap.updateTime!.toMillis()
        }`,
      };
    },
    applyCorrection: async (
      db: Firestore,
      userId: string,
      actor: string,
      proposalId: string,
      operationId: string
    ) => {
      commandServiceSpy.actors.push(`apply:${actor}`);
      if (commandServiceSpy.staleApplyOnce) {
        commandServiceSpy.staleApplyOnce = false;
        throw new Error('Preview is stale; review the changed transaction or rule');
      }
      const [, transactionId, rawCategory, expectedStr] = proposalId.split(':');
      const expectedMillis = Number(expectedStr);
      const ref = db
        .collection('users')
        .doc(userId)
        .collection('transactions')
        .doc(transactionId);
      const current = await ref.get();
      if (!current.exists || current.updateTime!.toMillis() !== expectedMillis) {
        throw new Error('Preview is stale; review the changed transaction or rule');
      }
      const categoryId = rawCategory === 'null' ? null : rawCategory;
      await ref.update({
        categoryId,
        categorySource: 'manual',
        categoryConfidence: categoryId ? 1 : 0,
        categorization: { schemaVersion: 2, operationId, origin: 'user_override' },
      });
      return { status: 'complete' };
    },
  };
});

import {
  importCorrectionsContent,
  listBridgeReviewQueue,
  approveBridgeCorrection,
  rejectBridgeCorrection,
  undoBridgeCorrection,
  isBridgeFileProcessed,
  recordBridgeFileProcessed,
} from '../service.js';
import { applyTransactionChanges } from '../transactionWrites.js';

// ---------------------------------------------------------------------------
// Fake Firestore with Firestore-like updateTime semantics: every write bumps
// the doc's updateMillis, so optimistic-lock behaviour is exercised for real.
// ---------------------------------------------------------------------------

const BASE_MILLIS = 1_735_000_000_000;

function createFakeDb(seed: Record<string, Record<string, unknown>> = {}) {
  const store = new Map<string, Record<string, unknown>>();
  const updateMillis = new Map<string, number>();
  let clock = BASE_MILLIS;
  let idCounter = 0;

  const nextMillis = () => (clock += 1000);
  for (const [path, data] of Object.entries(seed)) {
    store.set(path, data);
    updateMillis.set(path, nextMillis());
  }

  type FakeDoc = ReturnType<typeof makeDoc>;

  function snapshot(path: string) {
    const data = store.get(path);
    const millis = updateMillis.get(path) ?? BASE_MILLIS;
    return {
      exists: data !== undefined,
      id: path.split('/').pop()!,
      ref: makeDoc(path),
      updateTime: {
        toMillis: () => millis,
        toISOString: () => new Date(millis).toISOString(),
      },
      data: () => data,
    };
  }

  function applyWrite(path: string, data: Record<string, unknown>, merge: boolean) {
    if (data === undefined) store.delete(path);
    else if (merge) store.set(path, { ...(store.get(path) ?? {}), ...data });
    else store.set(path, data);
    updateMillis.set(path, nextMillis());
  }

  function makeDoc(path: string): Record<string, unknown> {
    return {
      id: path.split('/').pop()!,
      path,
      collection: (name: string) => makeCollection(`${path}/${name}`),
      get: async () => snapshot(path),
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) =>
        applyWrite(path, data, opts?.merge === true),
      update: async (data: Record<string, unknown>) => applyWrite(path, data, true),
      delete: async () => {
        store.delete(path);
        updateMillis.set(path, nextMillis());
      },
    };
  }

  interface QueryState {
    filters: Array<[string, unknown]>;
    orderField: string | null;
    max: number;
  }

  function makeQuery(path: string, state: QueryState): Record<string, unknown> {
    return {
      where: (field: string, _op: string, value: unknown) =>
        makeQuery(path, { ...state, filters: [...state.filters, [field, value]] }),
      orderBy: (field: string) => makeQuery(path, { ...state, orderField: field }),
      limit: (n: number) => makeQuery(path, { ...state, max: n }),
      get: async () => {
        let entries = [...store.entries()].filter(
          ([key]) => key.startsWith(`${path}/`) && !key.slice(path.length + 1).includes('/')
        );
        for (const [field, value] of state.filters) {
          entries = entries.filter(([, data]) => data[field] === value);
        }
        if (state.orderField) {
          const field = state.orderField;
          entries.sort((a, b) => String(a[1][field] ?? '') < String(b[1][field] ?? '') ? -1 : 1);
        }
        entries = entries.slice(0, state.max);
        return {
          docs: entries.map(([key, data]) => ({
            ...snapshot(key),
            data: () => data,
            ref: makeDoc(key),
          })),
          size: entries.length,
        };
      },
    };
  }

  function makeCollection(path: string): Record<string, unknown> {
    const query = makeQuery(path, { filters: [], orderField: null, max: Number.POSITIVE_INFINITY });
    return {
      ...query,
      doc: (id?: string) => makeDoc(`${path}/${id ?? `auto-${++idCounter}`}`),
      get: () => (query.get as () => Promise<unknown>)(),
    };
  }

  function makeBatch() {
    const ops: Array<() => Promise<void>> = [];
    return {
      set: (ref: FakeDoc, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        ops.push(() => (ref.set as (d: unknown, o?: unknown) => Promise<void>)(data, opts));
      },
      update: (ref: FakeDoc, data: Record<string, unknown>) => {
        ops.push(() => (ref.update as (d: unknown) => Promise<void>)(data));
      },
      commit: async () => {
        for (const op of ops) await op();
      },
    };
  }

  let retryNextTransactionOnce = false;
  // Serialize transactions to match Firestore's serializable isolation so
  // concurrent callers cannot both read pre-write state simultaneously.
  let txQueue: Promise<unknown> = Promise.resolve();

  const db = {
    collection: (name: string) => makeCollection(name),
    batch: () => makeBatch(),
    runTransaction: <T>(
      callback: (tx: {
        get: (ref: FakeDoc) => Promise<unknown>;
        update: (ref: FakeDoc, data: Record<string, unknown>) => void;
        set: (ref: FakeDoc, data: Record<string, unknown>) => void;
        delete: (ref: FakeDoc) => void;
      }) => Promise<T>
    ): Promise<T> => {
      const exec = async (): Promise<T> => {
        const runOnce = async () => {
          const writes: Array<() => Promise<void>> = [];
          const result = await callback({
            get: (ref) => (ref.get as () => Promise<unknown>)(),
            update: (ref, data) => {
              writes.push(() => (ref.update as (d: unknown) => Promise<void>)(data));
            },
            set: (ref, data) => {
              writes.push(() => (ref.set as (d: unknown) => Promise<void>)(data));
            },
            delete: (ref) => {
              writes.push(() => (ref.delete as () => Promise<void>)());
            },
          });
          return { result, writes };
        };
        if (retryNextTransactionOnce) {
          retryNextTransactionOnce = false;
          await runOnce(); // discard first attempt's writes, simulating Firestore retry
        }
        const { result, writes } = await runOnce();
        for (const write of writes) await write();
        return result;
      };
      const next = txQueue.then(exec, exec);
      txQueue = next.catch(() => {});
      return next;
    },
  };

  return {
    db: db as unknown as Firestore,
    store,
    isoOf: (path: string) => new Date(updateMillis.get(path) ?? BASE_MILLIS).toISOString(),
    millisOf: (path: string) => updateMillis.get(path) ?? BASE_MILLIS,
    bump: (path: string) => updateMillis.set(path, nextMillis()),
    retryNextTransaction: () => {
      retryNextTransactionOnce = true;
    },
  };
}

const UID = 'u1';
const TXN = `users/${UID}/transactions/t1`;
const CAT_GROCERIES = `users/${UID}/categories/groceries`;
const CAT_HOUSEHOLD = `users/${UID}/categories/household`;

function seed() {
  return createFakeDb({
    [TXN]: {
      description: 'Albert Heijn',
      counterparty: 'Albert Heijn',
      amount: -55.5,
      currency: 'EUR',
      categoryId: null,
      categorySource: 'auto',
      categoryConfidence: 0.4,
      isSplit: false,
      splits: null,
      tags: ['weekly'],
      note: null,
      date: { toDate: () => new Date('2026-12-30T10:00:00.000Z') },
    },
    [CAT_GROCERIES]: { name: 'Groceries', parentId: null },
    [CAT_HOUSEHOLD]: { name: 'Household', parentId: null },
  });
}

function correctionsFile(fake: ReturnType<typeof seed>, corrections: unknown[]) {
  return {
    schemaVersion: 1,
    kind: 'free-lunch-corrections',
    forSnapshot: '2026-12-31',
    createdBy: 'external-ai-review',
    corrections: corrections.map((c) => ({
      expectedUpdatedAt: fake.isoOf(TXN),
      reason: 'looks right',
      confidence: 0.9,
      ...(c as Record<string, unknown>),
    })),
  };
}

const source = { fileId: 'drive-file-1', fileName: 'corrections-2026-12-31.json' };

describe('importCorrectionsContent', () => {
  it('queues a valid correction as pending with a before snapshot', async () => {
    const fake = seed();
    const summary = await importCorrectionsContent(fake.db, UID, source, correctionsFile(fake, [
      { correctionId: 'c-1', transactionId: 't1', setCategoryId: 'groceries' },
    ]));
    expect(summary).toMatchObject({ fileError: null, created: 1, pending: 1 });
    const item = fake.store.get(`users/${UID}/bridgeCorrections/c-1`);
    expect(item).toMatchObject({ status: 'pending', transactionId: 't1' });
    expect(item?.before).toMatchObject({ categoryId: null, tags: ['weekly'] });
    expect(item?.transaction).toMatchObject({ counterparty: 'Albert Heijn', amount: -55.5 });
  });

  it('rejects unknown transactions and categories with machine-readable reasons', async () => {
    const fake = seed();
    const summary = await importCorrectionsContent(fake.db, UID, source, correctionsFile(fake, [
      { correctionId: 'c-1', transactionId: 'nope', setCategoryId: 'groceries' },
      { correctionId: 'c-2', transactionId: 't1', setCategoryId: 'nope' },
    ]));
    expect(summary).toMatchObject({ created: 2, rejected: 2, pending: 0 });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/c-1`)).toMatchObject({
      status: 'rejected', statusReason: 'unknown_transaction',
    });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/c-2`)).toMatchObject({
      status: 'rejected', statusReason: 'unknown_category',
    });
  });

  it('parks stale corrections instead of queueing them', async () => {
    const fake = seed();
    const summary = await importCorrectionsContent(fake.db, UID, source, {
      schemaVersion: 1,
      kind: 'free-lunch-corrections',
      corrections: [{
        correctionId: 'c-1', transactionId: 't1',
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
        setCategoryId: 'groceries', reason: 'old snapshot', confidence: 0.5,
      }],
    });
    expect(summary).toMatchObject({ created: 1, stale: 1 });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/c-1`)).toMatchObject({
      status: 'stale', statusReason: 'stale_updated_at',
    });
  });

  it('validates split sums against abs(amount) and conflicting fields', async () => {
    const fake = seed();
    const summary = await importCorrectionsContent(fake.db, UID, source, correctionsFile(fake, [
      {
        correctionId: 'c-1', transactionId: 't1',
        setSplits: [
          { amount: 30, categoryId: 'groceries' },
          { amount: 25.5, categoryId: 'household' },
        ],
      },
      {
        correctionId: 'c-2', transactionId: 't1',
        setSplits: [
          { amount: 30, categoryId: 'groceries' },
          { amount: 20, categoryId: 'household' },
        ],
      },
      { correctionId: 'c-3', transactionId: 't1', setCategoryId: 'groceries',
        setSplits: [
          { amount: 30, categoryId: 'groceries' },
          { amount: 25.5, categoryId: 'household' },
        ] },
    ]));
    expect(summary).toMatchObject({ created: 3, pending: 1, rejected: 2 });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/c-1`)).toMatchObject({ status: 'pending' });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/c-2`)).toMatchObject({
      status: 'rejected', statusReason: 'split_sum_mismatch',
    });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/c-3`)).toMatchObject({
      status: 'rejected', statusReason: 'conflicting_fields',
    });
  });

  it('queues only the first of two valid corrections for one transaction', async () => {
    const fake = seed();
    const summary = await importCorrectionsContent(fake.db, UID, source, correctionsFile(fake, [
      { correctionId: 'c-1', transactionId: 't1', setNote: 'first' },
      { correctionId: 'c-2', transactionId: 't1', setNote: 'second' },
    ]));
    expect(summary).toMatchObject({ created: 2, pending: 1, rejected: 1 });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/c-2`)).toMatchObject({
      status: 'rejected', statusReason: 'duplicate_transaction_in_file',
    });
  });

  it('flags setCategoryId + setSplits on one item as conflicting', async () => {
    const fake = seed();
    await importCorrectionsContent(fake.db, UID, source, correctionsFile(fake, [
      { correctionId: 'c-1', transactionId: 't1', setCategoryId: 'groceries',
        setSplits: [
          { amount: 30, categoryId: 'groceries' },
          { amount: 25.5, categoryId: 'household' },
        ] },
    ]));
    expect(fake.store.get(`users/${UID}/bridgeCorrections/c-1`)).toMatchObject({
      status: 'rejected', statusReason: 'conflicting_fields',
    });
  });

  it('reports a whole-file schema error and creates nothing', async () => {
    const fake = seed();
    const summary = await importCorrectionsContent(fake.db, UID, source, { nope: true });
    expect(summary.fileError).toBeTruthy();
    expect(summary.created).toBe(0);
    expect(fake.store.has(`users/${UID}/bridgeCorrections/c-1`)).toBe(false);
  });

  it('is idempotent: re-importing the same correctionId skips it', async () => {
    const fake = seed();
    const file = correctionsFile(fake, [
      { correctionId: 'c-1', transactionId: 't1', setCategoryId: 'groceries' },
    ]);
    await importCorrectionsContent(fake.db, UID, source, file);
    const again = await importCorrectionsContent(fake.db, UID, source, file);
    expect(again).toMatchObject({ created: 0, skippedExisting: 1 });
  });
});

const APPROVAL = {
  approvedBy: 'Fernando',
  approvedVia: 'chat',
  approvedAt: '2027-01-01T12:00:00.000Z',
};

function approvedFile(fake: ReturnType<typeof seed>, corrections: unknown[]) {
  return { ...correctionsFile(fake, corrections), approval: { ...APPROVAL } };
}

describe('auto-apply on import (chat-approved files)', () => {
  it('applies a valid correction on import and writes the audit record', async () => {
    const fake = seed();
    const summary = await importCorrectionsContent(fake.db, UID, source, approvedFile(fake, [
      { correctionId: 'c-1', transactionId: 't1', setCategoryId: 'groceries' },
    ]));
    expect(summary).toMatchObject({
      fileError: null, approvalError: null, created: 1, pending: 0, autoApplied: 1,
    });
    // Same end state as an in-app approval: transaction written, queue item
    // applied with the approval provenance, audit record present.
    expect(fake.store.get(TXN)).toMatchObject({
      categoryId: 'groceries', categorySource: 'manual', categoryConfidence: 1,
    });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/c-1`)).toMatchObject({
      status: 'applied',
      approval: APPROVAL,
    });
    const op = fake.store.get(`users/${UID}/bridgeOperations/c-1`);
    expect(op).toMatchObject({ status: 'applied', transactionId: 't1', appliedFields: ['category'] });
  });

  it('auto-applies a reimbursement correction on import', async () => {
    const fake = seedWithReimbursements();
    const summary = await importCorrectionsContent(fake.db, UID, source, {
      ...correctionsFile(fake, [
        {
          correctionId: 'r-1', transactionId: 't1',
          setReimbursement: { type: 'work', status: 'pending', note: 'via chat' },
        },
      ]),
      approval: { ...APPROVAL },
    });
    expect(summary).toMatchObject({ created: 1, pending: 0, autoApplied: 1 });
    expect(fake.store.get(TXN)?.reimbursement).toMatchObject({
      type: 'work', status: 'pending', note: 'via chat',
    });
    expect(fake.store.get(`users/${UID}/bridgeOperations/r-1`)).toMatchObject({
      status: 'applied', appliedFields: ['reimbursement'],
    });
  });

  it('parks an approved item as stale when the transaction changed since the snapshot', async () => {
    const fake = seed();
    const summary = await importCorrectionsContent(fake.db, UID, source, {
      schemaVersion: 1,
      kind: 'free-lunch-corrections',
      approval: { ...APPROVAL },
      corrections: [{
        correctionId: 'c-1', transactionId: 't1',
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
        setCategoryId: 'groceries', reason: 'old snapshot', confidence: 0.5,
      }],
    });
    expect(summary).toMatchObject({ created: 1, stale: 1, autoApplied: 0, pending: 0 });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/c-1`)).toMatchObject({
      status: 'stale', statusReason: 'stale_updated_at', approval: APPROVAL,
    });
    expect(fake.store.get(TXN)?.categoryId).toBeNull();
    expect(fake.store.has(`users/${UID}/bridgeOperations/c-1`)).toBe(false);
  });

  it('still rejects invalid items in an approved file instead of applying them', async () => {
    const fake = seed();
    const summary = await importCorrectionsContent(fake.db, UID, source, approvedFile(fake, [
      { correctionId: 'c-1', transactionId: 't1', setCategoryId: 'nope' },
    ]));
    expect(summary).toMatchObject({ created: 1, rejected: 1, autoApplied: 0, pending: 0 });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/c-1`)).toMatchObject({
      status: 'rejected', statusReason: 'unknown_category',
    });
    expect(fake.store.get(TXN)?.categoryId).toBeNull();
  });

  it('queues as pending and reports the error when the approval block is malformed', async () => {
    const fake = seed();
    const summary = await importCorrectionsContent(fake.db, UID, source, {
      ...correctionsFile(fake, [
        { correctionId: 'c-1', transactionId: 't1', setCategoryId: 'groceries' },
      ]),
      approval: { approvedBy: 'Fernando', approvedVia: 'chat', approvedAt: 'not-a-date' },
    });
    expect(summary.fileError).toBeNull();
    expect(summary.approvalError).toBeTruthy();
    expect(summary).toMatchObject({ created: 1, pending: 1, autoApplied: 0 });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/c-1`)).toMatchObject({
      status: 'pending', approval: null,
    });
    expect(fake.store.get(TXN)?.categoryId).toBeNull();
  });

  it('leaves unapproved files queued as pending, untouched', async () => {
    const fake = seed();
    const summary = await importCorrectionsContent(fake.db, UID, source, correctionsFile(fake, [
      { correctionId: 'c-1', transactionId: 't1', setCategoryId: 'groceries' },
    ]));
    expect(summary).toMatchObject({ created: 1, pending: 1, autoApplied: 0, approvalError: null });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/c-1`)).toMatchObject({
      status: 'pending', approval: null,
    });
    expect(fake.store.get(TXN)?.categoryId).toBeNull();
  });
});

describe('approve / reject / undo', () => {
  async function queued(fake: ReturnType<typeof seed>, correction: Record<string, unknown>) {
    await importCorrectionsContent(fake.db, UID, source, correctionsFile(fake, [correction]));
  }

  it('applies tags and note on approval and writes an audit record', async () => {
    const fake = seed();
    await queued(fake, {
      correctionId: 'c-1', transactionId: 't1',
      addTags: ['work-lunch'], removeTags: ['weekly'], setNote: 'team lunch',
    });
    const result = await approveBridgeCorrection(fake.db, UID, 'c-1');
    expect(result).toEqual({ correctionId: 'c-1', status: 'applied' });
    expect(fake.store.get(TXN)).toMatchObject({ tags: ['work-lunch'], note: 'team lunch' });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/c-1`)).toMatchObject({ status: 'applied' });
    const op = fake.store.get(`users/${UID}/bridgeOperations/c-1`);
    expect(op).toMatchObject({ status: 'applied', transactionId: 't1' });
    expect(op?.before).toMatchObject({ tags: ['weekly'], note: null });
    expect(op?.after).toMatchObject({ tags: ['work-lunch'], note: 'team lunch' });
  });

  it('applies splits on approval', async () => {
    const fake = seed();
    await queued(fake, {
      correctionId: 'c-1', transactionId: 't1',
      setSplits: [
        { amount: 30, categoryId: 'groceries' },
        { amount: 25.5, categoryId: 'household', note: 'cleaning' },
      ],
    });
    await approveBridgeCorrection(fake.db, UID, 'c-1');
    expect(fake.store.get(TXN)).toMatchObject({
      isSplit: true,
      splits: [
        { amount: 30, categoryId: 'groceries', note: null },
        { amount: 25.5, categoryId: 'household', note: 'cleaning' },
      ],
    });
  });

  it('applies a category change through the command-service path', async () => {
    const fake = seed();
    await queued(fake, { correctionId: 'c-1', transactionId: 't1', setCategoryId: 'groceries' });
    await approveBridgeCorrection(fake.db, UID, 'c-1');
    expect(fake.store.get(TXN)).toMatchObject({
      categoryId: 'groceries', categorySource: 'manual', categoryConfidence: 1,
    });
    expect(fake.store.get(`users/${UID}/bridgeOperations/c-1`)).toMatchObject({
      status: 'applied', appliedFields: ['category'],
    });
  });

  it('parks the item as stale when the transaction changed after import', async () => {
    const fake = seed();
    await queued(fake, { correctionId: 'c-1', transactionId: 't1', setNote: 'hello' });
    fake.bump(TXN); // simulate an unrelated edit between import and approval
    const result = await approveBridgeCorrection(fake.db, UID, 'c-1');
    expect(result).toEqual({ correctionId: 'c-1', status: 'stale' });
    expect(fake.store.get(TXN)?.note).toBeNull();
    expect(fake.store.get(`users/${UID}/bridgeCorrections/c-1`)).toMatchObject({ status: 'stale' });
  });

  it('rejects a pending item and refuses to reject it twice', async () => {
    const fake = seed();
    await queued(fake, { correctionId: 'c-1', transactionId: 't1', setNote: 'hello' });
    await expect(rejectBridgeCorrection(fake.db, UID, 'c-1')).resolves.toEqual({
      correctionId: 'c-1', status: 'rejected',
    });
    expect(fake.store.get(TXN)?.note).toBeNull();
    await expect(rejectBridgeCorrection(fake.db, UID, 'c-1')).rejects.toThrow('not pending');
  });

  it('dismisses a stale item without touching the transaction', async () => {
    const fake = seed();
    await queued(fake, { correctionId: 'c-stale', transactionId: 't1', setNote: 'hello' });
    fake.bump(TXN);
    await approveBridgeCorrection(fake.db, UID, 'c-stale');
    expect(fake.store.get(`users/${UID}/bridgeCorrections/c-stale`)).toMatchObject({
      status: 'stale',
    });

    await expect(rejectBridgeCorrection(fake.db, UID, 'c-stale', 'editor-7')).resolves.toEqual({
      correctionId: 'c-stale',
      status: 'rejected',
    });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/c-stale`)).toMatchObject({
      status: 'rejected',
      statusReason: 'dismissed_by_editor',
      decidedBy: 'editor-7',
    });
    expect(fake.store.get(TXN)?.note).toBeNull();
    await expect(rejectBridgeCorrection(fake.db, UID, 'c-stale')).rejects.toThrow('not pending');
  });

  it('undoes an applied correction and reports conflicts after later edits', async () => {
    const fake = seed();
    await queued(fake, { correctionId: 'c-1', transactionId: 't1', setNote: 'from AI' });
    await approveBridgeCorrection(fake.db, UID, 'c-1');
    const undone = await undoBridgeCorrection(fake.db, UID, 'c-1');
    expect(undone).toEqual({ correctionId: 'c-1', status: 'undone', conflict: false });
    expect(fake.store.get(TXN)?.note).toBeNull();

    // Second item: edit the note manually after applying -> undo must refuse.
    await queued(fake, { correctionId: 'c-2', transactionId: 't1', setNote: 'second' });
    await approveBridgeCorrection(fake.db, UID, 'c-2');
    fake.store.set(TXN, { ...fake.store.get(TXN)!, note: 'manual edit' });
    const conflict = await undoBridgeCorrection(fake.db, UID, 'c-2');
    expect(conflict).toMatchObject({ status: 'applied', conflict: true });
    expect(fake.store.get(TXN)?.note).toBe('manual edit');
  });

  it('lists only pending items by default', async () => {
    const fake = seed();
    await queued(fake, { correctionId: 'c-1', transactionId: 't1', setNote: 'a' });
    const queue = await listBridgeReviewQueue(fake.db, UID);
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ correctionId: 'c-1', status: 'pending' });
  });
});

const TXN_INCOME = `users/${UID}/transactions/t2`;
const TXN_MARKED = `users/${UID}/transactions/t3`;
const TXN_SPLIT = `users/${UID}/transactions/t4`;

function seedWithReimbursements() {
  return createFakeDb({
    [TXN]: {
      description: 'Albert Heijn',
      counterparty: 'Albert Heijn',
      amount: -55.5,
      currency: 'EUR',
      categoryId: null,
      categorySource: 'auto',
      categoryConfidence: 0.4,
      isSplit: false,
      splits: null,
      tags: [],
      note: null,
      reimbursement: null,
      date: { toDate: () => new Date('2026-12-30T10:00:00.000Z') },
    },
    [TXN_INCOME]: {
      description: 'Employer repayment',
      counterparty: 'ACME BV',
      amount: 55.5,
      currency: 'EUR',
      categoryId: null,
      categorySource: 'auto',
      categoryConfidence: 0,
      isSplit: false,
      splits: null,
      tags: [],
      note: null,
      reimbursement: null,
      date: { toDate: () => new Date('2026-12-31T10:00:00.000Z') },
    },
    [TXN_MARKED]: {
      description: 'Train ticket',
      counterparty: 'NS',
      amount: -20,
      currency: 'EUR',
      categoryId: null,
      categorySource: 'auto',
      categoryConfidence: 0.4,
      isSplit: false,
      splits: null,
      tags: [],
      note: null,
      reimbursement: {
        type: 'personal',
        note: null,
        status: 'pending',
        linkedTransactionId: null,
        clearedAt: null,
      },
      date: { toDate: () => new Date('2026-12-29T10:00:00.000Z') },
    },
    [TXN_SPLIT]: {
      description: 'Split bill',
      counterparty: 'Restaurant',
      amount: -55.5,
      currency: 'EUR',
      categoryId: null,
      categorySource: 'auto',
      categoryConfidence: 0.4,
      isSplit: true,
      splits: [
        { amount: 30, categoryId: 'groceries', note: null },
        { amount: 25.5, categoryId: 'household', note: null },
      ],
      tags: [],
      note: null,
      reimbursement: null,
      date: { toDate: () => new Date('2026-12-28T10:00:00.000Z') },
    },
    [CAT_GROCERIES]: { name: 'Groceries', parentId: null },
    [CAT_HOUSEHOLD]: { name: 'Household', parentId: null },
  });
}

describe('reimbursement corrections', () => {
  it('queues a setReimbursement correction with a normalised proposal', async () => {
    const fake = seedWithReimbursements();
    const summary = await importCorrectionsContent(fake.db, UID, source, correctionsFile(fake, [
      {
        correctionId: 'r-1', transactionId: 't1',
        setReimbursement: { type: 'work', status: 'pending' },
      },
    ]));
    expect(summary).toMatchObject({ fileError: null, created: 1, pending: 1 });
    const item = fake.store.get(`users/${UID}/bridgeCorrections/r-1`);
    expect(item).toMatchObject({
      status: 'pending',
      proposed: {
        setReimbursement: {
          type: 'work', status: 'pending', linkedTransactionId: null, note: null,
        },
      },
    });
    expect(item?.before).toMatchObject({ reimbursement: null });
  });

  it('rejects conflicting, oversized, fractional and mislinked reimbursement proposals', async () => {
    const fake = seedWithReimbursements();
    const summary = await importCorrectionsContent(fake.db, UID, source, {
      schemaVersion: 1,
      kind: 'free-lunch-corrections',
      corrections: [
        {
          correctionId: 'r-1', transactionId: 't1', expectedUpdatedAt: fake.isoOf(TXN),
          setReimbursement: { type: 'work', status: 'pending' }, clearReimbursement: true,
          reason: 'both', confidence: 0.5,
        },
        {
          correctionId: 'r-2', transactionId: 't1', expectedUpdatedAt: fake.isoOf(TXN),
          setReimbursement: { type: 'work', status: 'pending', amount: 60 },
          reason: 'too much', confidence: 0.5,
        },
        {
          correctionId: 'r-3', transactionId: 't1', expectedUpdatedAt: fake.isoOf(TXN),
          setReimbursement: { type: 'work', status: 'pending', amount: 10.005 },
          reason: 'fractional cents', confidence: 0.5,
        },
        {
          correctionId: 'r-4', transactionId: 't1', expectedUpdatedAt: fake.isoOf(TXN),
          setReimbursement: { type: 'work', status: 'cleared', linkedTransactionId: 'nope' },
          reason: 'ghost link', confidence: 0.5,
        },
        {
          correctionId: 'r-5', transactionId: 't4', expectedUpdatedAt: fake.isoOf(TXN_SPLIT),
          setReimbursement: { type: 'work', status: 'pending' },
          reason: 'split txn', confidence: 0.5,
        },
        {
          correctionId: 'r-6', transactionId: 't1', expectedUpdatedAt: fake.isoOf(TXN),
          setReimbursement: { type: 'work', status: 'pending' },
          setSplits: [
            { amount: 30, categoryId: 'groceries' },
            { amount: 25.5, categoryId: 'household' },
          ],
          reason: 'split + reimburse', confidence: 0.5,
        },
      ],
    });
    expect(summary).toMatchObject({ created: 6, pending: 0, rejected: 6 });
    const reason = (id: string) =>
      fake.store.get(`users/${UID}/bridgeCorrections/${id}`)?.statusReason;
    expect(reason('r-1')).toBe('conflicting_fields');
    expect(reason('r-2')).toBe('invalid_reimbursement_amount');
    expect(reason('r-3')).toBe('invalid_reimbursement_amount');
    expect(reason('r-4')).toBe('unknown_linked_transaction');
    expect(reason('r-5')).toBe('transaction_is_split');
    expect(reason('r-6')).toBe('conflicting_fields');
  });

  it('applies a pending marking on approval and audits it', async () => {
    const fake = seedWithReimbursements();
    await importCorrectionsContent(fake.db, UID, source, correctionsFile(fake, [
      {
        correctionId: 'r-1', transactionId: 't1',
        setReimbursement: { type: 'work', status: 'pending', note: 'via bridge' },
      },
    ]));
    const result = await approveBridgeCorrection(fake.db, UID, 'r-1');
    expect(result).toEqual({ correctionId: 'r-1', status: 'applied' });
    expect(fake.store.get(TXN)?.reimbursement).toEqual({
      type: 'work',
      note: 'via bridge',
      status: 'pending',
      linkedTransactionId: null,
      clearedAt: null,
    });
    const op = fake.store.get(`users/${UID}/bridgeOperations/r-1`);
    expect(op).toMatchObject({ status: 'applied', appliedFields: ['reimbursement'] });
    expect(op?.before).toMatchObject({ reimbursement: null });
    expect(op?.after).toMatchObject({
      reimbursement: { type: 'work', status: 'pending' },
    });
  });

  it('applies a cleared marking with amount and link, stamping clearedAt', async () => {
    const fake = seedWithReimbursements();
    await importCorrectionsContent(fake.db, UID, source, correctionsFile(fake, [
      {
        correctionId: 'r-1', transactionId: 't1',
        setReimbursement: {
          type: 'work', status: 'cleared', amount: 55.5, linkedTransactionId: 't2',
        },
      },
    ]));
    await approveBridgeCorrection(fake.db, UID, 'r-1');
    const reimbursement = fake.store.get(TXN)?.reimbursement as Record<string, unknown>;
    expect(reimbursement).toMatchObject({
      type: 'work', status: 'cleared', amount: 55.5, linkedTransactionId: 't2',
    });
    expect(reimbursement.clearedAt).not.toBeNull();
  });

  it('clears an existing marking via clearReimbursement', async () => {
    const fake = seedWithReimbursements();
    await importCorrectionsContent(fake.db, UID, source, {
      schemaVersion: 1,
      kind: 'free-lunch-corrections',
      corrections: [{
        correctionId: 'r-1', transactionId: 't3', expectedUpdatedAt: fake.isoOf(TXN_MARKED),
        clearReimbursement: true, reason: 'not reimbursable after all', confidence: 0.8,
      }],
    });
    await approveBridgeCorrection(fake.db, UID, 'r-1');
    expect(fake.store.get(TXN_MARKED)?.reimbursement).toBeNull();
  });

  it('undoes a reimbursement marking and conflicts after a later manual change', async () => {
    const fake = seedWithReimbursements();
    await importCorrectionsContent(fake.db, UID, source, {
      schemaVersion: 1,
      kind: 'free-lunch-corrections',
      corrections: [{
        correctionId: 'r-1', transactionId: 't3', expectedUpdatedAt: fake.isoOf(TXN_MARKED),
        setReimbursement: { type: 'work', status: 'pending' },
        reason: 'actually work', confidence: 0.9,
      }],
    });
    await approveBridgeCorrection(fake.db, UID, 'r-1');
    expect(fake.store.get(TXN_MARKED)?.reimbursement).toMatchObject({ type: 'work' });
    const undone = await undoBridgeCorrection(fake.db, UID, 'r-1');
    expect(undone).toEqual({ correctionId: 'r-1', status: 'undone', conflict: false });
    expect(fake.store.get(TXN_MARKED)?.reimbursement).toMatchObject({ type: 'personal' });

    // Re-apply on a fresh correction, then change the marking by hand:
    // undo must refuse and leave the manual value alone.
    await importCorrectionsContent(fake.db, UID, source, {
      schemaVersion: 1,
      kind: 'free-lunch-corrections',
      corrections: [{
        correctionId: 'r-2', transactionId: 't3', expectedUpdatedAt: fake.isoOf(TXN_MARKED),
        setReimbursement: { type: 'work', status: 'pending' },
        reason: 'again', confidence: 0.9,
      }],
    });
    await approveBridgeCorrection(fake.db, UID, 'r-2');
    fake.store.set(TXN_MARKED, {
      ...fake.store.get(TXN_MARKED)!,
      reimbursement: { type: 'personal', note: 'manual', status: 'pending', linkedTransactionId: null, clearedAt: null },
    });
    const conflict = await undoBridgeCorrection(fake.db, UID, 'r-2');
    expect(conflict).toMatchObject({ status: 'applied', conflict: true });
    expect(fake.store.get(TXN_MARKED)?.reimbursement).toMatchObject({ note: 'manual' });
  });
});

describe('Track 1 hardening: validation, transaction safety, races, actor attribution, and bounded state', () => {
  it('rejects setCategoryId on split and transfer transactions at import time', async () => {
    const fake = createFakeDb({
      [`users/${UID}/transactions/t-split`]: {
        amount: -50,
        isSplit: true,
        splits: [
          { amount: 25, categoryId: 'groceries', note: null },
          { amount: 25, categoryId: 'household', note: null },
        ],
        categoryId: null,
        date: { toDate: () => new Date('2026-12-30T10:00:00.000Z') },
      },
      [`users/${UID}/transactions/t-transfer-flag`]: {
        amount: -100,
        isSplit: false,
        splits: null,
        isTransfer: true,
        categoryId: null,
        date: { toDate: () => new Date('2026-12-30T10:00:00.000Z') },
      },
      [`users/${UID}/transactions/t-transfer-cat`]: {
        amount: -100,
        isSplit: false,
        splits: null,
        categoryId: 'transfer-internal',
        date: { toDate: () => new Date('2026-12-30T10:00:00.000Z') },
      },
      [CAT_GROCERIES]: { name: 'Groceries', parentId: null },
    });

    const summary = await importCorrectionsContent(fake.db, UID, source, {
      schemaVersion: 1,
      kind: 'free-lunch-corrections',
      corrections: [
        {
          correctionId: 'v-1',
          transactionId: 't-split',
          expectedUpdatedAt: fake.isoOf(`users/${UID}/transactions/t-split`),
          setCategoryId: 'groceries',
          reason: 'split txn',
          confidence: 0.9,
        },
        {
          correctionId: 'v-2',
          transactionId: 't-transfer-flag',
          expectedUpdatedAt: fake.isoOf(`users/${UID}/transactions/t-transfer-flag`),
          setCategoryId: 'groceries',
          reason: 'transfer flag',
          confidence: 0.9,
        },
        {
          correctionId: 'v-3',
          transactionId: 't-transfer-cat',
          expectedUpdatedAt: fake.isoOf(`users/${UID}/transactions/t-transfer-cat`),
          setCategoryId: 'groceries',
          reason: 'transfer category',
          confidence: 0.9,
        },
      ],
    });

    expect(summary).toMatchObject({ created: 3, rejected: 3, pending: 0 });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/v-1`)?.statusReason).toBe('transaction_is_split');
    expect(fake.store.get(`users/${UID}/bridgeCorrections/v-2`)?.statusReason).toBe('transaction_is_transfer');
    expect(fake.store.get(`users/${UID}/bridgeCorrections/v-3`)?.statusReason).toBe('transaction_is_transfer');
  });

  it('rejects setSplits on reimbursed transactions, setReimbursement on income, and overwriting/clearing bundled allocations', async () => {
    const fake = seedWithReimbursements();
    const TXN_BUNDLED = `users/${UID}/transactions/t-bundled`;
    fake.store.set(TXN_BUNDLED, {
      description: 'Bundled expense',
      amount: -80,
      isSplit: false,
      splits: null,
      reimbursement: {
        type: 'work',
        status: 'cleared',
        note: null,
        linkedTransactionId: null,
        allocations: [{ expenseTransactionId: 'e1', amount: 80 }],
        unallocatedAmount: 0,
        clearedAt: null,
      },
      date: { toDate: () => new Date('2026-12-30T10:00:00.000Z') },
    });

    const summary = await importCorrectionsContent(fake.db, UID, source, {
      schemaVersion: 1,
      kind: 'free-lunch-corrections',
      corrections: [
        {
          correctionId: 'g-1',
          transactionId: 't3',
          expectedUpdatedAt: fake.isoOf(TXN_MARKED),
          setSplits: [
            { amount: 10, categoryId: 'groceries' },
            { amount: 10, categoryId: 'household' },
          ],
          reason: 'split reimbursed',
          confidence: 0.9,
        },
        {
          correctionId: 'g-2',
          transactionId: 't2',
          expectedUpdatedAt: fake.isoOf(TXN_INCOME),
          setReimbursement: { type: 'work', status: 'pending' },
          reason: 'income reimburse',
          confidence: 0.9,
        },
        {
          correctionId: 'g-3',
          transactionId: 't-bundled',
          expectedUpdatedAt: fake.isoOf(TXN_BUNDLED),
          setReimbursement: { type: 'work', status: 'pending' },
          reason: 'overwrite bundled',
          confidence: 0.9,
        },
        {
          correctionId: 'g-4',
          transactionId: 't-bundled',
          expectedUpdatedAt: fake.isoOf(TXN_BUNDLED),
          clearReimbursement: true,
          reason: 'clear bundled',
          confidence: 0.9,
        },
      ],
    });

    expect(summary).toMatchObject({ created: 4, rejected: 4, pending: 0 });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/g-1`)?.statusReason).toBe('transaction_is_reimbursed');
    expect(fake.store.get(`users/${UID}/bridgeCorrections/g-2`)?.statusReason).toBe('transaction_not_expense');
    expect(fake.store.get(`users/${UID}/bridgeCorrections/g-3`)?.statusReason).toBe('bundled_reimbursement_not_supported');
    expect(fake.store.get(`users/${UID}/bridgeCorrections/g-4`)?.statusReason).toBe('bundled_reimbursement_not_supported');
  });

  it('does not duplicate appliedFields when db.runTransaction retries', async () => {
    const fake = seed();
    fake.retryNextTransaction();
    const result = await applyTransactionChanges(
      fake.db,
      UID,
      {
        correctionId: 'retry-1',
        transactionId: 't1',
        expectedUpdatedAt: fake.isoOf(TXN),
        setNote: 'updated',
        addTags: ['work'],
        reason: 'retry test',
        confidence: 0.9,
      },
      fake.millisOf(TXN)
    );
    expect(result.appliedFields).toEqual(['tags', 'note']);
  });

  it('rolls back direct fields and leaves no unaudited partial write if previewCorrection fails', async () => {
    const fake = seed();
    await importCorrectionsContent(fake.db, UID, source, correctionsFile(fake, [
      {
        correctionId: 'partial-1',
        transactionId: 't1',
        setNote: 'should rollback',
        addTags: ['temp-tag'],
        setCategoryId: 'groceries',
      },
    ]));
    commandServiceSpy.failPreviewOnce = true;

    await expect(approveBridgeCorrection(fake.db, UID, 'partial-1')).rejects.toThrow(
      'Injected preview failure'
    );
    expect(fake.store.get(TXN)?.note).toBeNull();
    expect(fake.store.get(TXN)?.tags).toEqual(['weekly']);
    expect(fake.store.get(`users/${UID}/bridgeCorrections/partial-1`)?.status).toBe('failed');
    expect(fake.store.has(`users/${UID}/bridgeOperations/partial-1`)).toBe(false);
  });

  it('enforces expectedUpdateMillis through category-only preview/apply and maps stale-preview to stale (not failed)', async () => {
    const fake = seed();
    await importCorrectionsContent(fake.db, UID, source, correctionsFile(fake, [
      { correctionId: 'toctou-1', transactionId: 't1', setCategoryId: 'groceries' },
    ]));

    // Simulate a concurrent edit landing right between initial.get() and previewCorrection().
    commandServiceSpy.onBeforePreview = () => {
      fake.bump(TXN);
    };

    const res = await approveBridgeCorrection(fake.db, UID, 'toctou-1');
    expect(res).toEqual({ correctionId: 'toctou-1', status: 'stale' });
    expect(fake.store.get(TXN)?.categoryId).toBeNull();
    expect(fake.store.get(`users/${UID}/bridgeCorrections/toctou-1`)).toMatchObject({
      status: 'stale',
      statusReason: 'stale_updated_at',
    });

    // Also verify a stale-preview rejection from applyCorrection maps to stale
    // and rolls back direct writes when combined with direct fields.
    await importCorrectionsContent(fake.db, UID, source, correctionsFile(fake, [
      {
        correctionId: 'toctou-2',
        transactionId: 't1',
        setNote: 'direct note',
        setCategoryId: 'groceries',
      },
    ]));
    commandServiceSpy.staleApplyOnce = true;

    const res2 = await approveBridgeCorrection(fake.db, UID, 'toctou-2');
    expect(res2).toEqual({ correctionId: 'toctou-2', status: 'stale' });
    expect(fake.store.get(TXN)?.note).toBeNull();
    expect(fake.store.get(TXN)?.categoryId).toBeNull();
    expect(fake.store.get(`users/${UID}/bridgeCorrections/toctou-2`)).toMatchObject({
      status: 'stale',
      statusReason: 'stale_updated_at',
    });
  });

  it('rejects a mid-flight concurrent approve via claim lease without overwriting status to stale', async () => {
    const fake = seed();
    await importCorrectionsContent(fake.db, UID, source, correctionsFile(fake, [
      { correctionId: 'race-inflight', transactionId: 't1', setCategoryId: 'groceries' },
    ]));

    let releaseWinner!: () => void;
    const winnerPaused = new Promise<void>((resolve) => {
      releaseWinner = resolve;
    });
    let winnerEnteredPreview!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      winnerEnteredPreview = resolve;
    });

    commandServiceSpy.onBeforePreview = async () => {
      winnerEnteredPreview();
      await winnerPaused;
    };

    const winnerPromise = approveBridgeCorrection(fake.db, UID, 'race-inflight');
    await enteredPromise;

    // While winner is mid-flight (holding applyClaim, before completion), a
    // second concurrent caller must fail cleanly with in-flight error and
    // never overwrite the item to stale.
    await expect(approveBridgeCorrection(fake.db, UID, 'race-inflight')).rejects.toThrow(
      /already being applied/i
    );
    expect(fake.store.get(`users/${UID}/bridgeCorrections/race-inflight`)?.status).toBe('pending');

    releaseWinner();
    expect(await winnerPromise).toEqual({ correctionId: 'race-inflight', status: 'applied' });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/race-inflight`)?.status).toBe('applied');
    expect(fake.store.get(TXN)?.categoryId).toBe('groceries');
  });

  it('never overwrites an already-applied item to stale when a lagging caller hits BridgeStaleError', async () => {
    const fake = seed();
    await importCorrectionsContent(fake.db, UID, source, correctionsFile(fake, [
      { correctionId: 'race-post', transactionId: 't1', setCategoryId: 'groceries' },
    ]));

    // Simulate another worker having already finished applying the item and
    // bumped TXN right before this caller's previewCorrection runs.
    commandServiceSpy.onBeforePreview = () => {
      fake.bump(TXN);
      const itemPath = `users/${UID}/bridgeCorrections/race-post`;
      fake.store.set(itemPath, {
        ...fake.store.get(itemPath)!,
        status: 'applied',
        statusReason: null,
      });
    };

    const res = await approveBridgeCorrection(fake.db, UID, 'race-post');
    expect(res).toEqual({ correctionId: 'race-post', status: 'applied' });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/race-post`)?.status).toBe('applied');
  });

  it('does not add rejected or stale items to seenTransactions so a later valid item for the same transaction queues', async () => {
    const fake = seed();
    const summary = await importCorrectionsContent(fake.db, UID, source, {
      schemaVersion: 1,
      kind: 'free-lunch-corrections',
      corrections: [
        {
          correctionId: 's-1',
          transactionId: 't1',
          expectedUpdatedAt: fake.isoOf(TXN),
          setCategoryId: 'nonexistent',
          reason: 'bad category',
          confidence: 0.5,
        },
        {
          correctionId: 's-2',
          transactionId: 't1',
          expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
          setNote: 'stale note',
          reason: 'stale',
          confidence: 0.5,
        },
        {
          correctionId: 's-3',
          transactionId: 't1',
          expectedUpdatedAt: fake.isoOf(TXN),
          setNote: 'valid note',
          reason: 'valid',
          confidence: 0.9,
        },
      ],
    });
    expect(summary).toMatchObject({ created: 3, rejected: 1, stale: 1, pending: 1 });
    expect(fake.store.get(`users/${UID}/bridgeCorrections/s-3`)?.status).toBe('pending');
  });

  it('attributes actorId across approve, reject, undo, and categorization commandService', async () => {
    const fake = seed();
    commandServiceSpy.actors.length = 0;

    await importCorrectionsContent(fake.db, UID, source, correctionsFile(fake, [
      { correctionId: 'act-1', transactionId: 't1', setCategoryId: 'groceries' },
    ]));
    await approveBridgeCorrection(fake.db, UID, 'act-1', 'editor-42');
    expect(commandServiceSpy.actors).toEqual(['preview:editor-42', 'apply:editor-42']);
    expect(fake.store.get(`users/${UID}/bridgeCorrections/act-1`)?.decidedBy).toBe('editor-42');
    expect(fake.store.get(`users/${UID}/bridgeOperations/act-1`)?.actorId).toBe('editor-42');

    await undoBridgeCorrection(fake.db, UID, 'act-1', 'editor-42');
    expect(fake.store.get(`users/${UID}/bridgeOperations/act-1`)?.undoneBy).toBe('editor-42');
    expect(fake.store.get(`users/${UID}/bridgeCorrections/act-1`)?.undoneBy).toBe('editor-42');

    await importCorrectionsContent(fake.db, UID, source, correctionsFile(fake, [
      { correctionId: 'act-2', transactionId: 't1', setNote: 'reject me' },
    ]));
    await rejectBridgeCorrection(fake.db, UID, 'act-2', 'editor-42');
    expect(fake.store.get(`users/${UID}/bridgeCorrections/act-2`)).toMatchObject({
      status: 'rejected',
      statusReason: 'rejected_by_editor',
      decidedBy: 'editor-42',
    });
  });

  it('stores processed Drive files in per-file subcollection docs while reading legacy map entries', async () => {
    const fake = createFakeDb({
      [`users/${UID}/bridgeState/main`]: {
        processedFiles: { 'legacy-file-1': { fileName: 'old.json' } },
      },
    });
    expect(await isBridgeFileProcessed(fake.db, UID, 'legacy-file-1')).toBe(true);
    expect(await isBridgeFileProcessed(fake.db, UID, 'new-file-2')).toBe(false);

    await recordBridgeFileProcessed(fake.db, UID, 'new-file-2', { fileName: 'new.json' });
    expect(await isBridgeFileProcessed(fake.db, UID, 'new-file-2')).toBe(true);
    // Stored as its own doc, NOT appended to bridgeState/main.processedFiles
    expect(fake.store.has(`users/${UID}/bridgeState/main/processedFiles/new-file-2`)).toBe(true);
    expect(
      (fake.store.get(`users/${UID}/bridgeState/main`)?.processedFiles as Record<string, unknown>)?.[
        'new-file-2'
      ]
    ).toBeUndefined();
  });
});
