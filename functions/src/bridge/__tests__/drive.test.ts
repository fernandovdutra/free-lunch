import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('google-auth-library', () => ({
  GoogleAuth: class {
    async getClient() {
      return {
        getAccessToken: async () => ({ token: 'fake-token' }),
      };
    }
  },
}));

import { createGoogleDrive } from '../drive.js';

describe('createGoogleDrive', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('filters out processed files in the Drive query when unprocessedOnly is true', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ files: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const drive = createGoogleDrive();
    await drive.listFiles('folder-1', 'request-snapshot', { unprocessedOnly: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(fetchMock.mock.calls[0][0] as string);
    const q = url.searchParams.get('q') ?? '';
    expect(q).toContain("not appProperties has { key='bridgeProcessed' and value='true' }");
  });

  it('PATCHes an existing file in place on uploadJson', async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ files: [{ id: 'existing-file-1' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'existing-file-1',
            name: 'snapshot-latest.json',
            createdTime: '2026-12-30T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    const drive = createGoogleDrive();
    const result = await drive.uploadJson('folder-1', 'snapshot-latest.json', { ok: true });

    expect(result.id).toBe('existing-file-1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'PATCH' });
  });

  it('throws an actionable error without POSTing when snapshot-latest.json is missing', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ files: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const drive = createGoogleDrive();
    await expect(
      drive.uploadJson('folder-1', 'snapshot-latest.json', { ok: true })
    ).rejects.toThrow(/pre-create an empty "snapshot-latest\.json"/i);

    // Only the lookup GET ran — no failing POST fallback.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
