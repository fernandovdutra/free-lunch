import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { hardReloadOncePerWindow } from './lib/hardReload';
import { startVersionWatcher } from './lib/versionCheck';
import './index.css';

// A lazy chunk that no longer exists after a deploy also surfaces as a
// vite:preloadError (fired for modulepreload failures before React sees
// them). Recover with the same guarded hard reload the ErrorBoundary uses.
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  hardReloadOncePerWindow();
});

// Proactively notice new deploys and refresh before a stale shell can hit
// a missing chunk (see lib/versionCheck). Production only: the dev server
// serves no version.json.
if (import.meta.env.PROD) {
  startVersionWatcher(__APP_VERSION__);
}

const rootElement = document.getElementById('root');

if (!rootElement) {
  throw new Error('Root element not found');
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>
);
