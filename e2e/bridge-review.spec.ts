import { test, expect } from '@playwright/test';
import { login } from './fixtures/auth';
import { deleteDoc, fv, getDoc, setDoc, TEST_UID, txnFields } from './fixtures/emulator';

// Bridge review queue: the Settings → Categorization "Bridge review" card
// lists corrections staged in `bridgeCorrections`, and Approve / Reject call
// the real bridgeCommands callables on the Functions emulator. This spec
// stages queue items exactly as importBridgeCorrections writes them
// (expectedUpdatedAt pinned to each transaction's live updateTime), then
// drives the card and asserts the Firestore outcomes:
// - approving the category item rewrites the transaction + writes an audit op
// - approving the reimbursement item writes the reimbursement marking
// - rejecting the note item leaves its transaction untouched
// - the stale item is shown distinctly, with no action buttons

test.use({ viewport: { width: 390, height: 844 } });

const TXN = `users/${TEST_UID}/transactions`;
const QUEUE = `users/${TEST_UID}/bridgeCorrections`;
const OPS = `users/${TEST_UID}/bridgeOperations`;

const CAT_TXN = 'e2e-bridge-cat-txn';
const REIMB_TXN = 'e2e-bridge-reimb-txn';
const REJECT_TXN = 'e2e-bridge-reject-txn';
const STALE_TXN = 'e2e-bridge-stale-txn';

const CAT_ID = 'e2e-bridge-corr-cat';
const REIMB_ID = 'e2e-bridge-corr-reimb';
const REJECT_ID = 'e2e-bridge-corr-reject';
const STALE_ID = 'e2e-bridge-corr-stale';

const CAT_MERCHANT = 'E2E Bridge Kiosk';
const REIMB_MERCHANT = 'E2E Bridge Taxi';
const REJECT_MERCHANT = 'E2E Bridge Boeken';
const STALE_MERCHANT = 'E2E Bridge Bakker';

function dayOfThisMonth(day: number): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), day, 12, 0, 0);
}

const emptyBefore = () =>
  fv.map({
    categoryId: fv.nul(),
    categorySource: fv.str('auto'),
    categoryConfidence: fv.num(0),
    categorization: fv.nul(),
    isSplit: fv.bool(false),
    splits: fv.nul(),
    tags: fv.arr([]),
    note: fv.nul(),
    reimbursement: fv.nul(),
  });

async function stageQueueItem(args: {
  correctionId: string;
  transactionId: string;
  merchant: string;
  amount: number;
  date: Date;
  createdMinutesAfter: number;
  status: 'pending' | 'stale';
  statusReason: string | null;
  expectedUpdatedAt: string;
  proposed: Record<string, ReturnType<typeof fv.str> | ReturnType<typeof fv.map>>;
}) {
  const base = dayOfThisMonth(1).getTime();
  await setDoc(`${QUEUE}/${args.correctionId}`, {
    correctionId: fv.str(args.correctionId),
    transactionId: fv.str(args.transactionId),
    status: fv.str(args.status),
    statusReason: args.statusReason === null ? fv.nul() : fv.str(args.statusReason),
    reason: fv.str('E2E staged correction'),
    confidence: fv.num(0.9),
    createdBy: fv.str('e2e'),
    forSnapshot: fv.str('2026-12-31'),
    sourceFileId: fv.str('e2e-file'),
    sourceFileName: fv.str('corrections-e2e.json'),
    expectedUpdatedAt: fv.str(args.expectedUpdatedAt),
    proposed: fv.map(args.proposed),
    before: emptyBefore(),
    transaction: fv.map({
      date: fv.str(args.date.toISOString()),
      amount: fv.num(args.amount),
      counterparty: fv.str(args.merchant),
      description: fv.str(args.merchant),
      categoryId: fv.nul(),
    }),
    createdAt: fv.ts(new Date(base + args.createdMinutesAfter * 60_000)),
    updatedAt: fv.ts(new Date(base + args.createdMinutesAfter * 60_000)),
  });
}

async function stageAll() {
  const stageTxn = (id: string, merchant: string, amount: number, day: number) =>
    setDoc(
      `${TXN}/${id}`,
      txnFields({
        date: dayOfThisMonth(day),
        description: merchant,
        counterparty: merchant,
        amount,
        categoryId: null,
        reimbursement: null,
      })
    );

  await Promise.all([
    stageTxn(CAT_TXN, CAT_MERCHANT, -12.5, 4),
    stageTxn(REIMB_TXN, REIMB_MERCHANT, -38.4, 5),
    stageTxn(REJECT_TXN, REJECT_MERCHANT, -21, 6),
    stageTxn(STALE_TXN, STALE_MERCHANT, -6.75, 7),
  ]);

  const updateTimeOf = async (id: string) => {
    const doc = await getDoc(`${TXN}/${id}`);
    if (!doc) throw new Error(`staged transaction missing: ${id}`);
    return doc.updateTime;
  };

  await stageQueueItem({
    correctionId: CAT_ID, transactionId: CAT_TXN, merchant: CAT_MERCHANT,
    amount: -12.5, date: dayOfThisMonth(4), createdMinutesAfter: 0,
    status: 'pending', statusReason: null,
    expectedUpdatedAt: await updateTimeOf(CAT_TXN),
    proposed: { setCategoryId: fv.str('food-groceries') },
  });
  await stageQueueItem({
    correctionId: REIMB_ID, transactionId: REIMB_TXN, merchant: REIMB_MERCHANT,
    amount: -38.4, date: dayOfThisMonth(5), createdMinutesAfter: 1,
    status: 'pending', statusReason: null,
    expectedUpdatedAt: await updateTimeOf(REIMB_TXN),
    proposed: {
      setReimbursement: fv.map({
        type: fv.str('work'),
        status: fv.str('pending'),
        linkedTransactionId: fv.nul(),
        note: fv.str('E2E client visit'),
      }),
    },
  });
  await stageQueueItem({
    correctionId: REJECT_ID, transactionId: REJECT_TXN, merchant: REJECT_MERCHANT,
    amount: -21, date: dayOfThisMonth(6), createdMinutesAfter: 2,
    status: 'pending', statusReason: null,
    expectedUpdatedAt: await updateTimeOf(REJECT_TXN),
    proposed: { setNote: fv.str('E2E note that will be rejected') },
  });
  await stageQueueItem({
    correctionId: STALE_ID, transactionId: STALE_TXN, merchant: STALE_MERCHANT,
    amount: -6.75, date: dayOfThisMonth(7), createdMinutesAfter: 3,
    status: 'stale', statusReason: 'stale_updated_at',
    expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
    proposed: { setCategoryId: fv.str('food-groceries') },
  });
}

async function cleanup() {
  await Promise.all([
    ...[CAT_TXN, REIMB_TXN, REJECT_TXN, STALE_TXN].map((id) => deleteDoc(`${TXN}/${id}`)),
    ...[CAT_ID, REIMB_ID, REJECT_ID, STALE_ID].map((id) => deleteDoc(`${QUEUE}/${id}`)),
    ...[CAT_ID, REIMB_ID, REJECT_ID, STALE_ID].map((id) => deleteDoc(`${OPS}/${id}`)),
  ]);
}

test.beforeAll(async () => {
  await stageAll();
});

test.afterAll(async () => {
  await cleanup();
});

test('bridge review card: approve applies, reject leaves data untouched, stale is display-only', async ({ page }) => {
  await login(page);
  await page.goto('/settings/categorization');

  // All three pending items are listed; the stale one sits in its own section.
  await expect(page.getByText('BRIDGE REVIEW · 3')).toBeVisible({ timeout: 20_000 });
  const catItem = page.locator('div.border-t', { hasText: CAT_MERCHANT });
  const reimbItem = page.locator('div.border-t', { hasText: REIMB_MERCHANT });
  const rejectItem = page.locator('div.border-t', { hasText: REJECT_MERCHANT });
  const staleItem = page.locator('div.border-t', { hasText: STALE_MERCHANT });
  await expect(catItem.getByText('Category: Uncategorized → Groceries')).toBeVisible();
  await expect(reimbItem.getByText(/Reimbursement: mark as work, pending/)).toBeVisible();
  await expect(page.getByText('STALE · 1')).toBeVisible();
  await expect(staleItem.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  await expect(staleItem.getByRole('button', { name: 'Reject' })).toHaveCount(0);

  // Approve the category correction -> transaction rewritten + audit record.
  await catItem.getByRole('button', { name: 'Approve' }).click();
  await expect
    .poll(async () => (await getDoc(`${TXN}/${CAT_TXN}`))?.fields.categoryId?.stringValue, {
      timeout: 20_000,
    })
    .toBe('food-groceries');
  const catOp = await getDoc(`${OPS}/${CAT_ID}`);
  expect(catOp?.fields.status?.stringValue).toBe('applied');
  await expect(page.getByText('BRIDGE REVIEW · 2')).toBeVisible({ timeout: 20_000 });

  // Approve the reimbursement correction -> marking written on the transaction.
  await reimbItem.getByRole('button', { name: 'Approve' }).click();
  await expect
    .poll(
      async () =>
        (await getDoc(`${TXN}/${REIMB_TXN}`))?.fields.reimbursement?.mapValue?.fields?.status
          ?.stringValue,
      { timeout: 20_000 }
    )
    .toBe('pending');
  const reimbTxn = await getDoc(`${TXN}/${REIMB_TXN}`);
  expect(
    reimbTxn?.fields.reimbursement?.mapValue?.fields?.type?.stringValue
  ).toBe('work');
  const reimbOp = await getDoc(`${OPS}/${REIMB_ID}`);
  expect(reimbOp?.fields.status?.stringValue).toBe('applied');
  await expect(page.getByText('BRIDGE REVIEW · 1')).toBeVisible({ timeout: 20_000 });

  // Reject the note correction -> queue item rejected, transaction untouched.
  await rejectItem.getByRole('button', { name: 'Reject' }).click();
  await expect
    .poll(async () => (await getDoc(`${QUEUE}/${REJECT_ID}`))?.fields.status?.stringValue, {
      timeout: 20_000,
    })
    .toBe('rejected');
  const rejectTxn = await getDoc(`${TXN}/${REJECT_TXN}`);
  // The staged transaction never had a note; a rejected correction must not
  // have written one (or anything else).
  expect(rejectTxn?.fields.note).toBeUndefined();
  expect(rejectTxn?.fields.categoryId?.nullValue).toBeNull();
  expect(rejectTxn?.fields.reimbursement?.nullValue).toBeNull();
  await expect(page.getByText('BRIDGE REVIEW · 0')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('No bridge corrections are waiting for review.')).toBeVisible();

  await test.info().attach('bridge-review-card', {
    body: await page.screenshot({ fullPage: true }),
    contentType: 'image/png',
  });
});
