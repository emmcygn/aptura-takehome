// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';

const tiers = [
  { tier: 'restaff_priority', label: 'Re-staff priority' },
  { tier: 'eligible', label: 'Eligible' },
  { tier: 'needs_review', label: 'Needs review' },
  { tier: 'do_not_restaff', label: 'Do not re-staff' },
  { tier: 'provisional', label: 'Provisional' },
];

function review(n: number) {
  return {
    assignmentId: `0198b3c4-0000-7000-8000-00000000010${n}`,
    expertId: `0198b3c4-0000-7000-8001-00000000010${n}`,
    expertName: `Made-up Reviewer ${n}`,
    projectId: '0198b3c4-0000-7000-8000-000000000001',
    projectName: 'Atlas',
    tier: tiers[1],
    overridden: false,
    composite: 80 - n,
    bandLow: 70 - n,
    bandHigh: 90 - n,
    n: 12,
    activeDays: 30,
    joinedLate: false,
    reasons: [],
  };
}

function open() {
  const calls: { path: string; input: unknown }[] = [];
  network((path, input) => {
    calls.push({ path, input });
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'quality.roster') {
      const { cursor } = (input ?? {}) as { cursor?: string };
      return {
        data:
          cursor === 'next'
            ? {
                rows: [review(2)],
                nextCursor: null,
                total: null,
                counts: null,
                countsExact: true,
                projects: [],
                tiers,
              }
            : {
                rows: [review(1)],
                nextCursor: 'next',
                total: { count: 2, exact: true },
                counts: {
                  restaff_priority: 0,
                  eligible: 2,
                  needs_review: 0,
                  do_not_restaff: 0,
                  provisional: 0,
                },
                countsExact: true,
                projects: [{ id: '0198b3c4-0000-7000-8000-000000000001', name: 'Atlas' }],
                tiers,
              },
      };
    }
    return { data: null };
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/quality'] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  return calls;
}

it('shows 50 reviews at a time from the server, and loads more on request', async () => {
  const calls = open();
  expect(await screen.findByText('Made-up Reviewer 1')).toBeInTheDocument();
  const more = screen.getByRole('navigation', { name: 'More quality reviews' });
  expect(within(more).getByText('Showing 1 of 2')).toBeInTheDocument();
  fireEvent.click(within(more).getByRole('button', { name: 'Load more' }));
  expect(await screen.findByText('Made-up Reviewer 2')).toBeInTheDocument();
  expect(calls.filter((c) => c.path === 'quality.roster').at(-1)?.input).toMatchObject({
    cursor: 'next',
  });
});

it('sends the tier and the name search to the server', async () => {
  const calls = open();
  await screen.findByText('Made-up Reviewer 1');
  fireEvent.change(screen.getByLabelText('Tier'), { target: { value: 'eligible' } });
  fireEvent.change(screen.getByLabelText('Search by expert'), { target: { value: 'Reviewer 2' } });
  await waitFor(() =>
    expect(calls.filter((c) => c.path === 'quality.roster').at(-1)?.input).toMatchObject({
      tier: 'eligible',
      search: 'Reviewer 2',
    }),
  );
});
