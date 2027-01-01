import { onSchedule } from 'firebase-functions/v2/scheduler';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { getBridgeConfig, type BridgeConfig } from '../bridge/config.js';
import {
  createGoogleDrive,
  type BridgeDrive,
  type BridgeDriveFile,
} from '../bridge/drive.js';
import {
  isBridgeFileProcessed,
  recordBridgeFileProcessed,
} from '../bridge/service.js';
import {
  runExportBridgeSnapshot,
  type BridgeSnapshotSummary,
} from './exportBridgeSnapshot.js';

// Bridge jobs are single-user by design (household app) — see
// functions/src/ARCHITECTURE.md for the boundary and its rationale.
const SINGLE_USER_ID = process.env.SINGLE_USER_ID ?? '';

/**
 * Name of the Drive trigger file for an on-demand snapshot. Anyone (or any
 * AI) with write access to the bridge folder can drop this file in at any
 * time; the poller below picks it up within about a minute and runs the
 * snapshot export. The file's content is ignored.
 */
export const SNAPSHOT_REQUEST_FILE_NAME = 'request-snapshot.json';

/**
 * Honour an on-demand snapshot request, if one is waiting in the folder.
 *
 * Exactly-once semantics mirror the corrections import: a request counts
 * as done only once it is stamped in Drive (appProperties) AND recorded in
 * Firestore (`bridgeState`). At most one snapshot runs per poll —
 * duplicate request files are marked processed against that same snapshot
 * rather than triggering more. If the export itself fails, NOTHING is
 * marked, so the next poll retries the request.
 *
 * Returns the summary of the snapshot that ran, or null when no request
 * was waiting (or the export was skipped/failed and will be retried).
 */
export async function processBridgeSnapshotRequest(
  drive: BridgeDrive,
  db: Firestore,
  config: BridgeConfig
): Promise<BridgeSnapshotSummary | null> {
  const requests = (await drive.listFiles(config.driveFolderId, 'request-snapshot')).filter(
    (f) => f.name === SNAPSHOT_REQUEST_FILE_NAME && !f.processed
  );
  if (requests.length === 0) return null;

  const waiting: BridgeDriveFile[] = [];
  for (const file of requests) {
    if (await isBridgeFileProcessed(db, SINGLE_USER_ID, file.id)) {
      // Processed in Firestore but the Drive stamp was lost; re-stamp only.
      await drive.markProcessed(file.id);
    } else {
      waiting.push(file);
    }
  }
  if (waiting.length === 0) return null;

  let summary: BridgeSnapshotSummary | null;
  try {
    summary = await runExportBridgeSnapshot(drive, new Date());
  } catch (err) {
    console.error(
      'Bridge snapshot poll: requested snapshot failed; leaving the request unprocessed for the next poll:',
      err
    );
    return null;
  }
  if (!summary) {
    console.error(
      'Bridge snapshot poll: requested snapshot was skipped (bridge not configured); leaving the request unprocessed'
    );
    return null;
  }

  for (const file of waiting) {
    await recordBridgeFileProcessed(db, SINGLE_USER_ID, file.id, {
      fileName: file.name,
      kind: 'snapshot_request',
      snapshotFileId: summary.fileId,
      snapshotFileName: summary.fileName,
      snapshotDate: summary.date,
      transactionCount: summary.transactionCount,
    });
    await drive.markProcessed(file.id);
  }
  console.log(
    `Bridge snapshot poll: snapshot request honoured -> ${summary.fileName} ` +
      `(${summary.transactionCount} transactions, ${waiting.length} request file(s) marked processed)`
  );
  return summary;
}

/**
 * Core of the poller job, extracted from the scheduled wrapper so it can
 * be invoked directly in tests. Cheap when idle: one Drive folder listing
 * and out. No-ops unless the bridge is configured.
 */
export async function runPollBridgeSnapshotRequests(
  drive: BridgeDrive = createGoogleDrive()
): Promise<void> {
  if (!SINGLE_USER_ID) {
    console.error('Bridge snapshot poll: SINGLE_USER_ID not configured');
    return;
  }
  const config = getBridgeConfig();
  if (!config) {
    console.log('Bridge snapshot poll: bridge not configured, skipping');
    return;
  }
  await processBridgeSnapshotRequest(drive, getFirestore(), config);
}

/**
 * Scheduled snapshot-request poll — every minute, Europe/Amsterdam. Kept
 * separate from the 30-minute corrections importer so a dropped
 * `request-snapshot.json` produces a fresh snapshot within about a minute
 * instead of waiting for the next import run.
 */
export const pollBridgeSnapshotRequests = onSchedule(
  {
    schedule: '* * * * *',
    timeZone: 'Europe/Amsterdam',
    region: 'europe-west1',
    timeoutSeconds: 300,
    memory: '512MiB',
    secrets: ['SINGLE_USER_ID'],
  },
  async () => {
    await runPollBridgeSnapshotRequests();
  }
);
