import { describe, it, expect } from 'vitest';
import { getBridgeConfig, DEFAULT_RETENTION_DAYS, DEFAULT_DRIVE_FOLDER_ID } from '../config.js';

describe('getBridgeConfig', () => {
  it('falls back to the built-in folder id when none is configured', () => {
    expect(getBridgeConfig({})).toEqual({
      driveFolderId: DEFAULT_DRIVE_FOLDER_ID,
      retentionDays: DEFAULT_RETENTION_DAYS,
    });
    expect(getBridgeConfig({ BRIDGE_DRIVE_FOLDER_ID: '   ' })?.driveFolderId).toBe(
      DEFAULT_DRIVE_FOLDER_ID
    );
  });

  it('returns the folder id with the default retention', () => {
    expect(getBridgeConfig({ BRIDGE_DRIVE_FOLDER_ID: 'folder-123' })).toEqual({
      driveFolderId: 'folder-123',
      retentionDays: DEFAULT_RETENTION_DAYS,
    });
  });

  it('honours a valid retention override and ignores invalid ones', () => {
    expect(
      getBridgeConfig({ BRIDGE_DRIVE_FOLDER_ID: 'f', BRIDGE_SNAPSHOT_RETENTION_DAYS: '7' })
    ).toEqual({ driveFolderId: 'f', retentionDays: 7 });
    expect(
      getBridgeConfig({ BRIDGE_DRIVE_FOLDER_ID: 'f', BRIDGE_SNAPSHOT_RETENTION_DAYS: '-3' })
    ).toEqual({ driveFolderId: 'f', retentionDays: DEFAULT_RETENTION_DAYS });
    expect(
      getBridgeConfig({ BRIDGE_DRIVE_FOLDER_ID: 'f', BRIDGE_SNAPSHOT_RETENTION_DAYS: 'abc' })
    ).toEqual({ driveFolderId: 'f', retentionDays: DEFAULT_RETENTION_DAYS });
  });
});
