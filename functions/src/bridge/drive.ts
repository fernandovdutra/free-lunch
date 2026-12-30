import { GoogleAuth } from 'google-auth-library';

/**
 * Thin Drive wrapper for the AI bridge, behind an interface so the snapshot
 * and importer logic can be unit-tested with a fake.
 *
 * Implemented with plain fetch against the Google Drive REST API v3 instead
 * of the googleapis client, so the functions package needs no extra
 * dependency: access tokens come from google-auth-library (already in the
 * lockfile via firebase-admin).
 *
 * Auth: Application Default Credentials with the Drive scope. In production
 * that is the Cloud Functions service account; the bridge folder must be
 * shared with its email. No key file is read or stored.
 */

export interface BridgeDriveFile {
  id: string;
  name: string;
  createdTime: string | null;
  processed: boolean;
}

export interface BridgeDrive {
  /** Upload (or replace, by name) a JSON file in the bridge folder. */
  uploadJson(folderId: string, name: string, data: unknown): Promise<BridgeDriveFile>;
  /** List files in the folder whose name starts with `namePrefix`, oldest first. */
  listFiles(folderId: string, namePrefix: string): Promise<BridgeDriveFile[]>;
  /** Download and JSON-parse a file's content. Throws on invalid JSON. */
  downloadJson(fileId: string): Promise<unknown>;
  /** Stamp a file as processed so the importer never reads it twice. */
  markProcessed(fileId: string): Promise<void>;
  deleteFile(fileId: string): Promise<void>;
}

const PROCESSED_KEY = 'bridgeProcessed';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';

/** The subset of the Drive API file resource this module reads. */
interface DriveApiFile {
  id?: string;
  name?: string;
  createdTime?: string;
  appProperties?: Record<string, string>;
}

interface DriveApiFileList {
  files?: DriveApiFile[];
  nextPageToken?: string;
}

function toBridgeFile(file: DriveApiFile): BridgeDriveFile {
  return {
    id: file.id ?? '',
    name: file.name ?? '',
    createdTime: file.createdTime ?? null,
    processed: file.appProperties?.[PROCESSED_KEY] === 'true',
  };
}

function escapeQueryValue(value: string): string {
  return value.replace(/'/g, "\\'");
}

export function createGoogleDrive(): BridgeDrive {
  const auth = new GoogleAuth({
    scopes: ['https://www.googleapis.com/auth/drive'],
  });

  async function accessToken(): Promise<string> {
    const client = await auth.getClient();
    const { token } = await client.getAccessToken();
    if (!token) {
      throw new Error('Could not obtain a Google Drive access token from Application Default Credentials');
    }
    return token;
  }

  async function driveFetch(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await accessToken();
    const res = await fetch(`${DRIVE_API_BASE}${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Google Drive API request failed (${res.status} ${res.statusText}): ${detail}`);
    }
    return res;
  }

  async function listFilesPage(
    q: string,
    fields: string,
    pageToken?: string,
    orderBy?: string
  ): Promise<DriveApiFileList> {
    const params = new URLSearchParams({ q, fields, pageSize: '100' });
    if (pageToken) params.set('pageToken', pageToken);
    if (orderBy) params.set('orderBy', orderBy);
    const res = await driveFetch(`/files?${params.toString()}`);
    return (await res.json()) as DriveApiFileList;
  }

  return {
    async uploadJson(folderId, name, data) {
      const existing = await listFilesPage(
        `'${folderId}' in parents and name = '${escapeQueryValue(name)}' and trashed = false`,
        'files(id)'
      );
      const body = JSON.stringify(data, null, 2);
      const token = await accessToken();
      const existingId = existing.files?.[0]?.id;

      let res: Response;
      if (existingId) {
        res = await fetch(
          `${DRIVE_UPLOAD_BASE}/files/${existingId}?uploadType=media&fields=id,name,createdTime`,
          {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body,
          }
        );
      } else {
        const boundary = 'free_lunch_bridge_boundary';
        const metadata = JSON.stringify({
          name,
          parents: [folderId],
          mimeType: 'application/json',
        });
        const multipartBody =
          `--${boundary}\r\n` +
          'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
          `${metadata}\r\n` +
          `--${boundary}\r\n` +
          'Content-Type: application/json\r\n\r\n' +
          `${body}\r\n` +
          `--${boundary}--`;
        res = await fetch(
          `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,createdTime`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': `multipart/related; boundary=${boundary}`,
            },
            body: multipartBody,
          }
        );
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`Google Drive upload failed (${res.status} ${res.statusText}): ${detail}`);
      }
      return toBridgeFile((await res.json()) as DriveApiFile);
    },

    async listFiles(folderId, namePrefix) {
      const files: BridgeDriveFile[] = [];
      let pageToken: string | undefined;
      do {
        const page = await listFilesPage(
          `'${folderId}' in parents and name contains '${escapeQueryValue(namePrefix)}' and trashed = false`,
          'nextPageToken, files(id,name,createdTime,appProperties)',
          pageToken,
          'createdTime'
        );
        for (const file of page.files ?? []) files.push(toBridgeFile(file));
        pageToken = page.nextPageToken ?? undefined;
      } while (pageToken);
      return files.filter((f) => f.name.startsWith(namePrefix) && f.name.endsWith('.json'));
    },

    async downloadJson(fileId) {
      const res = await driveFetch(`/files/${fileId}?alt=media`);
      return JSON.parse(await res.text()) as unknown;
    },

    async markProcessed(fileId) {
      await driveFetch(`/files/${fileId}?fields=id`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appProperties: {
            [PROCESSED_KEY]: 'true',
            bridgeProcessedAt: new Date().toISOString(),
          },
        }),
      });
    },

    async deleteFile(fileId) {
      await driveFetch(`/files/${fileId}`, { method: 'DELETE' });
    },
  };
}
