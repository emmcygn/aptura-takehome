import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { cursorTableProps } from './cursor-table.js';
import { DataTable } from './data-table.js';
import { FilterChips, TableToolbar } from './table-toolbar.js';
import { expectAccessible } from './test/axe.js';
import { UiProvider } from './ui-provider.js';
import { useCursorQuery, type CursorPage } from './use-cursor-query.js';
import { useTableParams, type UrlParamsAdapter } from './use-table-params.js';

type Person = { id: string; name: string; status: 'new' | 'replied' };

/** A made-up server: 120 people, 50 per page, name search and a status filter. */
const everyone: Person[] = Array.from({ length: 120 }, (_, n) => ({
  id: String(n).padStart(3, '0'),
  name: `Person ${n}`,
  status: n % 3 === 0 ? 'replied' : 'new',
}));

function serve(
  input: { search?: string | undefined; status?: string | undefined },
  cursor?: string,
): CursorPage<Person> {
  const matching = everyone.filter(
    (person) =>
      (!input.search || person.name.includes(input.search)) &&
      (!input.status || person.status === input.status),
  );
  const start = cursor === undefined ? 0 : Number(cursor);
  const items = matching.slice(start, start + 50);
  return {
    items,
    nextCursor: start + 50 < matching.length ? String(start + 50) : null,
    total: cursor === undefined ? { count: matching.length, exact: true } : null,
  };
}

function People({
  url,
  fetch,
}: {
  url: UrlParamsAdapter;
  fetch: (input: object, cursor?: string) => Promise<CursorPage<Person>>;
}) {
  const params = useTableParams(url, { filters: ['status'] });
  const list = useCursorQuery<Person>({
    key: [params.search, params.filters.status],
    getId: (person) => person.id,
    fetchPage: (cursor) => fetch({ search: params.search, status: params.filters.status }, cursor),
  });
  return (
    <>
      <TableToolbar
        search={{ label: 'Search by name', value: params.searchText, onChange: params.setSearch }}
        filters={
          <FilterChips
            label="Status"
            options={[
              { value: 'new', label: 'New' },
              { value: 'replied', label: 'Replied' },
            ]}
            value={params.filters.status}
            onChange={(value) => params.setFilter('status', value)}
          />
        }
      />
      <DataTable
        label="People"
        {...cursorTableProps(list, () => 'Could not load people.')}
        empty={{ title: 'Nobody matches.' }}
        getRowId={(person) => person.id}
        getRowLabel={(person) => person.name}
        columns={[
          { id: 'name', header: 'Name', cell: (person) => person.name },
          { id: 'status', header: 'Status', cell: (person) => person.status },
        ]}
      />
    </>
  );
}

function setup(initial: Record<string, string> = {}) {
  const url: Record<string, string | undefined> = { ...initial };
  const adapter: UrlParamsAdapter = {
    read: () => url,
    write: (changes) => Object.assign(url, changes),
  };
  const fetch = vi.fn((input: object, cursor?: string) =>
    Promise.resolve(serve(input as Parameters<typeof serve>[0], cursor)),
  );
  function Host() {
    const [adapterState] = useState(adapter);
    return (
      <UiProvider density="compact">
        <People url={adapterState} fetch={fetch} />
      </UiProvider>
    );
  }
  render(<Host />);
  return { url, fetch };
}

describe('a server-paged table', () => {
  it('shows the first page, how many there are, and loads more on request', async () => {
    const { fetch } = setup();
    expect(await screen.findByRole('rowheader', { name: 'Person 0' })).toBeVisible();
    const footer = screen.getByRole('navigation', { name: 'More people' });
    expect(within(footer).getByText('Showing 50 of 120')).toBeVisible();
    await userEvent.click(within(footer).getByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('rowheader', { name: 'Person 99' })).toBeVisible();
    expect(within(footer).getByText('Showing 100 of 120')).toBeVisible();
    await userEvent.click(within(footer).getByRole('button', { name: 'Load more' }));
    await screen.findByRole('rowheader', { name: 'Person 119' });
    expect(within(footer).queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(3);
    await expectAccessible();
  });

  it('searches on the server after typing stops, and keeps it in the URL', async () => {
    const { url, fetch } = setup();
    await screen.findByRole('rowheader', { name: 'Person 0' });
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search by name' }), 'Person 11');
    await waitFor(() => expect(screen.getByText('Showing 11 of 11')).toBeVisible());
    expect(url.search).toBe('Person 11');
    // One request for the first page, one once typing stopped: not one per key.
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('filters with chips, starting from the URL, and says when nothing matches', async () => {
    const { url } = setup({ status: 'replied', search: 'Person 1' });
    expect(await screen.findByRole('rowheader', { name: 'Person 12' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Replied' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('rowheader', { name: 'Person 10' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(await screen.findByRole('rowheader', { name: 'Person 10' })).toBeVisible();
    expect(url.status).toBeUndefined();
    await userEvent.clear(screen.getByRole('searchbox', { name: 'Search by name' }));
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search by name' }), 'zzz');
    expect(await screen.findByText('Nobody matches.')).toBeVisible();
  });

  it('shows an error with a retry when the first page fails', async () => {
    const fail = vi.fn(() => Promise.reject(new Error('down')));
    render(
      <UiProvider density="compact">
        <People
          url={{ read: () => ({}), write: () => undefined }}
          fetch={fail as () => Promise<CursorPage<Person>>}
        />
      </UiProvider>,
    );
    expect(await screen.findByText('Could not load people.')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    await waitFor(() => expect(fail).toHaveBeenCalledTimes(2));
  });
});
