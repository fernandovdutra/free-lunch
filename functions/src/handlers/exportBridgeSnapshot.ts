import { onSchedule } from 'firebase-functions/v2/scheduler';
import { getFirestore } from 'firebase-admin/firestore';
import { getBridgeConfig } from '../bridge/config.js';
import { createGoogleDrive, type BridgeDrive } from '../bridge/drive.js';
import { buildSnapshot } from '../bridge/snapshot.js';
import { recordBridgeSnapshot } from '../bridge/service.js';

// Bridge jobs are single-user by design (household app) — see
// functions/src/ARCHITECTURE.md for the boundary and its rationale.
const SINGLE_USER_ID = process.env.SINGLE_USER_ID ?? '';

/** What a successful snapshot run produced (returned to on-demand callers). */
export interface BridgeSnapshotSummary {
  fileId: string;
  fileName: string;
  date: string;
  transactionCount: number;
}

/**
 * Core of the snapshot job, extracted from the scheduled wrapper so it can
 * be invoked directly in tests and by the on-demand triggers (the Drive
 * `request-snapshot.json` poll in the importer, and the
 * `runBridgeSnapshotNow` callable). No-ops (returns null) unless the bridge
 * is configured (`BRIDGE_DRIVE_FOLDER_ID` set and the folder shared with
 * the functions service account) — see `bridge/config.ts`. `ownerId`
 * defaults to the single configured user; the callable passes the resolved
 * data owner instead.
 */
export async function runExportBridgeSnapshot(
  drive: BridgeDrive = createGoogleDrive(),
  now: Date = new Date(),
  ownerId: string = SINGLE_USER_ID
): Promise<BridgeSnapshotSummary | null> {
  if (!ownerId) {
    console.error('Bridge snapshot: SINGLE_USER_ID not configured');
    return null;
  }
  const config = getBridgeConfig();
  if (!config) {
    console.log('Bridge snapshot: bridge not configured (BRIDGE_DRIVE_FOLDER_ID unset), skipping');
    return null;
  }

  const db = getFirestore();
  const snapshot = await buildSnapshot(db, ownerId, now);
  const fileName = `snapshot-${snapshot.date}.json`;
  const uploaded = await drive.uploadJson(config.driveFolderId, fileName, snapshot);
  await recordBridgeSnapshot(db, ownerId, {
    fileId: uploaded.id,
    fileName,
    date: snapshot.date,
  });
  console.log(
    `Bridge snapshot ${fileName}: ${snapshot.transactions.length} transactions uploaded (${uploaded.id})`
  );

  // Retention: delete snapshots older than the configured window. The file
  // name carries the date (snapshot-YYYY-MM-DD.json), so age is lexical.
  const cutoff = new Date(now.getTime() - config.retentionDays * 86400_000);
  const cutoffName = `snapshot-${cutoff.toISOString().slice(0, 10)}.json`;
  const old = (await drive.listFiles(config.driveFolderId, 'snapshot-')).filter(
    (f) => f.name < cutoffName
  );
  for (const file of old) {
    await drive.deleteFile(file.id);
    console.log(`Bridge snapshot: pruned ${file.name}`);
  }

  return {
    fileId: uploaded.id,
    fileName,
    date: snapshot.date,
    transactionCount: snapshot.transactions.length,
  };
}

/**
 * Scheduled snapshot export — daily at 06:30 Europe/Amsterdam, early enough
 * for the reviewing AI's morning pass and after the 07:00 bank sync window
 * opens. (Plan §3.2a: explicit time zone, unlike the older schedules.)
 */
export const exportBridgeSnapshot = onSchedule(
  {
    schedule: '30 6 * * *',
    timeZone: 'Europe/Amsterdam',
    region: 'europe-west1',
    timeoutSeconds: 300,
    memory: '512MiB',
    secrets: ['SINGLE_USER_ID'],
  },
  async () => {
    await runExportBridgeSnapshot();
  }
);
