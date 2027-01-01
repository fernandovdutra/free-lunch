import { hardReloadOncePerWindow } from './hardReload';

/**
 * Proactive deploy detection: instead of waiting for a stale shell to hit
 * a missing chunk, the running app polls /version.json (emitted at build
 * time, served no-cache) and refreshes itself when a newer deploy is live.
 *
 * Timing is chosen to avoid yanking the app away mid-task: a mismatch
 * found while the page is hidden reloads immediately (invisible to the
 * user); a mismatch found while visible is applied on the next focus or
 * visibility return, which is also the moment the user is most likely to
 * navigate into a lazy route next.
 */

export const VERSION_POLL_INTERVAL_MS = 15 * 60_000;

export type DeployCheckResult = 'current' | 'update-available' | 'unknown';

export async function fetchDeployedVersion(fetchFn: typeof fetch = fetch): Promise<string | null> {
  try {
    const response = await fetchFn('/version.json', { cache: 'no-store' });
    if (!response.ok) return null;
    const data = (await response.json()) as { version?: unknown };
    return typeof data.version === 'string' ? data.version : null;
  } catch {
    return null;
  }
}

export async function checkForNewDeploy(
  currentVersion: string,
  fetchFn: typeof fetch = fetch
): Promise<DeployCheckResult> {
  const deployed = await fetchDeployedVersion(fetchFn);
  if (deployed === null) return 'unknown';
  return deployed === currentVersion ? 'current' : 'update-available';
}

/**
 * Start polling for new deploys. Returns a stop function. Only wired up
 * in production builds (dev serves no version.json).
 */
export function startVersionWatcher(currentVersion: string): () => void {
  // A state object (not bare lets) because the stop closure mutates it
  // across closures, which control-flow narrowing cannot see.
  const state = { stopped: false, updatePending: false };

  const applyPendingUpdate = () => {
    if (state.updatePending && !state.stopped) {
      state.updatePending = false;
      hardReloadOncePerWindow();
    }
  };

  const applyNow = () => {
    if (!state.stopped) {
      hardReloadOncePerWindow();
    }
  };

  const check = async () => {
    if (state.stopped) return;
    const result = await checkForNewDeploy(currentVersion);
    if (result !== 'update-available') return;
    if (document.hidden) {
      applyNow();
    } else {
      state.updatePending = true;
    }
  };

  const onVisibility = () => {
    if (document.visibilityState === 'visible') {
      applyPendingUpdate();
      void check();
    }
  };
  const onFocus = () => {
    applyPendingUpdate();
  };

  const timer = window.setInterval(() => {
    void check();
  }, VERSION_POLL_INTERVAL_MS);
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('focus', onFocus);
  void check();

  return () => {
    state.stopped = true;
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('focus', onFocus);
  };
}
