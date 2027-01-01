import { describe, it, expect } from 'vitest';
import { getBridgeConfig, DEFAULT_DRIVE_FOLDER_ID } from '../config.js';

describe('getBridgeConfig', () => {
  it('falls back to the built-in folder id when none is configured', () => {
    expect(getBridgeConfig({})).toEqual({
      driveFolderId: DEFAULT_DRIVE_FOLDER_ID,
    });
    expect(getBridgeConfig({ BRIDGE_DRIVE_FOLDER_ID: '   ' })?.driveFolderId).toBe(
      DEFAULT_DRIVE_FOLDER_ID
    );
  });

  it('returns the configured folder id override', () => {
    expect(getBridgeConfig({ BRIDGE_DRIVE_FOLDER_ID: 'folder-123' })).toEqual({
      driveFolderId: 'folder-123',
    });
  });
});
