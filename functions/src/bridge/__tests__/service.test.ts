import { describe, it, expect, vi } from 'vitest';
import type { Firestore } from 'firebase-admin/firestore';

vi.mock('firebase-admin/firestore', () => ({
  FieldValue: {
    serverTimestamp: vi.fn(() => '__TS__'),
    delete: vi.fn(() => '__DELETE__'),
    increment: vi.fn((n: number) => `__INC_${n}__`),
  },
  Timestamp: {
    fromDate: vi.fn((d: Date) => ({ toDate: () => d })),
    now: vi.fn(() => ({ toDate: () => new Date() })),
  },
}));

// Stand-in for the categorization command service, mimicking the contract
// transactionWrites relies on: preview rejects split/missing transactions,
// apply stamps categorySource 'manual' + a categorization block carrying the
// operationId (as the real applyCorrection does).
vi.mock('../../categorization/commandService.js', () => ({
  previewCorrection: async (
    db: Firestore,
    userId: string,
    _actor: string,
    input: { transactionId: string; categoryId: string | null }
  ) => {
    const snap = await db
      .collection('users')
      .doc(userId)
      .collection('transactions')
      .doc(input.transactionId)
      .get();
    if (!snap.exists || snap.data()?.isSplit) {
      throw new Error('Transaction missing or split/structural');
    }
    return { proposalId: `prop:${input.transactionId}:${input.categoryId ?? 'null'}` };
  },
  applyCorrection: async (
    db: Firestore,
    userId: string,
    _actor: string,
    proposalId: string,
    operationId: string
  ) => {
    const [, transactionId, rawCategory] = proposalId.split(':');
    const categoryId = rawCategory === 'null' ? null : rawCategory;
    await db
      .collection('users')
      .doc(userId)
      .collection('transactions')
      .doc(transactionId)
      .update({
        categoryId,
        categorySource: 'manual',
        categoryConfidence: categoryId ? 1 : 0,
        categorization: { schemaVersion: 2, operationId, origin: 'user_override' },
      });
    return { status: 'complete' };
  },
}));

import {
  importCorrectionsContent,
  listBridgeReviewQueue,
  approveBridgeCorrection,
  rejectBridgeCorrection,
  undoBridgeCorrection,
} from '../service.js';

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

  const db = {
    collection: (name: string) => makeCollection(name),
    batch: () => makeBatch(),
    runTransaction: async <T>(
      callback: (tx: {
        get: (ref: FakeDoc) => Promise<unknown>;
        update: (ref: FakeDoc, data: Record<string, unknown>) => void;
        set: (ref: FakeDoc, data: Record<string, unknown>) => void;
      }) => Promise<T>
    ) => {
      const writes: Array<() => Promise<void>> = [];
      const result = await callback({
        get: (ref) => (ref.get as () => Promise<unknown>)(),
        update: (ref, data) => {
          writes.push(() => (ref.update as (d: unknown) => Promise<void>)(data));
        },
        set: (ref, data) => {
          writes.push(() => (ref.set as (d: unknown) => Promise<void>)(data));
        },
      });
      for (const write of writes) await write();
      return result;
    },
  };

  return {
    db: db as unknown as Firestore,
    store,
    isoOf: (path: string) => new Date(updateMillis.get(path) ?? BASE_MILLIS).toISOString(),
    millisOf: (path: string) => updateMillis.get(path) ?? BASE_MILLIS,
    bump: (path: string) => updateMillis.set(path, nextMillis()),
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
