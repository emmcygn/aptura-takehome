// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';

const projectId = '0198b3c4-0000-7000-8000-000000000001';
const modes = { payouts: 'practice' as 'practice' | 'live' };

function previewItem(
  itemId: string,
  amountMinor: number,
  flag: boolean,
  lastPaidAt: string | null,
) {
  return {
    itemId,
    assignmentId: row(2).assignmentId,
    expertName: 'Made-up Expert 2',
    projectName: 'Scale demo: valuation model review',
    taskRef: `made_up_task_${itemId.slice(-1)}`,
    submittedAt: '2026-11-28T10:00:00.000Z',
    quantity: amountMinor / 9_000,
    rateUnit: 'hour',
    amountMinor,
    currency: 'GBP',
    lastPaidAt,
    needsSecondApprover: flag,
  };
}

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
    if (path === 'system.providerModes') {
      return {
        data: {
          payouts: modes.payouts,
          identity: 'practice',
          esign: 'practice',
          sourcing: 'practice',
          sequences: 'practice',
        },
      };
    }
    if (path === 'payouts.readyPreview') {
      return {
        data: {
          count: 2,
          remaining: 3,
          max: 200,
          totals: [{ currency: 'GBP', totalMinor: 126_000 }],
          previewHash: 'a'.repeat(64),
          items: [
            previewItem('0198b3c4-0000-7000-8002-000000000001', 18_000, false, null),
            previewItem(
              '0198b3c4-0000-7000-8002-000000000002',
              108_000,
              true,
              '2026-11-20T10:00:00.000Z',
            ),
          ],
        },
      };
    }
    if (path === 'payouts.payAllReady') return { data: { queued: 2 } };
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

it('hides the practice notice once payouts are live (C21)', async () => {
  modes.payouts = 'live';
  try {
    open();
    await screen.findByText('Made-up Expert 2');
    await waitFor(() =>
      expect(screen.queryByRole('note', { name: 'Practice provider' })).toBeNull(),
    );
  } finally {
    modes.payouts = 'practice';
  }
});

it('previews approved work item by item, then pays only after the exact total is typed', async () => {
  const calls = open();
  const section = within(await screen.findByRole('region', { name: 'Pay approved work' }));
  // No default quantity (C17): nothing to preview until ops types one.
  expect(section.getByRole('button', { name: 'Preview approved work' })).toBeDisabled();
  fireEvent.change(section.getByLabelText(/Hours or days per item/), { target: { value: '2' } });
  fireEvent.click(section.getByRole('button', { name: 'Preview approved work' }));

  const table = await section.findByRole('table', { name: 'Work items to pay' });
  expect(within(table).getAllByRole('row')).toHaveLength(3);
  expect(within(table).getByText('Never')).toBeInTheDocument();
  expect(within(table).getAllByText('Needs second approver')).toHaveLength(1);
  expect(section.getByText(/3 more wait: one batch pays at most 200/)).toBeInTheDocument();
  expect(section.getByText(/No conversion/)).toBeInTheDocument();

  fireEvent.click(section.getByRole('button', { name: 'Pay 2 items' }));
  const dialog = within(await screen.findByRole('alertdialog'));
  const box = dialog.getByLabelText(/Type the total to confirm: GBP 1260\.00/);
  // A wrong total sends nothing.
  fireEvent.change(box, { target: { value: 'GBP 1200.00' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Pay 2 now' }));
  await dialog.findByText(/That total doesn't match/);
  expect(calls.some(({ path }) => path === 'payouts.payAllReady')).toBe(false);

  fireEvent.change(box, { target: { value: 'gbp 1,260.00' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Pay 2 now' }));
  await screen.findByText('2 payouts queued');
  const sent = calls.filter(({ path }) => path === 'payouts.payAllReady');
  expect(sent).toHaveLength(1);
  expect(sent[0]?.input).toMatchObject({ quantity: 2, previewHash: 'a'.repeat(64) });
});

it('single pay needs a description and a quantity, shows VAT and flags over £1,000', async () => {
  open();
  const card = within((await screen.findAllByTestId('payout-assignment'))[0]!);
  expect(card.getByLabelText(/^Hours/)).toHaveValue('');
  expect(card.getByText(/VAT: not charged \(practice\)/)).toBeInTheDocument();
  expect(card.getByText(/Never paid/)).toBeInTheDocument();
  fireEvent.click(card.getByRole('button', { name: /Mark deliverable 1 complete and pay/ }));
  expect(await card.findByRole('alert')).toHaveTextContent(/Enter what was delivered/);
  fireEvent.change(card.getByLabelText(/^Hours/), { target: { value: '12' } });
  expect(card.getByText('Needs second approver')).toBeInTheDocument();
});
