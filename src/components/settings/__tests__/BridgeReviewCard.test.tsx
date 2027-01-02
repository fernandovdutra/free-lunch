import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// Stub the callable wrappers so nothing reaches Firebase.
type ListArgs = { status?: string; limit?: number };
type ListResult = { data: { items: BridgeReviewItem[] } };
type DecideResult = { data: { correctionId: string; status: string } };
type UndoResult = { data: { correctionId: string; status: string; conflict?: boolean } };
const listQueue = vi.fn<(args: ListArgs) => Promise<ListResult>>();
const approve = vi.fn<(args: { correctionId: string }) => Promise<DecideResult>>();
const reject = vi.fn<(args: { correctionId: string }) => Promise<DecideResult>>();
const undo = vi.fn<(args: { correctionId: string }) => Promise<UndoResult>>();
vi.mock('@/lib/bridgeCommands', () => ({
  listBridgeReviewQueue: (args: ListArgs) => listQueue(args),
  approveBridgeCorrection: (args: { correctionId: string }) => approve(args),
  rejectBridgeCorrection: (args: { correctionId: string }) => reject(args),
  undoBridgeCorrection: (args: { correctionId: string }) => undo(args),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ isReadOnly: false }),
}));

import { BridgeReviewCard } from '../BridgeReviewCard';
import type { BridgeReviewItem } from '@/lib/bridgeCommands';
import type { Category } from '@/types';

const categories: Category[] = [
  {
    id: 'food-groceries',
    name: 'Groceries',
    icon: '',
    color: '',
    parentId: 'food',
    order: 0,
    isSystem: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  },
  {
    id: 'food-restaurants',
    name: 'Restaurants',
    icon: '',
    color: '',
    parentId: 'food',
    order: 1,
    isSystem: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  },
];

function item(over: Partial<BridgeReviewItem> = {}): BridgeReviewItem {
  return {
    id: 'c-1',
    correctionId: 'c-1',
    transactionId: 't1',
    status: 'pending',
    statusReason: null,
    reason: 'Counterparty is a supermarket',
    confidence: 0.9,
    createdBy: 'external-ai-review',
    forSnapshot: '2026-12-31',
    proposed: { setCategoryId: 'food-groceries' },
    transaction: {
      date: '2026-12-30T10:00:00.000Z',
      amount: -55.5,
      counterparty: 'Albert Heijn',
      description: 'Albert Heijn',
      categoryId: null,
    },
    ...over,
  };
}

function mockStatuses(byStatus: Partial<Record<string, BridgeReviewItem[]>>) {
  listQueue.mockImplementation(({ status }: ListArgs) =>
    Promise.resolve({ data: { items: byStatus[status ?? 'pending'] ?? [] } })
  );
}

function renderCard() {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <BridgeReviewCard categories={categories} />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockStatuses({ pending: [item()] });
  approve.mockResolvedValue({ data: { correctionId: 'c-1', status: 'applied' } });
  reject.mockResolvedValue({ data: { correctionId: 'c-1', status: 'rejected' } });
  undo.mockResolvedValue({ data: { correctionId: 'a-1', status: 'undone', conflict: false } });
});

afterEach(() => {
  cleanup();
});

describe('BridgeReviewCard', () => {
  it('lists pending corrections with the resolved category name, proposal, and accurate auto-apply copy', async () => {
    renderCard();
    expect(await screen.findByText(/BRIDGE REVIEW · 1/)).toBeTruthy();
    expect(screen.getByText(/Albert Heijn/)).toBeTruthy();
    expect(screen.getByText('Category: Uncategorized → Groceries')).toBeTruthy();
    expect(screen.getByText(/Counterparty is a supermarket · confidence 90%/)).toBeTruthy();
    expect(screen.getByText(/approved in chat are applied automatically/i)).toBeTruthy();
    expect(screen.queryByText(/Nothing is applied until you approve it here/i)).toBeNull();
  });

  it('formats transaction dates on the Europe/Amsterdam calendar instead of slicing UTC', async () => {
    mockStatuses({
      pending: [
        item({
          correctionId: 'cet-1',
          id: 'cet-1',
          transaction: {
            date: '2026-12-30T23:30:00.000Z',
            amount: -12,
            counterparty: 'Night Shop',
            description: 'Night Shop',
            categoryId: null,
          },
        }),
        item({
          correctionId: 'cest-1',
          id: 'cest-1',
          transaction: {
            date: '2026-06-30T22:30:00.000Z',
            amount: -8,
            counterparty: 'Summer Cafe',
            description: 'Summer Cafe',
            categoryId: null,
          },
        }),
      ],
    });
    renderCard();
    expect(await screen.findByText('2026-12-31')).toBeTruthy();
    expect(screen.getByText('2026-07-01')).toBeTruthy();
    expect(screen.queryByText('2026-12-30')).toBeNull();
    expect(screen.queryByText('2026-06-30')).toBeNull();
  });

  it('approves an item through the callable and reloads the queue', async () => {
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(approve).toHaveBeenCalledWith({ correctionId: 'c-1' });
    });
    // Initial load (4 statuses) + reload after the decision (4 statuses).
    await waitFor(() => {
      expect(listQueue).toHaveBeenCalledTimes(8);
    });
  });

  it('reloads the queue and preserves the error alert when an approval fails', async () => {
    let failedOnce = false;
    listQueue.mockImplementation(({ status }: ListArgs) => {
      if (!failedOnce) {
        return Promise.resolve({ data: { items: status === 'pending' ? [item()] : [] } });
      }
      if (status === 'failed') {
        return Promise.resolve({
          data: {
            items: [item({ status: 'failed', statusReason: 'Category no longer exists' })],
          },
        });
      }
      return Promise.resolve({ data: { items: [] } });
    });
    approve.mockImplementationOnce(() => {
      failedOnce = true;
      return Promise.reject(new Error('Category no longer exists'));
    });

    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));

    expect((await screen.findByRole('alert')).textContent).toContain('Category no longer exists');
    expect(await screen.findByText(/BRIDGE REVIEW · 0/)).toBeTruthy();
    expect(await screen.findByText(/FAILED · 1/)).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Category no longer exists');
  });

  it('rejects an item through the callable', async () => {
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    await waitFor(() => {
      expect(reject).toHaveBeenCalledWith({ correctionId: 'c-1' });
    });
  });

  it('shows a reimbursement proposal readably', async () => {
    mockStatuses({
      pending: [
        item({
          correctionId: 'r-1',
          id: 'r-1',
          proposed: {
            setReimbursement: {
              type: 'work',
              status: 'pending',
              amount: 55.5,
              linkedTransactionId: null,
              note: null,
            },
          },
        }),
      ],
    });
    renderCard();
    expect(await screen.findByText(/Reimbursement: mark as work, pending/)).toBeTruthy();
  });

  it('shows the empty state when nothing is pending', async () => {
    mockStatuses({});
    renderCard();
    expect(await screen.findByText('No bridge corrections are waiting for review.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('collapses stale items by default and lets the user expand and dismiss them', async () => {
    mockStatuses({
      stale: [item({ correctionId: 's-1', id: 's-1', status: 'stale' })],
    });
    renderCard();

    const toggle = await screen.findByRole('button', { name: /STALE · 1/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText(/Albert Heijn/)).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(/parked instead of applied/)).toBeTruthy();
    expect(screen.getByText(/Albert Heijn/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => {
      expect(reject).toHaveBeenCalledWith({ correctionId: 's-1' });
    });
  });

  it('shows applied history with chat provenance and wires undo (including conflicts)', async () => {
    mockStatuses({
      applied: [
        item({
          correctionId: 'a-1',
          id: 'a-1',
          status: 'applied',
          approval: {
            approvedBy: 'Fernando',
            approvedVia: 'chat',
            approvedAt: '2026-12-30T23:30:00.000Z',
          },
        }),
      ],
    });
    renderCard();

    const toggle = await screen.findByRole('button', { name: /APPLIED · 1/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();

    fireEvent.click(toggle);
    expect(screen.getByText('Auto-applied via chat by Fernando on 2026-12-31')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(undo).toHaveBeenCalledWith({ correctionId: 'a-1' });
    });
    expect(await screen.findByText('Correction undone and previous values restored.')).toBeTruthy();

    // Conflict path: transaction was edited after applying.
    undo.mockResolvedValueOnce({
      data: { correctionId: 'a-1', status: 'applied', conflict: true },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(
      await screen.findByText(
        'Could not undo: this transaction was edited after the correction was applied.'
      )
    ).toBeTruthy();
  });

  it('shows failed history collapsed by default with its failure reason when expanded', async () => {
    mockStatuses({
      failed: [
        item({
          correctionId: 'f-1',
          id: 'f-1',
          status: 'failed',
          statusReason: 'Split amounts do not match transaction amount',
        }),
      ],
    });
    renderCard();

    const toggle = await screen.findByRole('button', { name: /FAILED · 1/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText(/Split amounts do not match/)).toBeNull();

    fireEvent.click(toggle);
    expect(screen.getByText('Failed: Split amounts do not match transaction amount')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });
});
