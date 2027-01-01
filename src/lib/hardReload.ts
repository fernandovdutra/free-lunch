/**
 * Recovery from stale-deploy chunk failures.
 *
 * After a deploy, an already-open app (or one served from a service-worker
 * precache) can hold an index that references hashed JS chunks which no
 * longer exist on the server. Firebase Hosting's SPA rewrite answers those
 * chunk requests with index.html, so the browser rejects them ("'text/html'
 * is not a valid JavaScript MIME type for module script", "Failed to fetch
 * dynamically imported module", ...). A plain location.reload() is not
 * always enough: the old service worker and its caches can serve the same
 * stale shell again. hardReload() unregisters service workers and clears
 * Cache Storage first, so the reload fetches the fresh deploy.
 */

const CHUNK_ERROR_PATTERNS: readonly RegExp[] = [
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /is not a valid javascript mime type/i,
  /failed to load module script/i,
  /unable to preload css/i,
  /loading chunk \S+ failed/i,
  /chunkloaderror/i,
];

export function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

const LAST_AUTO_RELOAD_KEY = 'fl:lastChunkReloadAt';
const AUTO_RELOAD_MIN_INTERVAL_MS = 30_000;

/**
 * Reload the app after dropping the service worker and caches, so nothing
 * stale can be served again. Reloads synchronously when there is nothing to
 * clean up; otherwise reloads once cleanup settles. Cleanup failures never
 * block the reload.
 */
export function hardReload(): void {
  const tasks: Promise<unknown>[] = [];
  if ('serviceWorker' in navigator) {
    tasks.push(
      navigator.serviceWorker
        .getRegistrations()
        .then((registrations) =>
          Promise.all(registrations.map((registration) => registration.unregister()))
        )
        .catch(() => undefined)
    );
  }
  if ('caches' in window) {
    tasks.push(
      caches
        .keys()
        .then((keys) => Promise.all(keys.map((key) => caches.delete(key))))
        .catch(() => undefined)
    );
  }
  if (tasks.length === 0) {
    window.location.reload();
    return;
  }
  void Promise.allSettled(tasks).then(() => {
    window.location.reload();
  });
}

/**
 * hardReload() guarded against reload loops: if the fresh deploy still
 * fails (or the failure was not deploy-related), repeated automatic
 * reloads would trap the user, so auto-recovery fires at most once per
 * AUTO_RELOAD_MIN_INTERVAL_MS per tab session. Returns true when a reload
 * was triggered.
 */
export function hardReloadOncePerWindow(now: number = Date.now()): boolean {
  try {
    const last = Number(sessionStorage.getItem(LAST_AUTO_RELOAD_KEY) ?? 0);
    if (Number.isFinite(last) && now - last < AUTO_RELOAD_MIN_INTERVAL_MS) {
      return false;
    }
    sessionStorage.setItem(LAST_AUTO_RELOAD_KEY, String(now));
  } catch {
    // sessionStorage unavailable: fall through and reload anyway; the
    // error boundary's manual "Reload app" remains the fallback.
  }
  hardReload();
  return true;
}
