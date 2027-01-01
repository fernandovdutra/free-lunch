import { onSchedule } from 'firebase-functions/v2/scheduler';
import { getFirestore } from 'firebase-admin/firestore';
import { getBridgeConfig } from '../bridge/config.js';
import { createGoogleDrive, type BridgeDrive } from '../bridge/drive.js';
import {
  importCorrectionsContent,
  isBridgeFileProcessed,
  recordBridgeFileProcessed,
} from '../bridge/service.js';

// Bridge jobs are single-user by design (household app) — see
// functions/src/ARCHITECTURE.md for the boundary and its rationale.
const SINGLE_USER_ID = process.env.SINGLE_USER_ID ?? '';

/**
 * Core of the importer job, extracted from the scheduled wrapper so it can
 * be invoked directly in tests. No-ops unless the bridge is configured.
 *
 * For each unprocessed `corrections-*.json` file in the Drive folder:
 * validate it, write its items into the `bridgeCorrections` review queue
 * (approval happens per item, see `handlers/bridgeCommands.ts` — unless
 * the file carries Fernando's chat-approval block, in which case valid
 * items are applied on import through the same path), then stamp the file
 * as processed both in Drive (appProperties) and in Firestore
 * (`bridgeState`) so it is never imported twice. A malformed file is also
 * marked processed, with the error recorded, so one bad file cannot wedge
 * every later run.
 */
export async function runImportBridgeCorrections(
  drive: BridgeDrive = createGoogleDrive()
): Promise<void> {
  if (!SINGLE_USER_ID) {
    console.error('Bridge importer: SINGLE_USER_ID not configured');
    return;
  }
  const config = getBridgeConfig();
  if (!config) {
    console.log('Bridge importer: bridge not configured (BRIDGE_DRIVE_FOLDER_ID unset), skipping');
    return;
  }

  const db = getFirestore();
  const files = (
    await drive.listFiles(config.driveFolderId, 'corrections-', { unprocessedOnly: true })
  ).filter((f) => !f.processed);

  for (const file of files) {
    if (await isBridgeFileProcessed(db, SINGLE_USER_ID, file.id)) {
      // Processed in Firestore but the Drive stamp was lost; re-stamp only.
      await drive.markProcessed(file.id);
      continue;
    }

    let raw: unknown;
    try {
      raw = await drive.downloadJson(file.id);
    } catch (err) {
      if (!(err instanceof SyntaxError)) {
        console.error(
          `Bridge importer: transient download failure for ${file.name}; leaving unprocessed for retry:`,
          err
        );
        continue;
      }
      const message = err.message;
      console.error(`Bridge importer: ${file.name} is not valid JSON:`, message);
      await recordBridgeFileProcessed(db, SINGLE_USER_ID, file.id, {
        fileName: file.name,
        fileError: `invalid_json: ${message}`,
      });
      await drive.markProcessed(file.id);
      continue;
    }

    const summary = await importCorrectionsContent(
      db,
      SINGLE_USER_ID,
      { fileId: file.id, fileName: file.name },
      raw
    );
    await recordBridgeFileProcessed(db, SINGLE_USER_ID, file.id, {
      fileName: file.name,
      fileError: summary.fileError,
      approvalError: summary.approvalError,
      created: summary.created,
      pending: summary.pending,
      rejected: summary.rejected,
      stale: summary.stale,
      autoApplied: summary.autoApplied,
      applyFailed: summary.applyFailed,
    });
    await drive.markProcessed(file.id);
    console.log(
      `Bridge importer: ${file.name} -> created ${summary.created} ` +
        `(pending ${summary.pending}, rejected ${summary.rejected}, stale ${summary.stale}, ` +
        `auto-applied ${summary.autoApplied}, apply-failed ${summary.applyFailed}` +
        `${summary.fileError ? `, file error: ${summary.fileError}` : ''}` +
        `${summary.approvalError ? `, approval error: ${summary.approvalError}` : ''})`
    );
  }
}

/**
 * Scheduled corrections import — every 30 minutes, Europe/Amsterdam.
 * Import queues items for review; it applies a change only for files
 * carrying a valid chat-approval block, and then only through the same
 * apply path (and stale lock) as an in-app approval.
 */
export const importBridgeCorrections = onSchedule(
  {
    schedule: '*/30 * * * *',
    timeZone: 'Europe/Amsterdam',
    region: 'europe-west1',
    timeoutSeconds: 300,
    memory: '512MiB',
    secrets: ['SINGLE_USER_ID'],
  },
  async () => {
    await runImportBridgeCorrections();
  }
);
