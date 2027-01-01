import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// Stub the callable wrappers so nothing reaches Firebase.
type ListArgs = { status?: string; limit?: number };
type ListResult = { data: { items: BridgeReviewItem[] } };
type DecideResult = { data: { correctionId: string; status: string } };
const listQueue = vi.fn<(args: ListArgs) => Promise<ListResult>>();
const approve = vi.fn<(args: { correctionId: string }) => Promise<DecideResult>>();
const reject = vi.fn<(args: { correctionId: string }) => Promise<DecideResult>>();
vi.mock('@/lib/bridgeCommands', () => ({
  listBridgeReviewQueue: (args: ListArgs) => listQueue(args),
  approveBridgeCorrection: (args: { correctionId: string }) => approve(args),
  rejectBridgeCorrection: (args: { correctionId: string }) => reject(args),
  undoBridgeCorrection: vi.fn(),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ isReadOnly: false }),
}));

import { BridgeReviewCard } from '../BridgeReviewCard';
import type { BridgeReviewItem } from '@/lib/bridgeCommands';
import type { Category } from '@/types';

const categories: Category[] = [
  {
    id: 'food-groceries', name: 'Groceries', icon: '', color: '', parentId: 'food',
    order: 0, isSystem: true, createdAt: new Date(), updatedAt: new Date(),
  },
  {
    id: 'food-restaurants', name: 'Restaurants', icon: '', color: '', parentId: 'food',
    order: 1, isSystem: true, createdAt: new Date(), updatedAt: new Date(),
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
  listQueue.mockImplementation(({ status }: ListArgs) =>
    Promise.resolve({ data: { items: status === 'stale' ? [] : [item()] } })
  );
  approve.mockResolvedValue({ data: { correctionId: 'c-1', status: 'applied' } });
  reject.mockResolvedValue({ data: { correctionId: 'c-1', status: 'rejected' } });
});

afterEach(() => {
  cleanup();
});

describe('BridgeReviewCard', () => {
  it('lists pending corrections with the resolved category name and proposal', async () => {
    renderCard();
    expect(await screen.findByText(/BRIDGE REVIEW · 1/)).toBeTruthy();
    expect(screen.getByText(/Albert Heijn/)).toBeTruthy();
    expect(screen.getByText('Category: Uncategorized → Groceries')).toBeTruthy();
    expect(screen.getByText(/Counterparty is a supermarket · confidence 90%/)).toBeTruthy();
  });

  it('approves an item through the callable and reloads the queue', async () => {
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(approve).toHaveBeenCalledWith({ correctionId: 'c-1' });
    });
    // Initial load + reload after the decision.
    await waitFor(() => {
      expect(listQueue).toHaveBeenCalledTimes(4);
    });
  });

  it('rejects an item through the callable', async () => {
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    await waitFor(() => {
      expect(reject).toHaveBeenCalledWith({ correctionId: 'c-1' });
    });
  });

  it('shows a reimbursement proposal readably', async () => {
    listQueue.mockImplementation(({ status }: ListArgs) =>
      Promise.resolve({
        data: {
          items:
            status === 'stale'
              ? []
              : [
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
        },
      })
    );
    renderCard();
    expect(await screen.findByText(/Reimbursement: mark as work, pending/)).toBeTruthy();
  });

  it('shows the empty state when nothing is pending', async () => {
    listQueue.mockResolvedValue({ data: { items: [] } });
    renderCard();
    expect(await screen.findByText('No bridge corrections are waiting for review.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('renders stale items distinctly, without action buttons', async () => {
    listQueue.mockImplementation(({ status }: ListArgs) =>
      Promise.resolve({
        data: {
          items:
            status === 'stale'
              ? [item({ correctionId: 's-1', id: 's-1', status: 'stale' })]
              : [],
        },
      })
    );
    renderCard();
    expect(await screen.findByText(/STALE · 1/)).toBeTruthy();
    expect(screen.getByText(/parked instead of applied/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });
});
