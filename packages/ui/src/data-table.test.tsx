import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DataTable, type DataTableColumn, type DataTableProps } from './data-table.js';
import { expectAccessible } from './test/axe.js';
import { stubMatchMedia } from './test/match-media.js';
import { UiProvider } from './ui-provider.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

type Applicant = { id: string; name: string; score: number };

const rows: Applicant[] = [
  { id: 'a', name: 'Ada Lovelace', score: 91 },
  { id: 'g', name: 'Grace Hopper', score: 88 },
];
const columns: DataTableColumn<Applicant>[] = [
  { id: 'name', header: 'Name', cell: (row) => row.name, sortable: true },
  { id: 'score', header: 'Score', cell: (row) => row.score, sortable: true, align: 'right' },
  { id: 'notes', header: 'Notes', cell: () => 'None' },
];

function table(props: Partial<DataTableProps<Applicant>> = {}) {
  return (
    <UiProvider density="compact">
      <DataTable
        label="Applicants"
        columns={columns}
        rows={rows}
        getRowId={(row) => row.id}
        getRowLabel={(row) => row.name}
        {...props}
      />
    </UiProvider>
  );
}

describe('DataTable content', () => {
  it('is a named table with row and column headers on wide screens', async () => {
    render(table());
    const element = screen.getByRole('table', { name: 'Applicants' });
    expect(within(element).getAllByRole('columnheader')).toHaveLength(3);
    expect(within(element).getByRole('rowheader', { name: 'Ada Lovelace' })).toBeVisible();
    expect(screen.getByRole('cell', { name: '91' })).toBeVisible();
    expect(screen.queryByRole('list', { name: 'Applicants' })).not.toBeInTheDocument();
    await expectAccessible();
  });

  it('links the first column to the row page', () => {
    render(table({ getRowHref: (row) => `/applicants/${row.id}` }));
    expect(screen.getByRole('link', { name: 'Grace Hopper' })).toHaveAttribute(
      'href',
      '/applicants/g',
    );
  });
});

describe('DataTable on narrow screens', () => {
  it('is a named list with each column name as real text, once per row', async () => {
    stubMatchMedia(false);
    render(
      table({
        getRowHref: (row) => `/applicants/${row.id}`,
        rowActions: (row) => [
          { label: 'Review', href: `/applicants/${row.id}/review` },
          { label: 'Contract', href: `/contracts/${row.id}`, disabled: true },
        ],
      }),
    );
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    const items = within(screen.getByRole('list', { name: 'Applicants' })).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    const ada = within(items[0]!);
    expect(ada.getAllByRole('term').map((term) => term.textContent)).toEqual([
      'Name',
      'Score',
      'Notes',
    ]);
    expect(ada.getAllByRole('definition').map((value) => value.textContent)).toEqual([
      'Ada Lovelace',
      '91',
      'None',
    ]);
    expect(screen.getAllByRole('link', { name: 'Ada Lovelace' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Actions for Ada Lovelace' })).toHaveLength(1);
    await expectAccessible();

    await userEvent.click(ada.getByRole('button'));
    expect(screen.getByRole('menuitem', { name: 'Contract' }).closest('a')).toBeNull();
  });

  it('shows placeholders and messages in the same way', async () => {
    stubMatchMedia(false);
    const { rerender } = render(table({ rows: [], status: 'loading' }));
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading…');
    await expectAccessible();
    rerender(table({ rows: [] }));
    expect(screen.getByText('Nothing to show yet')).toBeVisible();
  });

  it('keeps focus on the same row when the layout changes', async () => {
    const setWide = stubMatchMedia(false);
    render(table({ getRowHref: (row) => `/applicants/${row.id}` }));
    screen.getByRole('link', { name: 'Grace Hopper' }).focus();
    act(() => setWide(true));
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Grace Hopper' })).toHaveFocus();
    act(() => setWide(false));
    expect(screen.getByRole('link', { name: 'Grace Hopper' })).toHaveFocus();
  });

  it('does not take focus when the layout changes if focus was elsewhere', async () => {
    const setWide = stubMatchMedia(false);
    render(
      <>
        {table({ getRowHref: (row) => `/applicants/${row.id}` })}
        <button type="button">Other</button>
      </>,
    );
    screen.getByRole('link', { name: 'Grace Hopper' }).focus();
    await userEvent.click(screen.getByRole('button', { name: 'Other' }));
    act(() => screen.getByRole('button', { name: 'Other' }).blur());
    act(() => setWide(true));
    expect(document.body).toHaveFocus();
  });
});

describe('DataTable refresh message', () => {
  it('is visible text, not a screen-reader-only message or a bare line', () => {
    render(table({ status: 'loading' }));
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent(/^Updating…$/);
    expect(status).not.toHaveClass('sr-only');
  });

  it('changes once per refresh, even if rows arrive or the table re-renders meanwhile', async () => {
    const { rerender } = render(table({ rows: [] }));
    const status = screen.getByRole('status');
    expect(status).toBeEmptyDOMElement();
    const heard: string[] = [];
    const observer = new MutationObserver(() => {
      if (status.textContent) heard.push(status.textContent);
    });
    observer.observe(status, { childList: true, characterData: true, subtree: true });
    const settle = () => act(() => Promise.resolve());

    rerender(table({ rows: [], status: 'loading' }));
    await settle();
    rerender(table({ status: 'loading' }));
    await settle();
    rerender(table({ rows: rows.slice(1), status: 'loading' }));
    await settle();
    expect(heard).toEqual(['Loading…']);

    rerender(table());
    await settle();
    expect(screen.getByRole('status')).toBe(status);
    rerender(table({ status: 'loading' }));
    await settle();
    expect(heard).toEqual(['Loading…', 'Updating…']);
    observer.disconnect();
  });
});

describe('DataTable states', () => {
  it('shows placeholders on first load, and says it is loading', async () => {
    render(table({ rows: [], status: 'loading' }));
    expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    expect(screen.queryByText('Nothing to show yet')).not.toBeInTheDocument();
    await expectAccessible();
  });

  it('keeps the current rows visible while loading new ones', () => {
    render(table({ status: 'loading' }));
    expect(screen.getByRole('rowheader', { name: 'Ada Lovelace' })).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('Updating');
  });

  it('shows an empty message, which the app can replace', async () => {
    const { rerender } = render(table({ rows: [] }));
    expect(screen.getByText('Nothing to show yet')).toBeVisible();
    rerender(
      table({ rows: [], empty: { title: 'No applicants match', description: 'Clear a filter.' } }),
    );
    expect(screen.getByText('No applicants match')).toBeVisible();
    expect(screen.getByText('Clear a filter.')).toBeVisible();
    await expectAccessible();
  });

  it('replaces the rows with an error and a retry button', async () => {
    const onRetry = vi.fn();
    render(table({ status: 'error', error: { message: 'Could not load applicants.', onRetry } }));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load applicants.');
    expect(screen.queryByText('Ada Lovelace')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    await expectAccessible();
  });
});

describe('DataTable row actions', () => {
  it('shows a single action as a button that names its row', async () => {
    const onSelect = vi.fn();
    render(table({ rowActions: (row) => [{ label: 'Review', onSelect: () => onSelect(row.id) }] }));
    const button = screen.getByRole('button', { name: 'Review Grace Hopper' });
    expect(button).toHaveTextContent('Review');
    button.focus();
    await userEvent.keyboard('{Enter}');
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('g');
    await expectAccessible();
  });

  it('shows a single link action as a link', () => {
    render(table({ rowActions: (row) => [{ label: 'Open', href: `/a/${row.id}` }] }));
    expect(screen.getByRole('link', { name: 'Open Ada Lovelace' })).toHaveAttribute('href', '/a/a');
  });

  it('puts several actions in a menu that works with the keyboard', async () => {
    const onDecline = vi.fn();
    render(
      table({
        rowActions: (row) => [
          { label: 'Review', href: `/applicants/${row.id}` },
          { label: 'Decline', onSelect: () => onDecline(row.id), tone: 'danger' },
        ],
      }),
    );
    screen.getByRole('button', { name: 'Actions for Ada Lovelace' }).focus();
    await userEvent.keyboard('{Enter}{ArrowDown}{Enter}');
    await waitFor(() => expect(onDecline).toHaveBeenCalledExactlyOnceWith('a'));
  });

  it('leaves the cell empty for a row with no actions', async () => {
    render(
      table({
        rowActions: (row) => (row.id === 'a' ? [{ label: 'Review', onSelect: () => {} }] : []),
      }),
    );
    expect(screen.getAllByRole('button')).toHaveLength(1);
    await expectAccessible();
  });
});

describe('DataTable sorting', () => {
  it('shows the current sort, and asks for the next one when a header is used', async () => {
    const onSortChange = vi.fn();
    const { rerender } = render(table({ sort: null, onSortChange }));
    const name = screen.getByRole('columnheader', { name: 'Name' });
    expect(name).toHaveAttribute('aria-sort', 'none');
    expect(screen.getByRole('columnheader', { name: 'Notes' })).not.toHaveAttribute('aria-sort');
    within(name).getByRole('button').focus();
    await userEvent.keyboard('{Enter}');
    expect(onSortChange).toHaveBeenLastCalledWith({ columnId: 'name', direction: 'asc' });

    rerender(table({ sort: { columnId: 'name', direction: 'asc' }, onSortChange }));
    expect(name).toHaveAttribute('aria-sort', 'ascending');
    await userEvent.click(within(name).getByRole('button'));
    expect(onSortChange).toHaveBeenLastCalledWith({ columnId: 'name', direction: 'desc' });

    rerender(table({ sort: { columnId: 'name', direction: 'desc' }, onSortChange }));
    expect(name).toHaveAttribute('aria-sort', 'descending');
    await expectAccessible();
  });

  it('never reorders rows itself', () => {
    render(table({ sort: { columnId: 'score', direction: 'asc' }, onSortChange: () => {} }));
    expect(screen.getAllByRole('rowheader').map((cell) => cell.textContent)).toEqual([
      'Ada Lovelace',
      'Grace Hopper',
    ]);
  });

  it('offers the same sorting in a select on narrow screens, which have no headers', async () => {
    const setWide = stubMatchMedia(true);
    const onSortChange = vi.fn();
    render(table({ sort: null, onSortChange }));
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    act(() => setWide(false));
    await userEvent.selectOptions(
      screen.getByRole('combobox', { name: 'Sort by' }),
      'Score, descending',
    );
    expect(onSortChange).toHaveBeenCalledWith({ columnId: 'score', direction: 'desc' });
  });

  it('has no sort controls when sorting is not set up', () => {
    render(table());
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('columnheader', { name: 'Name' })).queryByRole('button'),
    ).not.toBeInTheDocument();
  });
});

describe('DataTable pagination', () => {
  const pagination = { page: 2, pageSize: 20, totalRows: 53, onPageChange: vi.fn() };

  it('shows the range and moves between pages', async () => {
    const onPageChange = vi.fn();
    render(table({ pagination: { ...pagination, onPageChange } }));
    const nav = screen.getByRole('navigation', { name: 'Applicants pages' });
    expect(nav).toHaveTextContent('21–40 of 53');
    expect(nav).toHaveTextContent('Page 2 of 3');
    await userEvent.click(within(nav).getByRole('button', { name: 'Next' }));
    await userEvent.click(within(nav).getByRole('button', { name: 'Previous' }));
    expect(onPageChange.mock.calls).toEqual([[3], [1]]);
    await expectAccessible();
  });

  it('keeps focus on Next at the last page, but stops there', async () => {
    const onPageChange = vi.fn();
    const { rerender } = render(table({ pagination: { ...pagination, onPageChange } }));
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    rerender(table({ pagination: { ...pagination, page: 3, onPageChange } }));
    const next = screen.getByRole('button', { name: 'Next' });
    expect(next).toHaveFocus();
    expect(next).toHaveAttribute('aria-disabled', 'true');
    await userEvent.keyboard('{Enter}');
    expect(onPageChange).toHaveBeenCalledTimes(1);
    expect(screen.getByText('41–53 of 53')).toBeVisible();
  });

  it('offers a way back from a page that no longer exists', async () => {
    const onPageChange = vi.fn();
    render(table({ rows: [], pagination: { ...pagination, page: 9, onPageChange } }));
    expect(screen.getByText('This page is empty')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Go to the last page' }));
    expect(onPageChange).toHaveBeenCalledWith(3);
  });

  it('hides the page controls when there are no results, or after an error', () => {
    const { rerender } = render(table({ rows: [], pagination: { ...pagination, totalRows: 0 } }));
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    rerender(table({ status: 'error', pagination }));
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  });
});
