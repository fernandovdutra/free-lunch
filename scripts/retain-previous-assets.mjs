#!/usr/bin/env node
/**
 * Retain the previous deploy's hashed assets in the new dist.
 *
 * Firebase Hosting deploys replace the whole file set, so the moment a
 * deploy lands, every hashed chunk URL from the previous build stops
 * existing. An app shell from that previous build (an open tab, a PWA
 * served from a precache) that asks for one of those chunks gets the SPA
 * rewrite's index.html instead and dies with a module MIME error.
 *
 * This script runs in the deploy job after the new frontend build is
 * downloaded and before `firebase deploy --only hosting`: it reads the
 * currently live service worker's precache manifest, downloads every
 * assets/ file the new dist does not already contain, and drops it into
 * dist/. The hosting deploy then publishes the new build plus the
 * previous build's assets side by side, so a shell that is one deploy
 * behind keeps working. Shells further behind than that are covered by
 * the app's automatic recovery (src/lib/hardReload.ts) and proactive
 * version check (src/lib/versionCheck.ts).
 *
 * Retention is best-effort: any failure (site unreachable, manifest
 * unparseable) logs a warning and exits 0, because a deploy must never
 * be blocked by this.
 *
 * Usage: node scripts/retain-previous-assets.mjs [--dist dist] [--base https://<host>]
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}

const distDir = argValue('--dist', 'dist');
const base = argValue('--base', 'https://free-lunch-85447.web.app').replace(/\/$/, '');

async function main() {
  const swResponse = await fetch(`${base}/sw.js?retention=${Date.now()}`, {
    cache: 'no-store',
  });
  if (!swResponse.ok) {
    console.warn(`retain-previous-assets: live sw.js returned ${swResponse.status}; skipping`);
    return;
  }
  const swSource = await swResponse.text();
  const urls = new Set();
  for (const match of swSource.matchAll(/url:"(assets\/[^"]+)"/g)) {
    urls.add(match[1]);
  }
  if (urls.size === 0) {
    console.warn('retain-previous-assets: no precached assets found in live sw.js; skipping');
    return;
  }

  let retained = 0;
  let alreadyPresent = 0;
  let failed = 0;
  for (const url of urls) {
    const target = path.join(distDir, url);
    if (existsSync(target)) {
      alreadyPresent += 1;
      continue;
    }
    try {
      const response = await fetch(`${base}/${url}`);
      if (!response.ok) {
        failed += 1;
        console.warn(`retain-previous-assets: ${url} returned ${response.status}`);
        continue;
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, bytes);
      retained += 1;
    } catch (error) {
      failed += 1;
      console.warn(`retain-previous-assets: failed to fetch ${url}: ${error.message}`);
    }
  }
  console.log(
    `retain-previous-assets: ${retained} retained, ${alreadyPresent} already in new build, ${failed} failed, ${urls.size} total in previous precache`
  );
}

main().catch((error) => {
  console.warn(`retain-previous-assets: ${error.message}; continuing without retention`);
});
