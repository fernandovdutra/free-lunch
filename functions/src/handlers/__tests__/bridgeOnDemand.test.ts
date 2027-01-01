import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Firestore } from 'firebase-admin/firestore';
import type { BridgeDrive, BridgeDriveFile } from '../../bridge/drive.js';

// SINGLE_USER_ID is read at module load by both bridge handler modules, so
// set it before they are imported.
const harness = vi.hoisted(() => {
  process.env.SINGLE_USER_ID = 'u1';
  return {
    db: null as unknown,
    buildSnapshot: vi.fn(),
  };
});

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => harness.db,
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

// The snapshot builder is stubbed: these tests exercise the trigger logic,
// not snapshot construction (covered by the snapshot module itself).
vi.mock('../../bridge/snapshot.js', () => ({
  SNAPSHOT_WINDOW_DAYS: 90,
  buildSnapshot: (...args: unknown[]) => harness.buildSnapshot(...args),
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
      _actor: string,
      input: { transactionId: string; categoryId: string | null }
    ) => {
      const snap = await db
        .collection('users')
        .doc(userId)
        .collection('transactions')
        .doc(input.transactionId)
        .get();
      if (!snap.exists || !actual.validCurrent(snap.data()!)) {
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
  };
});

import {
  runPollBridgeSnapshotRequests,
  SNAPSHOT_REQUEST_FILE_NAME,
} from '../pollBridgeSnapshotRequests.js';
import { runImportBridgeCorrections } from '../importBridgeCorrections.js';
import { runExportBridgeSnapshot } from '../exportBridgeSnapshot.js';
import { isBridgeFileProcessed, listBridgeReviewQueue } from '../../bridge/service.js';

// ---------------------------------------------------------------------------
// Fake Firestore (same shape as bridge/__tests__/service.test.ts): doc
// get/set/update, collection queries, batches; every write bumps updateTime.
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

  function isPlainObject(value: unknown): value is Record<string, unknown> {
    return (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      Object.getPrototypeOf(value) === Object.prototype
    );
  }

  // Firestore set(merge) deep-merges nested maps (e.g. bridgeState's
  // processedFiles record); update() replaces the fields it is given.
  function deepMerge(
    base: Record<string, unknown>,
    patch: Record<string, unknown>
  ): Record<string, unknown> {
    const out: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(patch)) {
      out[key] =
        isPlainObject(value) && isPlainObject(out[key])
          ? deepMerge(out[key], value)
          : value;
    }
    return out;
  }

  function applyWrite(
    path: string,
    data: Record<string, unknown>,
    merge: boolean,
    deep = false
  ) {
    if (data === undefined) store.delete(path);
    else if (merge && deep) store.set(path, deepMerge(store.get(path) ?? {}, data));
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
        applyWrite(path, data, opts?.merge === true, opts?.merge === true),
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
          entries.sort((a, b) =>
            String(a[1][field] ?? '') < String(b[1][field] ?? '') ? -1 : 1
          );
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
        delete: (ref: FakeDoc) => void;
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
        delete: (ref) => {
          writes.push(() => (ref.delete as () => Promise<void>)());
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
  };
}

// ---------------------------------------------------------------------------
// Fake Drive with the real client's semantics: upload replaces by name
// (keeping the file id), listing filters by prefix + `.json`, oldest first.
// ---------------------------------------------------------------------------

interface FakeDriveEntry {
  id: string;
  name: string;
  createdTime: string;
  processed: boolean;
  content?: unknown;
}

class FakeDrive implements BridgeDrive {
  entries = new Map<string, FakeDriveEntry>();
  uploads: Array<{ name: string; data: unknown }> = [];
  listCalls: Array<{ prefix: string; unprocessedOnly?: boolean }> = [];
  downloadErrors = new Map<string, Error>();
  private seq = 0;

  addFile(name: string, content?: unknown, processed = false): FakeDriveEntry {
    const id = `drive-${++this.seq}`;
    const entry: FakeDriveEntry = {
      id,
      name,
      createdTime: new Date(BASE_MILLIS + this.seq * 1000).toISOString(),
      processed,
      content,
    };
    this.entries.set(id, entry);
    return entry;
  }

  private toFile(entry: FakeDriveEntry): BridgeDriveFile {
    return {
      id: entry.id,
      name: entry.name,
      createdTime: entry.createdTime,
      processed: entry.processed,
    };
  }

  async uploadJson(_folderId: string, name: string, data: unknown): Promise<BridgeDriveFile> {
    this.uploads.push({ name, data });
    const existing = [...this.entries.values()].find((e) => e.name === name);
    if (existing) {
      existing.content = data;
      return this.toFile(existing);
    }
    return this.toFile(this.addFile(name, data));
  }

  async listFiles(
    _folderId: string,
    namePrefix: string,
    options?: { unprocessedOnly?: boolean }
  ): Promise<BridgeDriveFile[]> {
    this.listCalls.push({ prefix: namePrefix, unprocessedOnly: options?.unprocessedOnly });
    return [...this.entries.values()]
      .filter(
        (e) =>
          e.name.startsWith(namePrefix) &&
          e.name.endsWith('.json') &&
          (!options?.unprocessedOnly || !e.processed)
      )
      .sort((a, b) => (a.createdTime < b.createdTime ? -1 : 1))
      .map((e) => this.toFile(e));
  }

  async downloadJson(fileId: string): Promise<unknown> {
    const injected = this.downloadErrors.get(fileId);
    if (injected) {
      this.downloadErrors.delete(fileId);
      throw injected;
    }
    const entry = this.entries.get(fileId);
    if (!entry) throw new Error(`No such file: ${fileId}`);
    return entry.content;
  }

  async markProcessed(fileId: string): Promise<void> {
    const entry = this.entries.get(fileId);
    if (entry) entry.processed = true;
  }

  async deleteFile(fileId: string): Promise<void> {
    this.entries.delete(fileId);
  }

  snapshotUploads(): Array<{ name: string; data: unknown }> {
    return this.uploads.filter((u) => u.name.startsWith('snapshot-'));
  }
}

// ---------------------------------------------------------------------------

const UID = 'u1';
const TXN = `users/${UID}/transactions/t1`;
const CAT_GROCERIES = `users/${UID}/categories/groceries`;

function snapshotResult() {
  return {
    schemaVersion: 1,
    kind: 'free-lunch-snapshot',
    date: '2026-12-30',
    transactions: [{ id: 't1' }, { id: 't2' }, { id: 't3' }],
  };
}

function setup(seed: Record<string, Record<string, unknown>> = {}) {
  const fake = createFakeDb(seed);
  harness.db = fake.db;
  const drive = new FakeDrive();
  return { fake, drive };
}

beforeEach(() => {
  harness.buildSnapshot.mockReset();
  harness.buildSnapshot.mockResolvedValue(snapshotResult());
});

describe('Drive request-snapshot trigger (1-minute poller)', () => {
  it('runs the snapshot exactly once for an unprocessed request', async () => {
    const { fake, drive } = setup();
    const request = drive.addFile(SNAPSHOT_REQUEST_FILE_NAME, {});

    await runPollBridgeSnapshotRequests(drive);
    expect(drive.snapshotUploads()).toHaveLength(1);
    expect(drive.snapshotUploads()[0].name).toBe('snapshot-latest.json');
    expect(drive.entries.get(request.id)?.processed).toBe(true);
    expect(await isBridgeFileProcessed(fake.db, UID, request.id)).toBe(true);

    // Next poll: the request is stamped, so nothing runs again.
    await runPollBridgeSnapshotRequests(drive);
    expect(drive.snapshotUploads()).toHaveLength(1);
    expect(harness.buildSnapshot).toHaveBeenCalledTimes(1);
  });

  it('leaves a failed request unprocessed so the next poll retries it', async () => {
    const { fake, drive } = setup();
    const request = drive.addFile(SNAPSHOT_REQUEST_FILE_NAME, {});
    harness.buildSnapshot.mockRejectedValueOnce(new Error('Firestore unavailable'));

    await runPollBridgeSnapshotRequests(drive);
    expect(drive.snapshotUploads()).toHaveLength(0);
    expect(drive.entries.get(request.id)?.processed).toBe(false);
    expect(await isBridgeFileProcessed(fake.db, UID, request.id)).toBe(false);

    await runPollBridgeSnapshotRequests(drive);
    expect(drive.snapshotUploads()).toHaveLength(1);
    expect(drive.entries.get(request.id)?.processed).toBe(true);
    expect(await isBridgeFileProcessed(fake.db, UID, request.id)).toBe(true);
  });

  it('ignores a request already stamped processed in Drive', async () => {
    const { drive } = setup();
    drive.addFile(SNAPSHOT_REQUEST_FILE_NAME, {}, true);

    await runPollBridgeSnapshotRequests(drive);
    expect(drive.snapshotUploads()).toHaveLength(0);
    expect(harness.buildSnapshot).not.toHaveBeenCalled();
  });

  it('re-stamps (without re-running) when only the Drive stamp was lost', async () => {
    const { drive } = setup();
    const request = drive.addFile(SNAPSHOT_REQUEST_FILE_NAME, {});

    await runPollBridgeSnapshotRequests(drive);
    expect(drive.snapshotUploads()).toHaveLength(1);

    // Simulate the appProperties stamp being lost after Firestore recorded it.
    drive.entries.get(request.id)!.processed = false;
    await runPollBridgeSnapshotRequests(drive);
    expect(drive.snapshotUploads()).toHaveLength(1);
    expect(harness.buildSnapshot).toHaveBeenCalledTimes(1);
    expect(drive.entries.get(request.id)?.processed).toBe(true);
  });

  it('runs one snapshot for duplicate request files and marks them all processed', async () => {
    const { fake, drive } = setup();
    const first = drive.addFile(SNAPSHOT_REQUEST_FILE_NAME, {});
    const second = drive.addFile(SNAPSHOT_REQUEST_FILE_NAME, {});

    await runPollBridgeSnapshotRequests(drive);
    expect(drive.snapshotUploads()).toHaveLength(1);
    expect(drive.entries.get(first.id)?.processed).toBe(true);
    expect(drive.entries.get(second.id)?.processed).toBe(true);
    expect(await isBridgeFileProcessed(fake.db, UID, first.id)).toBe(true);
    expect(await isBridgeFileProcessed(fake.db, UID, second.id)).toBe(true);
  });

  it('does nothing (one listing, no export) when no request is waiting', async () => {
    const { drive } = setup();

    await runPollBridgeSnapshotRequests(drive);
    expect(drive.listCalls).toEqual([{ prefix: 'request-snapshot', unprocessedOnly: true }]);
    expect(drive.uploads).toHaveLength(0);
    expect(harness.buildSnapshot).not.toHaveBeenCalled();
  });

  it('skips overlapping poll when an unexpired snapshotLock lease is held, and releases lock on completion', async () => {
    const { fake, drive } = setup({
      [`users/${UID}/bridgeState/snapshotLock`]: {
        runId: 'other-run',
        expiresAt: { toMillis: () => Date.now() + 60_000 },
      },
    });
    const request = drive.addFile(SNAPSHOT_REQUEST_FILE_NAME, {});

    await runPollBridgeSnapshotRequests(drive);
    expect(drive.snapshotUploads()).toHaveLength(0);
    expect(drive.entries.get(request.id)?.processed).toBe(false);

    // Expire the stale lease: next poll takes over, runs snapshot, and clears lock.
    fake.store.set(`users/${UID}/bridgeState/snapshotLock`, {
      runId: 'other-run',
      expiresAt: { toMillis: () => Date.now() - 1000 },
    });
    await runPollBridgeSnapshotRequests(drive);
    expect(drive.snapshotUploads()).toHaveLength(1);
    expect(drive.entries.get(request.id)?.processed).toBe(true);
    expect(fake.store.has(`users/${UID}/bridgeState/snapshotLock`)).toBe(false);
  });

  it('re-checks isBridgeFileProcessed after acquiring snapshotLock so a request finished by a prior run is not exported twice', async () => {
    const { fake, drive } = setup();
    const request = drive.addFile(SNAPSHOT_REQUEST_FILE_NAME, {});

    // Simulate a prior run recording the file as processed right before this
    // poll acquires snapshotLock (after this poll's pre-lock check saw it unprocessed).
    const origRunTx = fake.db.runTransaction.bind(fake.db);
    let injected = false;
    fake.db.runTransaction = (async (cb: Parameters<Firestore['runTransaction']>[0]) => {
      if (!injected) {
        injected = true;
        fake.store.set(`users/${UID}/bridgeState/main/processedFiles/${request.id}`, {
          fileId: request.id,
          fileName: request.name,
        });
      }
      return origRunTx(cb);
    }) as Firestore['runTransaction'];

    await runPollBridgeSnapshotRequests(drive);
    expect(drive.snapshotUploads()).toHaveLength(0);
    expect(harness.buildSnapshot).not.toHaveBeenCalled();
    expect(drive.entries.get(request.id)?.processed).toBe(true);
    expect(fake.store.has(`users/${UID}/bridgeState/snapshotLock`)).toBe(false);
  });
});

describe('corrections importer (unchanged by the trigger)', () => {
  it('leaves a file unprocessed on transient Drive error and retries on next run, while marking SyntaxError processed', async () => {
    const { fake, drive } = setup({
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
    });
    const transientFile = drive.addFile('corrections-transient.json', {
      schemaVersion: 1,
      kind: 'free-lunch-corrections',
      corrections: [
        {
          correctionId: 'c-retry',
          transactionId: 't1',
          expectedUpdatedAt: fake.isoOf(TXN),
          setCategoryId: 'groceries',
          reason: 'retry works',
          confidence: 0.9,
        },
      ],
    });
    const badJsonFile = drive.addFile('corrections-bad.json', null);

    drive.downloadErrors.set(
      transientFile.id,
      new Error('Google Drive API request failed (503 Service Unavailable)')
    );
    drive.downloadErrors.set(badJsonFile.id, new SyntaxError('Unexpected token } in JSON'));

    await runImportBridgeCorrections(drive);

    // Transient failure: NOT marked processed in Drive or Firestore.
    expect(drive.entries.get(transientFile.id)?.processed).toBe(false);
    expect(await isBridgeFileProcessed(fake.db, UID, transientFile.id)).toBe(false);

    // SyntaxError: recorded as invalid_json and marked processed.
    expect(drive.entries.get(badJsonFile.id)?.processed).toBe(true);
    expect(await isBridgeFileProcessed(fake.db, UID, badJsonFile.id)).toBe(true);
    expect(
      fake.store.get(`users/${UID}/bridgeState/main/processedFiles/${badJsonFile.id}`)?.fileError
    ).toContain('invalid_json:');

    // Second run retries the transient file and imports it cleanly.
    await runImportBridgeCorrections(drive);
    expect(drive.entries.get(transientFile.id)?.processed).toBe(true);
    expect(await isBridgeFileProcessed(fake.db, UID, transientFile.id)).toBe(true);
    const pending = await listBridgeReviewQueue(fake.db, UID, 'pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ correctionId: 'c-retry' });
  });
  it('imports corrections as before and does NOT run a snapshot for a request file', async () => {
    const { fake, drive } = setup({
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
    });
    drive.addFile(SNAPSHOT_REQUEST_FILE_NAME, {});
    drive.addFile('corrections-2026-12-30.json', {
      schemaVersion: 1,
      kind: 'free-lunch-corrections',
      forSnapshot: '2026-12-30',
      createdBy: 'test',
      corrections: [
        {
          correctionId: 'c1',
          transactionId: 't1',
          expectedUpdatedAt: fake.isoOf(TXN),
          setCategoryId: 'groceries',
          reason: 'weekly shop',
          confidence: 0.9,
        },
      ],
    });

    await runImportBridgeCorrections(drive);

    const pending = await listBridgeReviewQueue(fake.db, UID, 'pending');
    expect(pending).toHaveLength(1);
    expect(drive.snapshotUploads()).toHaveLength(0);
    expect(harness.buildSnapshot).not.toHaveBeenCalled();
  });
});

describe('runExportBridgeSnapshot summary (on-demand core)', () => {
  it('returns the file name and transaction count of the snapshot it wrote', async () => {
    const { drive } = setup();

    const summary = await runExportBridgeSnapshot(
      drive,
      new Date('2026-12-30T12:00:00.000Z'),
      UID
    );
    expect(summary).toEqual({
      fileId: expect.any(String),
      fileName: 'snapshot-latest.json',
      date: '2026-12-30',
      transactionCount: 3,
    });
    expect(drive.snapshotUploads()).toHaveLength(1);
  });
});
