import { useCallback, useEffect, useReducer, useRef } from 'react';

/** What a paged list procedure returns. Matches `toPage` and `cappedCount` in the API. */
export type CursorPage<Item> = {
  items: readonly Item[];
  nextCursor: string | null;
  /** Usually sent with the first page only. `exact: false` means "at least this many". */
  total?: CursorTotal | null;
};

export type CursorTotal = { count: number; exact: boolean };

export type CursorQuery<Item> = {
  /** Every row loaded so far, in server order, without duplicates. */
  items: readonly Item[];
  total: CursorTotal | null;
  /** `loading` while the first page (or a reload) is on its way. */
  status: 'loading' | 'ready' | 'error';
  error: unknown;
  hasMore: boolean;
  loadingMore: boolean;
  /** The error from the last "load more", which keeps the rows already shown. */
  moreError: unknown;
  loadMore: () => void;
  /** Reads the first page again. Rows stay on screen until it arrives. */
  reload: () => void;
};

export type UseCursorQueryOptions<Item> = {
  /**
   * Everything the list depends on (filters, search, the signed-in account). A new key starts
   * again from the first page; the old requests are aborted.
   */
  key: readonly unknown[];
  fetchPage: (cursor: string | undefined, signal: AbortSignal) => Promise<CursorPage<Item>>;
  getId: (item: Item) => string;
  /**
   * Compared by identity, not by value: when it changes the list starts again. Pass the
   * signed-in account's API scope, so a new session never sees the last one's rows.
   */
  owner?: object;
  enabled?: boolean;
};

const ownerIds = new WeakMap<object, number>();
let nextOwnerId = 1;
function ownerId(owner: object | undefined) {
  if (owner === undefined) return 0;
  let id = ownerIds.get(owner);
  if (id === undefined) {
    id = nextOwnerId++;
    ownerIds.set(owner, id);
  }
  return id;
}

type State<Item> = {
  key: string;
  items: Item[];
  total: CursorTotal | null;
  nextCursor: string | null;
  status: 'loading' | 'ready' | 'error';
  error: unknown;
  loadingMore: boolean;
  moreError: unknown;
};

type Action<Item> =
  | { type: 'start'; key: string; keepRows: boolean }
  | { type: 'first'; key: string; page: CursorPage<Item>; getId: (item: Item) => string }
  | { type: 'fail'; key: string; error: unknown }
  | { type: 'more'; key: string }
  | { type: 'next'; key: string; page: CursorPage<Item>; getId: (item: Item) => string }
  | { type: 'moreFail'; key: string; error: unknown };

function initial<Item>(key: string): State<Item> {
  return {
    key,
    items: [],
    total: null,
    nextCursor: null,
    status: 'loading',
    error: null,
    loadingMore: false,
    moreError: null,
  };
}

function appendUnique<Item>(
  current: readonly Item[],
  incoming: readonly Item[],
  getId: (item: Item) => string,
) {
  const seen = new Set(current.map(getId));
  const added = incoming.filter((item) => {
    const id = getId(item);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return [...current, ...added];
}

function reducer<Item>(state: State<Item>, action: Action<Item>): State<Item> {
  if (action.type === 'start') {
    if (action.keepRows && action.key === state.key) {
      return { ...state, status: 'loading', error: null, moreError: null, loadingMore: false };
    }
    return initial(action.key);
  }
  // A late answer for a list the page has moved on from.
  if (action.key !== state.key) return state;
  switch (action.type) {
    case 'first':
      return {
        ...state,
        items: appendUnique([], action.page.items, action.getId),
        total: action.page.total ?? null,
        nextCursor: action.page.nextCursor,
        status: 'ready',
        error: null,
      };
    case 'fail':
      return { ...state, status: 'error', error: action.error };
    case 'more':
      return { ...state, loadingMore: true, moreError: null };
    case 'next':
      return {
        ...state,
        items: appendUnique(state.items, action.page.items, action.getId),
        total: action.page.total ?? state.total,
        nextCursor: action.page.nextCursor,
        loadingMore: false,
      };
    case 'moreFail':
      return { ...state, loadingMore: false, moreError: action.error };
  }
}

function isAbort(error: unknown) {
  return error instanceof Error && error.name === 'AbortError';
}

/**
 * Loads a server-paged list one page at a time ("Load more"). The server picks the order and the
 * page size; this hook only keeps the pages together, drops rows it has already shown, and starts
 * again when `key` changes.
 */
export function useCursorQuery<Item>({
  key,
  fetchPage,
  getId,
  owner,
  enabled = true,
}: UseCursorQueryOptions<Item>): CursorQuery<Item> {
  const keyText = JSON.stringify([ownerId(owner), key]);
  const [state, dispatch] = useReducer(reducer<Item>, keyText, initial<Item>);
  const fetchRef = useRef(fetchPage);
  const getIdRef = useRef(getId);
  fetchRef.current = fetchPage;
  getIdRef.current = getId;
  const firstAbort = useRef<AbortController | null>(null);
  const moreAbort = useRef<AbortController | null>(null);
  const [reloads, bumpReloads] = useReducer((n: number) => n + 1, 0);
  const lastKey = useRef(keyText);

  useEffect(() => {
    if (!enabled) return;
    const keepRows = lastKey.current === keyText;
    lastKey.current = keyText;
    moreAbort.current?.abort();
    const controller = new AbortController();
    firstAbort.current = controller;
    dispatch({ type: 'start', key: keyText, keepRows });
    fetchRef.current(undefined, controller.signal).then(
      (page) => {
        if (!controller.signal.aborted) {
          dispatch({ type: 'first', key: keyText, page, getId: getIdRef.current });
        }
      },
      (error: unknown) => {
        if (!controller.signal.aborted && !isAbort(error)) {
          dispatch({ type: 'fail', key: keyText, error });
        }
      },
    );
    return () => controller.abort();
  }, [keyText, enabled, reloads]);

  useEffect(() => () => moreAbort.current?.abort(), []);

  const { nextCursor, loadingMore, status } = state;
  const loadMore = useCallback(() => {
    if (nextCursor === null || loadingMore || status !== 'ready') return;
    const controller = new AbortController();
    moreAbort.current = controller;
    dispatch({ type: 'more', key: keyText });
    fetchRef.current(nextCursor, controller.signal).then(
      (page) => {
        if (!controller.signal.aborted) {
          dispatch({ type: 'next', key: keyText, page, getId: getIdRef.current });
        }
      },
      (error: unknown) => {
        if (!controller.signal.aborted && !isAbort(error)) {
          dispatch({ type: 'moreFail', key: keyText, error });
        }
      },
    );
  }, [keyText, nextCursor, loadingMore, status]);

  const sameKey = state.key === keyText;
  return {
    items: sameKey ? state.items : [],
    total: sameKey ? state.total : null,
    status: sameKey ? state.status : 'loading',
    error: state.error,
    hasMore: sameKey && state.nextCursor !== null,
    loadingMore: sameKey && state.loadingMore,
    moreError: state.moreError,
    loadMore,
    reload: bumpReloads,
  };
}

/** "Showing 50 of 1,234", or "of 10,000+" when the server stopped counting. */
export function formatShowing(shown: number, total: CursorTotal | null | undefined): string {
  const n = new Intl.NumberFormat('en-GB');
  if (!total) return `Showing ${n.format(shown)}`;
  const of = total.exact ? n.format(Math.max(total.count, shown)) : `${n.format(total.count)}+`;
  return `Showing ${n.format(shown)} of ${of}`;
}
