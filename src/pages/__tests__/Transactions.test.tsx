import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Category, Transaction } from '@/types';
import type { TransactionFilters as Filters } from '@/hooks/useTransactions';

vi.mock('@/lib/firebase', () => ({ db: {}, auth: {}, functions: {} }));
vi.mock('@/lib/bankingFunctions', () => ({
  recategorizeTransactions: vi.fn(),
  getReimbursementSummaryFn: vi.fn(),
  deserializeTransaction: vi.fn(),
}));
vi.mock('@/lib/categorizationCommands', () => ({
  previewCategorizationChange: vi.fn(),
  applyCategorizationChange: vi.fn(),
  getCategorizationOperation: vi.fn(),
  undoCategorizationOperation: vi.fn(),
  getCategorizationProposalMatches: vi.fn(),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: 'test-user', user: { id: 'test-user' } }),
}));
vi.mock('@/contexts/MonthContext', () => ({
  useMonth: () => ({
    selectedMonth: new Date(2027, 0, 1),
    setSelectedMonth: vi.fn(),
  }),
}));

const pendingTxn: Transaction = {
  id: 'e2e-reimb-pending-exp',
  externalId: null,
  date: new Date('2027-01-10T12:00:00Z'),
  bookingDate: null,
  transactionDate: null,
  description: 'E2E Werklunch',
  bankDescription: null,
  amount: -47.23,
  currency: 'EUR',
  counterparty: 'E2E Werklunch',
  categoryId: 'food-restaurants',
  categoryConfidence: 1,
  categorySource: 'manual',
  isSplit: false,
  splits: null,
  reimbursement: {
    type: 'work',
    amount: 47.23,
    note: 'E2E team lunch',
    status: 'pending',
    linkedTransactionId: null,
    clearedAt: null,
  },
  note: null,
  tags: [],
  bankAccountId: null,
  importedAt: new Date('2027-01-10T12:00:00Z'),
  updatedAt: new Date('2027-01-10T12:00:00Z'),
};

const categoriesFixture: Category[] = [
  {
    id: 'food-restaurants',
    name: 'Restaurants',
    icon: '🍴',
    color: '#C9A227',
    parentId: null,
    order: 0,
    isSystem: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  },
];

const useTransactionMock = vi.hoisted(() =>
  vi.fn<(id: string | null) => { data: Transaction | null | undefined; isFetched: boolean }>()
);

vi.mock('@/hooks/useCategories', () => ({
  useCategories: () => ({ data: categoriesFixture }),
  buildCategoryTree: () => [],
}));

vi.mock('@/hooks/useTransactions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useTransactions')>();
  const noopMutation = () => ({ mutateAsync: vi.fn(), isPending: false });
  return {
    ...actual,
    useInfiniteTransactions: (filters: Filters) => ({
      transactions: actual.applyClientFilters([pendingTxn], filters),
      availableTags: [],
      isLoading: false,
      error: null,
      fetchNextPage: vi.fn(),
      hasNextPage: false,
      isFetchingNextPage: false,
    }),
    useTransaction: (id: string | null) => useTransactionMock(id),
    useCreateTransaction: noopMutation,
    useUpdateTransaction: noopMutation,
    useUpdateTransactionTags: noopMutation,
    useSetTransactionSplit: noopMutation,
    useDeleteTransaction: noopMutation,
  };
});

vi.mock('@/hooks/useReimbursements', () => {
  const noopMutation = () => ({ mutateAsync: vi.fn(), isPending: false });
  return {
    useRecentIncomeTransactions: () => ({ data: [], isLoading: false }),
    useMarkAsReimbursable: noopMutation,
    useClearReimbursement: noopMutation,
    useCorrectClearedReimbursement: noopMutation,
  };
});

// TransactionList uses @tanstack/react-virtual which needs layout measurements
// unavailable in jsdom; render the flat transaction buttons directly so the
// test exercises Transactions + TransactionFilters + TransactionForm + router.
vi.mock('@/components/transactions/TransactionList', () => ({
  TransactionList: ({
    months,
    onRowTap,
  }: {
    months: Array<{ days: Array<{ txns: Transaction[] }> }>;
    onRowTap: (id: string) => void;
  }) => (
    <div>
      {months.flatMap((m) =>
        m.days.flatMap((d) =>
          d.txns.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                onRowTap(t.id);
              }}
            >
              {t.counterparty ?? t.description}
            </button>
          ))
        )
      )}
    </div>
  ),
}));

import { Transactions } from '../Transactions';

let latestLocationSearch = '';
function LocationObserver() {
  const location = useLocation();
  latestLocationSearch = location.search;
  return null;
}

function renderTransactions(initialEntry = '/transactions') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const makeUi = () => (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <LocationObserver />
        <Transactions />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const result = render(makeUi());
  return {
    ...result,
    rerenderSame: () => {
      result.rerender(makeUi());
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  sessionStorage.clear();
  latestLocationSearch = '';
  useTransactionMock.mockReturnValue({ data: undefined, isFetched: false });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Transactions edit sheet stability with debounced search', () => {
  it('preserves ?id= and keeps Mark as reimbursed attached when search debounce fires after row tap', () => {
    renderTransactions();

    // Fill search (starts 250ms debounce) then immediately click the visible row.
    fireEvent.change(screen.getByPlaceholderText(/search description or payee/i), {
      target: { value: 'E2E Werklunch' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'E2E Werklunch' }));

    expect(new URLSearchParams(latestLocationSearch).get('id')).toBe('e2e-reimb-pending-exp');
    const markAsReimbursed = screen.getByText('Mark as reimbursed');
    expect(markAsReimbursed.isConnected).toBe(true);

    // Let the 250ms search debounce fire while the edit sheet is open.
    act(() => {
      vi.advanceTimersByTime(300);
    });

    const params = new URLSearchParams(latestLocationSearch);
    expect(params.get('id')).toBe('e2e-reimb-pending-exp');
    expect(params.get('search')).toBe('E2E Werklunch');
    expect(markAsReimbursed.isConnected).toBe(true);

    // Clicking Mark as reimbursed opens the nested ManualResolveSheet.
    fireEvent.click(markAsReimbursed);
    expect(screen.getByText('RESOLVE · PICK INCOME')).toBeTruthy();
  });

  it('keeps the edit sheet mounted while direct transaction lookup loads after filters exclude the open row', () => {
    renderTransactions();

    // Type a search that will exclude E2E Werklunch, then tap E2E Werklunch before debounce fires.
    fireEvent.change(screen.getByPlaceholderText(/search description or payee/i), {
      target: { value: 'Non matching merchant' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'E2E Werklunch' }));

    const markAsReimbursed = screen.getByText('Mark as reimbursed');
    expect(markAsReimbursed.isConnected).toBe(true);

    // Debounce fires: list filters out E2E Werklunch while useTransaction(editId) is still pending.
    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(new URLSearchParams(latestLocationSearch).get('id')).toBe('e2e-reimb-pending-exp');
    expect(useTransactionMock).toHaveBeenCalledWith('e2e-reimb-pending-exp');
    expect(markAsReimbursed.isConnected).toBe(true);
  });

  it('preserves ?id= when clearing search immediately before tapping a row', () => {
    renderTransactions('/transactions?search=E2E+Werklunch');

    fireEvent.click(screen.getByLabelText('Clear search'));
    fireEvent.click(screen.getByRole('button', { name: 'E2E Werklunch' }));

    const markAsReimbursed = screen.getByText('Mark as reimbursed');
    expect(markAsReimbursed.isConnected).toBe(true);

    act(() => {
      vi.advanceTimersByTime(300);
    });

    const params = new URLSearchParams(latestLocationSearch);
    expect(params.get('id')).toBe('e2e-reimb-pending-exp');
    expect(params.get('search')).toBeNull();
    expect(markAsReimbursed.isConnected).toBe(true);
  });

  it('closes the edit sheet if the direct lookup confirms the transaction no longer exists', () => {
    const { rerenderSame } = renderTransactions();

    fireEvent.change(screen.getByPlaceholderText(/search description or payee/i), {
      target: { value: 'Non matching merchant' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'E2E Werklunch' }));
    expect(screen.getByText('Mark as reimbursed').isConnected).toBe(true);

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.getByText('Mark as reimbursed').isConnected).toBe(true);

    // Direct lookup completes with null (transaction deleted).
    useTransactionMock.mockReturnValue({ data: null, isFetched: true });
    rerenderSame();

    expect(screen.queryByText('Mark as reimbursed')).toBeNull();
  });
});
