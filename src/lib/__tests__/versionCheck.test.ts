import { describe, it, expect, vi } from 'vitest';
import { fetchDeployedVersion, checkForNewDeploy } from '../versionCheck';

function fakeFetch(body: unknown, ok = true): typeof fetch {
  return vi.fn(() =>
    Promise.resolve({
      ok,
      json: () => Promise.resolve(body),
    })
  ) as unknown as typeof fetch;
}

describe('fetchDeployedVersion', () => {
  it('returns the version string from version.json', async () => {
    await expect(fetchDeployedVersion(fakeFetch({ version: '0.1.0+abc1234' }))).resolves.toBe(
      '0.1.0+abc1234'
    );
  });

  it('returns null on a non-OK response (dev server, offline fallback)', async () => {
    await expect(fetchDeployedVersion(fakeFetch({}, false))).resolves.toBeNull();
  });

  it('returns null when the payload has no string version', async () => {
    await expect(fetchDeployedVersion(fakeFetch({ version: 42 }))).resolves.toBeNull();
    await expect(fetchDeployedVersion(fakeFetch({}))).resolves.toBeNull();
  });

  it('returns null when the fetch throws', async () => {
    const throwing = vi.fn(() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
    await expect(fetchDeployedVersion(throwing)).resolves.toBeNull();
  });
});

describe('checkForNewDeploy', () => {
  it('reports current when the deployed version matches', async () => {
    await expect(
      checkForNewDeploy('0.1.0+abc1234', fakeFetch({ version: '0.1.0+abc1234' }))
    ).resolves.toBe('current');
  });

  it('reports update-available when a different deploy is live', async () => {
    await expect(
      checkForNewDeploy('0.1.0+abc1234', fakeFetch({ version: '0.1.0+def5678' }))
    ).resolves.toBe('update-available');
  });

  it('reports unknown when the version cannot be read', async () => {
    await expect(checkForNewDeploy('0.1.0+abc1234', fakeFetch({}, false))).resolves.toBe('unknown');
  });
});
