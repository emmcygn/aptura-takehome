import { useCallback, useEffect, useRef, useState } from 'react';

/** How long typing in a search box waits before the list asks the server again. */
export const SEARCH_DEBOUNCE_MS = 300;

/** Reads and writes the page's query string. Each app supplies one from its router. */
export type UrlParamsAdapter = {
  read: () => Readonly<Record<string, string | undefined>>;
  /** Replaces (never pushes) the listed keys; `undefined` removes a key. */
  write: (changes: Readonly<Record<string, string | undefined>>) => void;
};

/** A browser-history adapter, for pages outside a router and for tests. */
export const windowUrlParams: UrlParamsAdapter = {
  read: () => Object.fromEntries(new URLSearchParams(window.location.search)),
  write: (changes) => {
    const url = new URL(window.location.href);
    for (const [name, value] of Object.entries(changes)) {
      if (value === undefined || value === '') url.searchParams.delete(name);
      else url.searchParams.set(name, value);
    }
    window.history.replaceState(window.history.state, '', url);
  },
};

export function useDebouncedValue<T>(value: T, delayMs = SEARCH_DEBOUNCE_MS): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}

export type TableParams<Filter extends string> = {
  /** What the search box shows right now. */
  searchText: string;
  /** The search the list should use: trimmed and 300 ms behind the box. */
  search: string | undefined;
  setSearch: (text: string) => void;
  filters: Readonly<Partial<Record<Filter, string>>>;
  setFilter: (name: Filter, value: string | undefined) => void;
  /** Clears the search and every filter. */
  clear: () => void;
};

/**
 * A table's search box and filters, kept in the URL so a refresh, a shared link or the back
 * button shows the same list. `prefix` keeps two tables on one page apart (`q.search`).
 */
export function useTableParams<Filter extends string = never>(
  adapter: UrlParamsAdapter,
  options: { filters?: readonly Filter[]; prefix?: string } = {},
): TableParams<Filter> {
  const { filters: names = [], prefix } = options;
  const param = (name: string) => (prefix ? `${prefix}.${name}` : name);
  const initial = adapter.read();
  const [searchText, setSearchText] = useState(initial[param('search')] ?? '');
  const [filters, setFilters] = useState<Partial<Record<Filter, string>>>(() => {
    const read: Partial<Record<Filter, string>> = {};
    for (const name of names) {
      const value = initial[param(name)];
      if (value) read[name] = value;
    }
    return read;
  });
  const debounced = useDebouncedValue(searchText.trim());
  const search = debounced === '' ? undefined : debounced;

  const adapterRef = useRef(adapter);
  adapterRef.current = adapter;
  const searchParam = param('search');
  const written = useRef(search);
  useEffect(() => {
    if (written.current === search) return;
    written.current = search;
    adapterRef.current.write({ [searchParam]: search });
  }, [search, searchParam]);

  const setFilter = useCallback(
    (name: Filter, value: string | undefined) => {
      const next = value === '' ? undefined : value;
      setFilters((current) => ({ ...current, [name]: next }));
      adapterRef.current.write({ [prefix ? `${prefix}.${name}` : name]: next });
    },
    [prefix],
  );
  const namesKey = names.join(',');
  const clear = useCallback(() => {
    setSearchText('');
    setFilters({});
    const changes: Record<string, undefined> = { [searchParam]: undefined };
    for (const name of namesKey ? namesKey.split(',') : []) {
      changes[prefix ? `${prefix}.${name}` : name] = undefined;
    }
    written.current = undefined;
    adapterRef.current.write(changes);
  }, [namesKey, prefix, searchParam]);

  return { searchText, search, setSearch: setSearchText, filters, setFilter, clear };
}
