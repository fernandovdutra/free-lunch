import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { isChunkLoadError, hardReloadOncePerWindow } from '../hardReload';

describe('isChunkLoadError', () => {
  it('matches the hosting SPA-fallback MIME error Fernando hit on 1 Jan 2027', () => {
    expect(
      isChunkLoadError(
        new Error(
          "'text/html' is not a valid JavaScript MIME type for module script 'https://free-lunch-85447.web.app/assets/IcsOverview-Cgzn9LTr.js'."
        )
      )
    ).toBe(true);
  });

  it('matches dynamic import failures', () => {
    expect(isChunkLoadError(new Error('Failed to fetch dynamically imported module'))).toBe(true);
    expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError('Failed to load module script')).toBe(true);
  });

  it('does not match ordinary errors', () => {
    expect(isChunkLoadError(new Error('kaboom from render'))).toBe(false);
    expect(isChunkLoadError(new Error('Network request failed'))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
    expect(isChunkLoadError(42)).toBe(false);
  });
});

describe('hardReloadOncePerWindow', () => {
  const reload = vi.fn();
  const originalLocation = window.location;

  beforeEach(() => {
    reload.mockClear();
    sessionStorage.clear();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { reload } as unknown as Location,
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    });
  });

  it('reloads on the first call', () => {
    expect(hardReloadOncePerWindow(1_000_000)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not reload again within the guard window', () => {
    expect(hardReloadOncePerWindow(1_000_000)).toBe(true);
    expect(hardReloadOncePerWindow(1_010_000)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reloads again after the guard window passes', () => {
    expect(hardReloadOncePerWindow(1_000_000)).toBe(true);
    expect(hardReloadOncePerWindow(1_031_000)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
