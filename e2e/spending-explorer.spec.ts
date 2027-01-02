import { test as base, expect } from '@playwright/test';
import { login, canAuthenticate } from './fixtures/auth';
import {
  STAGED_SPENDING_EXPLORER,
  removeStagedSpendingExplorerData,
  stageSpendingExplorerData,
} from './fixtures/emulator';

const test = base.extend({});

/**
 * Spending Explorer (/expenses): monthly total, category breakdown with
 * budget context, and drill-down through category and subcategory levels.
 * Stages deterministic current-month Food & Drink transactions so tests do
 * not depend on random seed dates landing in the current month.
 */
test.describe('Spending Explorer', () => {
  // Staged transactions are shared by the whole describe: with fullyParallel
  // the hooks would otherwise run per worker and one worker's afterAll could
  // delete the staged rows while another worker's test is still running.
  test.describe.configure({ mode: 'serial' });

  let authAvailable = false;

  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage();
    authAvailable = await canAuthenticate(page);
    await page.close();
    if (authAvailable) await stageSpendingExplorerData();
  });

  test.afterAll(async () => {
    if (authAvailable) await removeStagedSpendingExplorerData();
  });

  test.beforeEach(async ({ page }) => {
    test.skip(!authAvailable, 'Emulator stack not available');
    await login(page);
    await page.goto('/expenses');
    await expect(page.getByText('EXPENSES', { exact: true })).toBeVisible({ timeout: 20000 });
  });

  test('shows the monthly total and category breakdown', async ({ page }) => {
    await expect(page.getByText('BY CATEGORY')).toBeVisible({ timeout: 15000 });
    await expect(page.getByText(/BUDGET €/).first()).toBeVisible({ timeout: 20000 });
    // Staged current-month Food & Drink spending always renders with its
    // rolled-up budget context, even when random seeding creates no food rows.
    const foodRow = page.getByRole('button').filter({ hasText: 'Food & Drink' }).first();
    await expect(foodRow).toBeVisible({ timeout: 30_000 });
    await expect(foodRow).toContainText(/% OF [A-Z]{3}/);
    await expect(foodRow).toContainText(/OF €/, { timeout: 20000 });
    await expect(foodRow).toContainText(/LEFT|OVER/);
  });

  test('drills down into a category', async ({ page }) => {
    const foodRow = page.getByRole('button').filter({ hasText: 'Food & Drink' }).first();
    await expect(foodRow).toBeVisible({ timeout: 30_000 });
    await foodRow.click();
    await expect(page).toHaveURL(/\/expenses\/food$/);
    await expect(page.getByText('BY SUBCATEGORY')).toBeVisible({ timeout: 15000 });

    // Both staged subcategories render with their respective budget states.
    const groceriesRow = page.getByRole('button').filter({ hasText: 'Groceries' }).first();
    await expect(groceriesRow).toBeVisible({ timeout: 20000 });
    await expect(groceriesRow).toContainText(/% OF [A-Z]{3}/);
    await expect(groceriesRow).toContainText(/OF €/, { timeout: 20000 });

    const coffeeRow = page.getByRole('button').filter({ hasText: 'Coffee & Bars' }).first();
    await expect(coffeeRow).toBeVisible();
    await expect(coffeeRow).toContainText(/% OF [A-Z]{3}/);
    await expect(coffeeRow).toContainText('NO BUDGET');
  });

  test('drills down from a subcategory into its staged transactions', async ({ page }) => {
    const foodRow = page.getByRole('button').filter({ hasText: 'Food & Drink' }).first();
    await expect(foodRow).toBeVisible({ timeout: 30_000 });
    await foodRow.click();
    await expect(page).toHaveURL(/\/expenses\/food$/);

    const groceriesRow = page.getByRole('button').filter({ hasText: 'Groceries' }).first();
    await expect(groceriesRow).toBeVisible({ timeout: 20000 });
    await groceriesRow.click();
    await expect(page).toHaveURL(/\/expenses\/food\/food-groceries$/);

    await expect(page.getByText('TRANSACTIONS', { exact: true })).toBeVisible({ timeout: 15000 });
    const stagedRow = page
      .getByRole('button')
      .filter({ hasText: STAGED_SPENDING_EXPLORER.groceriesMerchant })
      .first();
    await expect(stagedRow).toBeVisible({ timeout: 20000 });
    await expect(stagedRow).toContainText('36,40');
  });
});
