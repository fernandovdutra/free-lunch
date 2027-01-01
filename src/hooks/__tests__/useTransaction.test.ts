import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';

// The module transitively imports the Firebase client (initializes Auth/Firestore
// at load) — stub it, per project convention.
vi.mock('@/lib/firebase', () => ({ db: {}, auth: {}, functions: {} }));
vi.mock('@/lib/bankingFunctions', () => ({ recategorizeTransactions: vi.fn() }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'user-1' }) }));

const getDocMock = vi.hoisted(() => vi.fn<(ref: unknown) => Promise<unknown>>());
vi.mock('firebase/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('firebase/firestore')>();
  return {
    ...actual,
    doc: (_db: unknown, ...segments: string[]) => ({ path: segments.join('/') }),
    getDoc: (ref: unknown) => getDocMock(ref),
  };
});

import { useTransaction } from '../useTransactions';

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return createElement(QueryClientProvider, { client: queryClient }, children);
}

function fakeSnap(data: Record<string, unknown> | null, id = 'txn-9') {
  return {
    id,
    exists: () => data !== null,
    data: () => data ?? undefined,
  };
}

describe('useTransaction', () => {
  beforeEach(() => {
    getDocMock.mockReset();
  });

  it('fetches the document directly and returns the transformed transaction', async () => {
    getDocMock.mockResolvedValue(
      fakeSnap({
        date: '2026-04-03T00:00:00.000Z',
        description: 'E2E Kiosk',
        amount: -4.5,
        categoryId: 'food-coffee',
        categorySource: 'learned',
      })
    );

    const { result } = renderHook(() => useTransaction('txn-9'), { wrapper });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(getDocMock).toHaveBeenCalledTimes(1);
    expect(getDocMock).toHaveBeenCalledWith({ path: 'users/user-1/transactions/txn-9' });
    expect(result.current.data).toMatchObject({
      id: 'txn-9',
      description: 'E2E Kiosk',
      amount: -4.5,
      categoryId: 'food-coffee',
      categorySource: 'learned',
    });
    expect(result.current.data?.date).toEqual(new Date('2026-04-03T00:00:00.000Z'));
  });

  it('returns null when the document does not exist', async () => {
    getDocMock.mockResolvedValue(fakeSnap(null));

    const { result } = renderHook(() => useTransaction('missing-id'), { wrapper });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(result.current.data).toBeNull();
  });

  it('does not fetch when id is null', () => {
    const { result } = renderHook(() => useTransaction(null), { wrapper });

    expect(result.current.fetchStatus).toBe('idle');
    expect(result.current.data).toBeUndefined();
    expect(getDocMock).not.toHaveBeenCalled();
  });
});
