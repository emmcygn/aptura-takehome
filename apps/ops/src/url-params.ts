import type { UrlParamsAdapter } from '@aptura/ui';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useMemo } from 'react';

/**
 * The router-backed query string for `useTableParams`, so a table's search and filters survive a
 * refresh and the back button, and the router keeps its own location in step.
 */
export function useUrlParams(): UrlParamsAdapter {
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  const navigate = useNavigate();
  return useMemo(
    () => ({
      read: () =>
        Object.fromEntries(
          Object.entries(search).map(([key, value]) => [
            key,
            typeof value === 'string' ? value : undefined,
          ]),
        ),
      write: (changes) => {
        void navigate({
          to: '.',
          replace: true,
          search: (previous: Record<string, unknown>) => {
            const next: Record<string, unknown> = { ...previous };
            for (const [key, value] of Object.entries(changes)) {
              if (value === undefined || value === '') delete next[key];
              else next[key] = value;
            }
            return next;
          },
        } as never);
      },
    }),
    [search, navigate],
  );
}
