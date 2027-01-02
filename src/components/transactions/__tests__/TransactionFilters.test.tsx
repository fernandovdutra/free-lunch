import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';

vi.mock('@/lib/firebase', () => ({ db: {}, auth: {}, functions: {} }));
vi.mock('@/contexts/MonthContext', () => ({
  useMonth: () => ({ setSelectedMonth: vi.fn() }),
}));

import { TransactionFilters } from '../TransactionFilters';
import type { TransactionFilters as Filters } from '@/hooks/useTransactions';

const selectedMonth = new Date(2027, 0, 1);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('TransactionFilters debounced search', () => {
  it('calls the latest onChange prop when the debounce fires after a re-render', () => {
    const firstOnChange = vi.fn<(next: Filters) => void>();
    const secondOnChange = vi.fn<(next: Filters) => void>();

    const { rerender } = render(
      <TransactionFilters
        filters={{}}
        onChange={firstOnChange}
        categories={[]}
        selectedMonth={selectedMonth}
      />
    );

    fireEvent.change(screen.getByLabelText('Search transactions'), {
      target: { value: 'E2E Werklunch' },
    });

    // Simulate parent re-rendering with a new onChange closure (e.g. after
    // opening an edit sheet updates URL searchParams) before the 250ms timer fires.
    rerender(
      <TransactionFilters
        filters={{}}
        onChange={secondOnChange}
        categories={[]}
        selectedMonth={selectedMonth}
      />
    );

    act(() => {
      vi.advanceTimersByTime(250);
    });

    expect(firstOnChange).not.toHaveBeenCalled();
    expect(secondOnChange).toHaveBeenCalledTimes(1);
    expect(secondOnChange).toHaveBeenCalledWith({ searchText: 'E2E Werklunch' });
  });

  it('calls the latest onChange prop when clearing search before the debounce fires', () => {
    const firstOnChange = vi.fn<(next: Filters) => void>();
    const secondOnChange = vi.fn<(next: Filters) => void>();

    const { rerender } = render(
      <TransactionFilters
        filters={{ searchText: 'E2E Werklunch' }}
        onChange={firstOnChange}
        categories={[]}
        selectedMonth={selectedMonth}
      />
    );

    fireEvent.click(screen.getByLabelText('Clear search'));

    rerender(
      <TransactionFilters
        filters={{ searchText: 'E2E Werklunch' }}
        onChange={secondOnChange}
        categories={[]}
        selectedMonth={selectedMonth}
      />
    );

    act(() => {
      vi.advanceTimersByTime(250);
    });

    expect(firstOnChange).not.toHaveBeenCalled();
    expect(secondOnChange).toHaveBeenCalledTimes(1);
    expect(secondOnChange).toHaveBeenCalledWith({});
  });

  it('composes a pending debounced search with a filter toggle made before it fires', () => {
    const onChangeAfterSearch = vi.fn<(next: Filters) => void>();
    const onChangeAfterPill = vi.fn<(next: Filters) => void>();

    const { rerender } = render(
      <TransactionFilters
        filters={{}}
        onChange={onChangeAfterSearch}
        categories={[]}
        selectedMonth={selectedMonth}
      />
    );

    fireEvent.change(screen.getByLabelText('Search transactions'), {
      target: { value: 'E2E Werklunch' },
    });

    fireEvent.click(screen.getByRole('button', { name: /REIMB/i }));
    expect(onChangeAfterSearch).toHaveBeenCalledWith({ reimbursementStatus: 'pending' });

    rerender(
      <TransactionFilters
        filters={{ reimbursementStatus: 'pending' }}
        onChange={onChangeAfterPill}
        categories={[]}
        selectedMonth={selectedMonth}
      />
    );

    act(() => {
      vi.advanceTimersByTime(250);
    });

    expect(onChangeAfterSearch).toHaveBeenCalledTimes(1);
    expect(onChangeAfterPill).toHaveBeenCalledTimes(1);
    expect(onChangeAfterPill).toHaveBeenCalledWith({
      reimbursementStatus: 'pending',
      searchText: 'E2E Werklunch',
    });
  });
});
