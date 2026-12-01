import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DataTable, type DataTableColumn, type DataTableProps } from './data-table.js';
import { DropdownMenu } from './dropdown-menu.js';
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

  it.each([false, true])(
    'keeps the exact cell link while rows and links reorder (starts wide: %s)',
    (wide) => {
      const setWide = stubMatchMedia(wide);
      const view = (reverse: boolean) =>
        table({
          rows: reverse ? [...rows].reverse() : rows,
          getRowHref: (row) => `/applicants/${row.id}`,
          columns: [
            ...columns,
            {
              id: reverse ? 'updated-links' : 'links',
              header: 'Links',
              cell: (row) =>
                (reverse ? ['review', 'profile'] : ['profile', 'review']).map((kind) => (
                  <a key={kind} data-focus-id={kind} href={`/${kind}/${row.id}`}>
                    {kind === 'review' ? (reverse ? 'Review application' : 'Review') : 'Profile'}
                  </a>
                )),
            },
          ],
        });
      const { rerender } = render(view(false));
      const reviewGrace = () =>
        screen
          .getAllByRole('link', { name: /^Review/ })
          .find((link) => link.getAttribute('href') === '/review/g');
      reviewGrace()?.focus();
      act(() => {
        setWide(!wide);
        rerender(view(true));
      });
      expect(screen.getByRole(wide ? 'list' : 'table', { name: 'Applicants' })).toBeVisible();
      expect(reviewGrace()).toHaveFocus();
    },
  );

  it('uses explicit control IDs to distinguish otherwise identical buttons', () => {
    const setWide = stubMatchMedia(true);
    const props = {
      columns: [
        ...columns,
        {
          id: 'reviews',
          header: 'Reviews',
          cell: (row: Applicant) =>
            ['written', 'video'].map((kind) => (
              <button key={kind} type="button" data-focus-id={kind}>
                Review {row.name}
              </button>
            )),
        },
      ],
    };
    render(table(props));
    const video = () =>
      screen
        .getAllByRole('button', { name: 'Review Grace Hopper' })
        .find((button) => button.dataset.focusId === 'video');
    video()?.focus();
    act(() => setWide(false));
    expect(video()).toHaveFocus();
  });

  it.each([false, true])(
    'restores a custom menu with an explicit ID despite its new Radix ID (starts wide: %s)',
    async (wide) => {
      const setWide = stubMatchMedia(wide);
      const view = (reverse: boolean) =>
        table({
          rows: reverse ? [...rows].reverse() : rows,
          columns: [
            ...columns,
            {
              id: 'review',
              header: 'Review',
              cell: (row) => (
                <DropdownMenu
                  trigger={
                    <button type="button" data-focus-id="review-options">
                      Review options for {row.name}
                    </button>
                  }
                  items={[{ label: 'Review', href: '#review' }]}
                />
              ),
            },
          ],
        });
      const { rerender } = render(view(false));
      const trigger = () => screen.getByRole('button', { name: 'Review options for Grace Hopper' });
      const originalId = trigger().id;
      trigger().focus();
      act(() => {
        setWide(!wide);
        rerender(view(true));
      });
      expect(trigger().id).not.toBe(originalId);
      expect(trigger()).toHaveFocus();

      await userEvent.keyboard('{Enter}');
      expect(screen.getByRole('menuitem', { name: 'Review' })).toHaveFocus();
      act(() => {
        setWide(wide);
        rerender(view(false));
      });
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(trigger()).toHaveFocus();
    },
  );

  // "menu" is the table's internal name for its own menu, and "row-menu" was its old shared ID.
  it.each([
    ['menu', false, undefined],
    ['menu', true, undefined],
    ['row-menu', false, undefined],
    ['row-menu', true, undefined],
    ['review', false, 'menu'],
    ['review', true, 'menu'],
  ])(
    'never moves focus between a custom control and the built-in menu (ID: %s, starts wide: %s, internal: %s)',
    (id, wide, internal) => {
      const setWide = stubMatchMedia(wide);
      const builtIn = () => [
        { label: 'Pass', onSelect: () => {} },
        { label: 'Decline', onSelect: () => {} },
      ];
      const view = (custom: boolean) =>
        table({
          columns: custom
            ? [
                ...columns,
                {
                  id: 'review',
                  header: 'Review',
                  cell: (row) => (
                    <button type="button" data-focus-id={id} data-table-control={internal}>
                      Review options for {row.name}
                    </button>
                  ),
                },
              ]
            : columns,
          rowActions: custom ? undefined : builtIn,
        });
      const graceRow = () => screen.getByText('Grace Hopper').closest<HTMLElement>('[data-row-id]');

      const { rerender } = render(view(true));
      screen.getByRole('button', { name: 'Review options for Grace Hopper' }).focus();
      act(() => {
        setWide(!wide);
        rerender(view(false));
      });
      expect(graceRow()).toHaveFocus();

      screen.getByRole('button', { name: /Actions for Grace Hopper/ }).focus();
      act(() => {
        setWide(wide);
        rerender(view(true));
      });
      expect(graceRow()).toHaveFocus();
    },
  );

  it.each(['before', 'after'] as const)(
    'falls back to the row when a focus ID is duplicated %s the resize',
    (duplicate) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const setWide = stubMatchMedia(true);
        const review = (kind: string, row: Applicant) => (
          <button key={kind} type="button" data-focus-id="review">
            Review {kind} for {row.name}
          </button>
        );
        const view = (afterResize: boolean) =>
          table({
            columns: [
              ...columns,
              {
                id: 'reviews',
                header: 'Reviews',
                cell: (row) =>
                  duplicate === 'after'
                    ? review('interview', row)
                    : (afterResize ? ['written'] : ['interview', 'written']).map((kind) =>
                        review(kind, row),
                      ),
              },
              ...(duplicate === 'after' && afterResize
                ? [
                    {
                      id: 'written',
                      header: 'Written',
                      cell: (row: Applicant) => review('written', row),
                    },
                  ]
                : []),
            ],
          });

        const { rerender } = render(view(false));
        screen.getByRole('button', { name: 'Review interview for Grace Hopper' }).focus();
        act(() => {
          setWide(false);
          rerender(view(true));
        });
        expect(screen.getByText('Grace Hopper').closest('li')).toHaveFocus();
        expect(warn).toHaveBeenCalledWith(
          'DataTable found duplicate data-focus-id values. Give each control a unique data-focus-id within its row.',
        );
      } finally {
        warn.mockRestore();
      }
    },
  );

  it.each([
    ['id', { id: 'review-grace' }],
    ['text', {}],
    ['name', { name: 'review' }],
    ['label', { 'aria-label': 'Review application' }],
    ['href', { href: '#review' }],
  ] as const)(
    'falls back to the same row for an unmarked control identified by %s',
    (kind, attrs) => {
      const setWide = stubMatchMedia(false);
      render(
        table({
          columns: [
            ...columns,
            {
              id: 'reviews',
              header: 'Reviews',
              cell: (row) =>
                row.id === 'g' &&
                (kind === 'href' ? (
                  <a {...attrs}>Review application</a>
                ) : (
                  <button type="button" {...attrs}>
                    Review application
                  </button>
                )),
            },
          ],
        }),
      );
      screen.getByText('Review application').focus();
      act(() => setWide(true));
      expect(screen.getByRole('rowheader', { name: 'Grace Hopper' }).closest('tr')).toHaveFocus();
    },
  );

  it.each([false, true])('uses a stable ID for a single row action link (link: %s)', (link) => {
    const setWide = stubMatchMedia(true);
    render(
      table({
        rowActions: (row) => [
          link
            ? { label: 'Review', href: `/review/${row.id}` }
            : { label: 'Review', onSelect: () => {} },
        ],
      }),
    );
    const action = () =>
      screen.getByRole(link ? 'link' : 'button', { name: 'Review Grace Hopper' });
    action().focus();
    act(() => setWide(false));
    expect(link ? action() : action().closest('li')).toHaveFocus();
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    'restores the right Actions trigger (starts wide: %s, menu open: %s)',
    async (wide, menuOpen) => {
      const setWide = stubMatchMedia(wide);
      const view = (ordered: Applicant[]) =>
        table({
          rows: ordered,
          getRowHref: (row) => `/applicants/${row.id}`,
          rowActions: () => [
            { label: 'Review', href: '#review' },
            { label: 'Edit', onSelect: () => {} },
          ],
        });
      const { rerender } = render(view(rows));
      const actions = () => screen.getByRole('button', { name: 'Actions for Grace Hopper' });
      actions().focus();
      if (menuOpen) {
        await userEvent.keyboard('{Enter}');
        const item = screen.getByRole('menuitem', { name: 'Review' });
        expect(item).toHaveFocus();
        expect(actions().closest('[data-row-id]')).not.toContainElement(item);
      }
      act(() => {
        setWide(!wide);
        rerender(view([...rows].reverse()));
      });
      expect(screen.getByRole(wide ? 'list' : 'table', { name: 'Applicants' })).toBeVisible();
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(actions()).toHaveFocus();
    },
  );

  it.each([false, true])(
    'focuses the same row or the table group if the old control is gone (row removed: %s)',
    (removeRow) => {
      const setWide = stubMatchMedia(true);
      const { rerender } = render(table({ getRowHref: (row) => `/applicants/${row.id}` }));
      screen.getByRole('link', { name: 'Grace Hopper' }).focus();
      act(() => {
        setWide(false);
        rerender(table({ rows: removeRow ? rows.slice(0, 1) : rows }));
      });
      const target = removeRow
        ? screen.getByRole('group', { name: 'Applicants' })
        : screen.getByText('Grace Hopper').closest('li');
      expect(target).toHaveFocus();
    },
  );

  it('leaves focus on a control outside the table across a layout change', () => {
    const setWide = stubMatchMedia(false);
    render(
      <>
        {table({ getRowHref: (row) => `/applicants/${row.id}` })}
        <button type="button">Other</button>
      </>,
    );
    screen.getByRole('link', { name: 'Grace Hopper' }).focus();
    const other = screen.getByRole('button', { name: 'Other' });
    other.focus();
    act(() => setWide(true));
    expect(other).toHaveFocus();
  });

  it('leaves focus alone if it moves outside the table during the layout change', () => {
    const setWide = stubMatchMedia(true);
    const view = (moveFocus: boolean) => (
      <>
        <button type="button">Other</button>
        {table({
          getRowHref: (row) => `/applicants/${row.id}`,
          columns: [
            ...columns,
            {
              id: 'extra',
              header: 'Extra',
              cell: () => (
                <span
                  ref={
                    moveFocus
                      ? (node) => {
                          if (node) screen.getByRole('button', { name: 'Other' }).focus();
                        }
                      : undefined
                  }
                />
              ),
            },
          ],
        })}
      </>
    );
    const { rerender } = render(view(false));
    screen.getByRole('link', { name: 'Grace Hopper' }).focus();
    act(() => {
      setWide(false);
      rerender(view(true));
    });
    expect(screen.getByRole('button', { name: 'Other' })).toHaveFocus();
  });

  it('does not restore stale table focus when a focused control in another table disappears', () => {
    const setWide = stubMatchMedia(false);
    const view = (showOther: boolean) => (
      <>
        {table({ getRowHref: (row) => `/applicants/${row.id}` })}
        {showOther && table({ label: 'Other applicants', getRowHref: (row) => `/other/${row.id}` })}
      </>
    );
    const { rerender } = render(view(true));
    const applicants = screen.getByRole('list', { name: 'Applicants' });
    within(applicants).getByRole('link', { name: 'Grace Hopper' }).focus();
    const other = screen.getByRole('list', { name: 'Other applicants' });
    within(other).getByRole('link', { name: 'Grace Hopper' }).focus();
    act(() => {
      setWide(true);
      rerender(view(false));
    });
    expect(document.body).toHaveFocus();
  });
});

describe('DataTable focus when a page response replaces rows', () => {
  it.each(['before', 'during', 'after'] as const)(
    'focuses the named group when the page arrives %s the resize',
    async (arrival) => {
      const user = userEvent.setup();
      const setWide = stubMatchMedia(true);
      const onPageChange = vi.fn();
      const view = (requested: boolean, received = false) =>
        table({
          rows: received ? [{ id: 'k', name: 'Katherine Johnson', score: 95 }] : rows,
          status: requested && !received ? 'loading' : 'ready',
          columns: [
            columns[0]!,
            {
              id: 'review',
              header: 'Review',
              cell: (row) => (
                <a href={`/review/${row.id}`} data-focus-id="review">
                  Review {row.name}
                </a>
              ),
            },
          ],
          pagination: { page: received ? 2 : 1, pageSize: 2, totalRows: 3, onPageChange },
        });

      const { rerender } = render(view(false));
      await user.click(screen.getByRole('button', { name: 'Next' }));
      expect(onPageChange).toHaveBeenCalledExactlyOnceWith(2);
      rerender(view(true));
      await user.tab({ shift: true });
      await user.tab({ shift: true });
      const review = () => screen.getByRole('link', { name: 'Review Grace Hopper' });
      expect(review()).toHaveFocus();

      const group = screen.getByRole('group', { name: 'Applicants' });
      if (arrival === 'before') {
        rerender(view(true, true));
        expect(group).toHaveFocus();
        act(() => setWide(false));
      } else if (arrival === 'during') {
        act(() => {
          setWide(false);
          rerender(view(true, true));
        });
      } else {
        act(() => setWide(false));
        expect(review()).toHaveFocus();
        rerender(view(true, true));
      }

      expect(screen.getByRole('list', { name: 'Applicants' })).toBeVisible();
      expect(screen.getByText('Page 2 of 2')).toBeVisible();
      expect(group).toHaveFocus();
    },
  );

  it.each(['before', 'during', 'during then blur'] as const)(
    'leaves focus outside when it moves %s the row replacement',
    (when) => {
      const view = (replace: boolean) => (
        <>
          <button type="button">Other</button>
          {table({
            rows: replace ? rows.slice(0, 1) : rows,
            getRowHref: (row) => `/applicants/${row.id}`,
            columns: [
              ...columns,
              {
                id: 'extra',
                header: 'Extra',
                cell: () => (
                  <span
                    ref={
                      replace && when !== 'before'
                        ? (node) => {
                            if (!node) return;
                            const other = screen.getByRole('button', { name: 'Other' });
                            other.focus();
                            if (when === 'during then blur') other.blur();
                          }
                        : undefined
                    }
                  />
                ),
              },
            ],
          })}
        </>
      );
      const { rerender } = render(view(false));
      screen.getByRole('link', { name: 'Grace Hopper' }).focus();
      const other = screen.getByRole('button', { name: 'Other' });
      if (when === 'before') other.focus();
      rerender(view(true));
      expect(when === 'during then blur' ? document.body : other).toHaveFocus();
    },
  );
});

describe('DataTable server rendering and hydration', () => {
  it.each([false, true])('hydrates without warnings with matchMedia set to %s', (wide) => {
    stubMatchMedia(wide);
    const media = vi.spyOn(window, 'matchMedia');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onRecoverableError = vi.fn();
    const container = document.body.appendChild(document.createElement('div'));
    try {
      container.innerHTML = renderToString(table());
      expect(media).not.toHaveBeenCalled();
      expect(within(container).getByRole('table', { name: 'Applicants' })).toBeInTheDocument();
      render(table(), { container, hydrate: true, onRecoverableError });
      const content = within(container);
      expect(content.getByRole(wide ? 'table' : 'list', { name: 'Applicants' })).toBeVisible();
      expect(content.queryByRole(wide ? 'list' : 'table', { name: 'Applicants' })).toBeNull();
      expect(onRecoverableError).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      container.remove();
      media.mockRestore();
      error.mockRestore();
      warn.mockRestore();
    }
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
