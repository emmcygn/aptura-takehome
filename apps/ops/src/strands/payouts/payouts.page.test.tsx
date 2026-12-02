// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';

const projectId = '0198b3c4-0000-7000-8000-000000000001';

function row(n: number) {
  return {
    assignmentId: `0198b3c4-0000-7000-8000-${String(100 + n).padStart(12, '0')}`,
    assignmentStatus: 'active',
    expertId: `0198b3c4-0000-7000-8001-${String(100 + n).padStart(12, '0')}`,
    expertName: `Made-up Expert ${n}`,
    projectName: 'Scale demo: valuation model review',
    country: 'GB',
    rateMinor: 9_000,
    currency: 'GBP',
    rateUnit: 'hour',
    payoutReadiness: 'ready',
    payState: 'ready',
    payouts: [],
  };
}

function pageData(page: number) {
  return {
    page,
    pageSize: 50,
    total: 120,
    pages: 3,
    counts: { ready: 47, needs_setup: 6, in_flight: 2, failed: 1, no_terms: 0, closed: 0 },
    totals: [
      { currency: 'GBP', paidMinor: 1_234_500, inFlightMinor: 18_000, failedMinor: 0, payouts: 14 },
      { currency: 'EUR', paidMinor: 50_000, inFlightMinor: 0, failedMinor: 10_000, payouts: 3 },
    ],
    options: {
      projects: [{ id: projectId, name: 'Scale demo: valuation model review' }],
      countries: ['DE', 'GB'],
      currencies: ['EUR', 'GBP'],
    },
    rows: [row(page * 2), row(page * 2 + 1)],
  };
}

function open() {
  const calls: { path: string; input: unknown }[] = [];
  network((path, input) => {
    calls.push({ path, input });
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'payouts.page') {
      const page = (input as { page?: number } | undefined)?.page ?? 1;
      return { data: pageData(page) };
    }
    if (path === 'payouts.readyPreview') {
      return { data: { count: 47, totals: [{ currency: 'GBP', totalMinor: 423_000 }] } };
    }
    if (path === 'payouts.payAllReady') return { data: { queued: 47 } };
    return { data: null };
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/payouts'] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  return calls;
}

it('says no real money moves, and shows totals per currency for the filter', async () => {
  open();
  const note = await screen.findByRole('note', { name: 'Practice provider' });
  expect(note).toHaveTextContent('Practice provider: no real money moves.');
  const totals = screen.getByRole('table', { name: 'Totals per currency' });
  expect(within(totals).getByRole('rowheader', { name: 'GBP' })).toBeInTheDocument();
  expect(within(totals).getByRole('rowheader', { name: 'EUR' })).toBeInTheDocument();
  expect(screen.getByText('Page 1 of 3 · 120 assignments')).toBeInTheDocument();
});

it('pages on the server and filters by status', async () => {
  const calls = open();
  await screen.findByText('Made-up Expert 2');
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  await screen.findByText('Made-up Expert 4');
  expect(
    calls.some(
      ({ path, input }) => path === 'payouts.page' && (input as { page: number }).page === 2,
    ),
  ).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Ready to pay (47)' }));
  await waitFor(() =>
    expect(
      calls.some(
        ({ path, input }) =>
          path === 'payouts.page' &&
          (input as { filter: { status?: string }; page: number }).filter.status === 'ready' &&
          (input as { page: number }).page === 1,
      ),
    ).toBe(true),
  );
});

it('confirms "Pay all ready" with the count and totals, and sends one batch ID per dialog', async () => {
  const calls = open();
  fireEvent.click(await screen.findByRole('button', { name: 'Pay all ready (47)' }));
  const dialog = await screen.findByRole('alertdialog');
  await within(dialog).findByText(/This queues 47 payouts for £4,230/);
  const confirm = within(dialog).getByRole('button', { name: 'Pay 47 now' });
  fireEvent.click(confirm);
  await screen.findByText('47 payouts queued');
  const sent = calls.filter(({ path }) => path === 'payouts.payAllReady');
  expect(sent.length).toBeGreaterThanOrEqual(1);
  const ids = new Set(sent.map(({ input }) => (input as { batchId: string }).batchId));
  expect(ids.size).toBe(1);
});
