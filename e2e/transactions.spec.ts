import { test as base, expect, type Page } from '@playwright/test';
import { login, canAuthenticate } from './fixtures/auth';
import {
  STAGED_TRANSACTION,
  stageTransactionsData,
  removeTransactionsData,
} from './fixtures/emulator';

const test = base.extend({});

// The app is mobile-first and edit sheets animate from the bottom; the
// stable, production-representative way to drive them is an iPhone viewport.
test.use({ viewport: { width: 390, height: 844 } });

async function searchTransactions(page: Page, query: string) {
  await page.getByPlaceholder(/search description or payee/i).fill(query);
  // Wait for the 250ms search debounce to commit ?search= to the URL so the
  // virtualized list finishes filtering and no pending timer races a row click.
  await expect
    .poll(() => new URL(page.url()).searchParams.get('search'), { timeout: 10000 })
    .toBe(query);
}

/**
 * Transactions page (redesigned): filter pills, virtualized month/day list,
 * and the edit sheet opened by tapping a row.
 */
test.describe('Transactions Page', () => {
  // Staged transaction is shared across tests in this describe; run serially so
  // one worker's afterAll cannot delete it while another worker's test runs.
  test.describe.configure({ mode: 'serial' });

  let authAvailable = false;

  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage();
    authAvailable = await canAuthenticate(page);
    await page.close();
    if (authAvailable) await stageTransactionsData();
  });

  test.afterAll(async () => {
    if (authAvailable) await removeTransactionsData();
  });

  test.beforeEach(async ({ page }) => {
    test.skip(!authAvailable, 'Emulator stack not available');
    await login(page);
    await page.goto('/transactions');
    // Month summary header renders once transactions load, e.g. "€ 1.981,09 · 44 TXN".
    await expect(page.getByText(/· \d+ TXN/).first()).toBeVisible({ timeout: 20000 });
  });

  test('shows the filter pills', async ({ page }) => {
    await expect(page.getByText(/UNCAT/).first()).toBeVisible();
    await expect(page.getByText(/REIMB/).first()).toBeVisible();
    await expect(page.getByText(/ALL CATS/).first()).toBeVisible();
  });

  test('renders transaction rows grouped by day', async ({ page }) => {
    // Day headers look like "SAT · JUL 18"; at least one must be present alongside
    // a visible transaction row regardless of random seed ordering at the top.
    await expect(page.getByText(/^[A-Z]{3} · [A-Z]{3} \d{1,2}$/).first()).toBeVisible();
    const initialRow = page
      .getByRole('button')
      .filter({ hasText: /^\d{2}:\d{2}/ })
      .filter({ hasText: /€/ })
      .first();
    await expect(initialRow).toBeVisible();

    // The list is virtualized, so locate the staged groceries row via search
    // instead of assuming a seeded GROCERIES row lands in the initial viewport.
    await searchTransactions(page, STAGED_TRANSACTION.merchant);
    await expect(page.getByText(/^[A-Z]{3} · [A-Z]{3} \d{1,2}$/).first()).toBeVisible({
      timeout: 15000,
    });
    const stagedRow = page
      .getByRole('button')
      .filter({ hasText: STAGED_TRANSACTION.merchant })
      .filter({ hasText: 'GROCERIES' })
      .first();
    await expect(stagedRow).toBeVisible({ timeout: 15000 });
    await expect(stagedRow).toContainText('23,45');
  });

  test('opens the edit sheet when tapping a row and closes it again', async ({ page }) => {
    await searchTransactions(page, STAGED_TRANSACTION.merchant);
    const stagedRow = page
      .getByRole('button')
      .filter({ hasText: STAGED_TRANSACTION.merchant })
      .filter({ hasText: 'GROCERIES' })
      .first();
    await expect(stagedRow).toBeVisible({ timeout: 15000 });
    await stagedRow.click();

    // Edit sheet sections.
    const editSheet = page.getByRole('dialog');
    await expect(editSheet.getByText('CATEGORY', { exact: true })).toBeVisible({ timeout: 10000 });
    await expect(editSheet.getByText('FLAGS', { exact: true })).toBeVisible();
    await expect(editSheet.getByText('NOTE', { exact: true })).toBeVisible();
    await expect(editSheet.getByText(STAGED_TRANSACTION.merchant)).toBeVisible();

    // Close with Escape — the ✕ button can be mid-animation and unstable.
    await page.keyboard.press('Escape');
    await expect(page.getByText('FLAGS', { exact: true })).not.toBeVisible();
  });

  test('filters by category to bring groceries rows into the virtualized viewport', async ({
    page,
  }) => {
    await page.getByRole('button', { name: /ALL CATS/i }).click();

    const categorySheet = page.getByRole('dialog');
    await expect(categorySheet.getByText('FILTER · CATEGORY')).toBeVisible({ timeout: 10000 });
    await categorySheet.getByRole('button', { name: 'Groceries', exact: true }).click();

    await expect
      .poll(() => new URL(page.url()).searchParams.get('category'), { timeout: 10000 })
      .toBe('food-groceries');
    await expect(page.getByRole('button', { name: /◱ GROCERIES/ })).toBeVisible();

    // Filtering by category moves groceries rows to the top of the virtualized
    // list even when newer non-groceries rows crowd the unfiltered viewport.
    const groceriesRow = page
      .getByRole('button')
      .filter({ hasText: /^\d{2}:\d{2}/ })
      .filter({ hasText: 'GROCERIES' })
      .filter({ hasText: /€/ })
      .first();
    await expect(groceriesRow).toBeVisible({ timeout: 15000 });
  });
});
