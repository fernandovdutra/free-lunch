import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { hardReloadOncePerWindow } from './lib/hardReload';
import './index.css';

// A lazy chunk that no longer exists after a deploy also surfaces as a
// vite:preloadError (fired for modulepreload failures before React sees
// them). Recover with the same guarded hard reload the ErrorBoundary uses.
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  hardReloadOncePerWindow();
});

const rootElement = document.getElementById('root');

if (!rootElement) {
  throw new Error('Root element not found');
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>
);
