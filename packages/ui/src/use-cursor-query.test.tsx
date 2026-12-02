import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { formatShowing, useCursorQuery, type CursorPage } from './use-cursor-query.js';
import { useTableParams, type UrlParamsAdapter } from './use-table-params.js';

type Item = { id: string };
const items = (...ids: string[]) => ids.map((id) => ({ id }));

function server(pages: Record<string, CursorPage<Item>>) {
  return vi.fn((cursor: string | undefined) => Promise.resolve(pages[cursor ?? 'first']!));
}

describe('useCursorQuery', () => {
  it('loads more pages, keeps their order and drops rows it has already shown', async () => {
    const fetchPage = server({
      first: { items: items('a', 'b'), nextCursor: 'c1', total: { count: 4, exact: true } },
      c1: { items: items('b', 'c', 'd'), nextCursor: null },
    });
    const { result } = renderHook(() =>
      useCursorQuery({ key: ['x'], fetchPage, getId: (item) => item.id }),
    );
    expect(result.current.status).toBe('loading');
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.items.map(({ id }) => id)).toEqual(['a', 'b']);
    expect(result.current.hasMore).toBe(true);
    act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.items).toHaveLength(4));
    expect(result.current.items.map(({ id }) => id)).toEqual(['a', 'b', 'c', 'd']);
    expect(result.current.hasMore).toBe(false);
    expect(result.current.total).toEqual({ count: 4, exact: true });
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it('starts again from the first page when the key changes, ignoring late answers', async () => {
    let resolveOld: (page: CursorPage<Item>) => void = () => undefined;
    const fetchPage = vi.fn((_cursor: string | undefined, _signal: AbortSignal, search?: string) =>
      search === 'old'
        ? new Promise<CursorPage<Item>>((resolve) => (resolveOld = resolve))
        : Promise.resolve({ items: items('new'), nextCursor: null }),
    );
    const { result, rerender } = renderHook(
      ({ search }) =>
        useCursorQuery({
          key: [search],
          fetchPage: (cursor, signal) => fetchPage(cursor, signal, search),
          getId: (item) => item.id,
        }),
      { initialProps: { search: 'old' } },
    );
    rerender({ search: 'fresh' });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    resolveOld({ items: items('stale'), nextCursor: null });
    await Promise.resolve();
    expect(result.current.items.map(({ id }) => id)).toEqual(['new']);
    expect(fetchPage.mock.calls[0]?.[1].aborted).toBe(true);
  });

  it('shows an error for the first page, and keeps rows when "load more" fails', async () => {
    const failing = vi.fn(() => Promise.reject(new Error('down')));
    const first = renderHook(() =>
      useCursorQuery({ key: ['e'], fetchPage: failing, getId: (item: Item) => item.id }),
    );
    await waitFor(() => expect(first.result.current.status).toBe('error'));

    const fetchPage = vi.fn((cursor: string | undefined) =>
      cursor === undefined
        ? Promise.resolve({ items: items('a'), nextCursor: 'next' })
        : Promise.reject(new Error('down')),
    );
    const { result } = renderHook(() =>
      useCursorQuery({ key: ['m'], fetchPage, getId: (item: Item) => item.id }),
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.moreError).toBeInstanceOf(Error));
    expect(result.current.items).toHaveLength(1);
    expect(result.current.status).toBe('ready');
  });

  it('starts again for a new owner even with the same key', async () => {
    const fetchPage = vi.fn(() => Promise.resolve({ items: items('a'), nextCursor: null }));
    const { result, rerender } = renderHook(
      ({ owner }) =>
        useCursorQuery({ key: ['k'], owner, fetchPage, getId: (item: Item) => item.id }),
      { initialProps: { owner: {} } },
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    rerender({ owner: {} });
    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(2));
  });
});

describe('formatShowing', () => {
  it('says how many rows are shown out of how many', () => {
    expect(formatShowing(50, { count: 1234, exact: true })).toBe('Showing 50 of 1,234');
    expect(formatShowing(50, { count: 10_000, exact: false })).toBe('Showing 50 of 10,000+');
    expect(formatShowing(3, null)).toBe('Showing 3');
  });
});

describe('useTableParams', () => {
  function adapter(initial: Record<string, string>) {
    const url = { ...initial } as Record<string, string | undefined>;
    const write = vi.fn((changes: Record<string, string | undefined>) =>
      Object.assign(url, changes),
    );
    const value: UrlParamsAdapter = { read: () => url, write };
    return { value, url, write };
  }

  it('reads the URL, waits 300 ms after typing, then writes the search back', async () => {
    vi.useFakeTimers();
    try {
      const url = adapter({ 'p.search': 'ada', 'p.status': 'new' });
      const { result } = renderHook(() =>
        useTableParams(url.value, { filters: ['status'], prefix: 'p' }),
      );
      expect(result.current.search).toBe('ada');
      expect(result.current.filters).toEqual({ status: 'new' });
      act(() => result.current.setSearch('grace '));
      act(() => vi.advanceTimersByTime(299));
      expect(result.current.search).toBe('ada');
      act(() => vi.advanceTimersByTime(1));
      expect(result.current.search).toBe('grace');
      expect(url.url['p.search']).toBe('grace');
      act(() => result.current.setFilter('status', undefined));
      expect(url.url['p.status']).toBeUndefined();
      act(() => result.current.clear());
      expect(result.current.searchText).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });
});
