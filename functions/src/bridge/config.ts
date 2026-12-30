/**
 * Configuration for the AI bridge (Path two: two-way Drive file exchange).
 *
 * The bridge targets one Drive folder. Its ID is not a secret (access is
 * controlled entirely by the folder's sharing settings), so it is baked in
 * as a default below: the deploy workflow cannot be edited by the GitHub
 * App that ships this code, which rules out wiring a new env var there.
 * `BRIDGE_DRIVE_FOLDER_ID` still overrides the default when set.
 *
 * Credentials are intentionally NOT configurable here: the functions run
 * under Application Default Credentials (the Cloud Functions service
 * account), and the folder is shared with that account as Editor. No
 * downloadable service-account key is stored anywhere. To disable the
 * bridge, remove the service account's access to the folder.
 */
export interface BridgeConfig {
  /** Drive folder that holds snapshot-*.json and corrections-*.json files. */
  driveFolderId: string;
  /** Snapshots older than this many days are deleted by the snapshot job. */
  retentionDays: number;
}

export const DEFAULT_RETENTION_DAYS = 30;

/** The "Free Lunch Bridge" folder in Fernando's Drive (shared with the
 * functions' service account as Editor). Not a secret; see header. */
export const DEFAULT_DRIVE_FOLDER_ID = '1AV-JieVihXLiSamH0XEiEYLyjmfGkKFW';

/** Resolve the bridge config; the env var overrides the built-in folder. */
export function getBridgeConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig | null {
  const driveFolderId = env.BRIDGE_DRIVE_FOLDER_ID?.trim() || DEFAULT_DRIVE_FOLDER_ID;

  const parsed = Number(env.BRIDGE_SNAPSHOT_RETENTION_DAYS ?? DEFAULT_RETENTION_DAYS);
  const retentionDays =
    Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_RETENTION_DAYS;

  return { driveFolderId, retentionDays };
}
