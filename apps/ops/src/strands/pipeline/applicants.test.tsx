// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';

const applicationId = '0198b3c4-0000-7000-8000-000000000001';
const jobId = '0198b3c4-0000-7000-8000-000000000002';
const expertId = '0198b3c4-0000-7000-8000-000000000003';

function open(path: string, respond: (path: string, input: unknown) => unknown) {
  network((called, input) => {
    if (called === 'auth.me') return { data: { user: account } };
    return { data: respond(called, input) };
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
}

function review(status: string, pass: string | null) {
  return {
    applicationId,
    status,
    statusChangedAt: '2026-12-01T10:00:00.000Z',
    job: { id: jobId, title: 'Clinical reviewer' },
    expert: { id: expertId, name: 'Ada Expert' },
    nextAction: { owner: 'ops', code: 'review' },
    details: null,
    cv: 'no_cv',
    listingRevision: 3,
    steps: [],
    decision: null,
    pausedQuiz: false,
    newerFailStepIds: [],
    notices: [],
    actions: { pass },
  };
}

const empty = { items: [], nextCursor: null, jobs: [] };

it('says there are no applications yet when no filter is set', async () => {
  open('/applicants', () => empty);
  expect(await screen.findByText('No applications yet.')).toBeInTheDocument();
  expect(screen.queryByText('No applications match these filters.')).not.toBeInTheDocument();
});

it('says no applications match when a filter is set', async () => {
  open('/applicants?status=passed', () => empty);
  expect(await screen.findByText('No applications match these filters.')).toBeInTheDocument();
});

it('labels the status and says Pass is final before ops passes', async () => {
  open(`/applicants/${applicationId}`, () => review('submitted', null));
  expect(await screen.findByText('Status: Submitted')).toBeInTheDocument();
  expect(
    screen.getByText('Pass is final. After you pass, you can send this expert an offer.'),
  ).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Pass' })).toBeEnabled();
});

it('passes, then shows the saved status and the Send offer link', async () => {
  let passed = false;
  open(`/applicants/${applicationId}`, (path) => {
    if (path === 'applications.pass') {
      passed = true;
      return { applicationId };
    }
    if (path === 'applications.opsList') return empty;
    return passed ? review('passed', 'stale_state') : review('submitted', null);
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Pass' }));
  expect(await screen.findByText('Status: Passed')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Send offer' })).toHaveAttribute(
    'href',
    `/applications/${applicationId}/offer`,
  );
  expect(screen.queryByText(/Pass is final/)).not.toBeInTheDocument();
});

function listRow(
  n: number,
  over: { name: string; job: string; status: string; owner: string; at: string },
) {
  return {
    applicationId: `0198b3c4-0000-7000-8000-00000000010${n}`,
    status: over.status,
    statusChangedAt: over.at,
    job: { id: jobId, title: over.job },
    expert: { id: expertId, name: over.name },
    nextAction: { owner: over.owner, code: 'review' },
  };
}

const listed = {
  items: [
    listRow(1, {
      name: 'Hugo Almeida',
      job: 'Trial reviewer',
      status: 'offered',
      owner: 'expert',
      at: '2026-12-02T11:00:00.000Z',
    }),
    listRow(2, {
      name: 'Benedikt Larsen',
      job: 'Financial auditor',
      status: 'submitted',
      owner: 'unconfirmed',
      at: '2026-11-30T13:00:00.000Z',
    }),
    listRow(3, {
      name: 'Amara Okafor',
      job: 'Trial reviewer',
      status: 'ready',
      owner: 'ops',
      at: '2026-12-01T22:00:00.000Z',
    }),
  ],
  nextCursor: null,
  jobs: [{ id: jobId, title: 'Trial reviewer' }],
};

const names = () => screen.getAllByRole('rowheader').map((cell) => cell.textContent);

it('sorts by a column header and filters by who acts next and by name or job', async () => {
  const searches: unknown[] = [];
  open('/applicants', (path, input) => {
    if (path === 'applications.opsList') searches.push((input as { search?: string }).search);
    return listed;
  });
  await screen.findByText('Hugo Almeida');
  // Newest status change first by default.
  expect(names()).toEqual(['Hugo Almeida', 'Amara Okafor', 'Benedikt Larsen']);

  fireEvent.click(screen.getByRole('button', { name: /^Expert/ }));
  expect(names()).toEqual(['Amara Okafor', 'Benedikt Larsen', 'Hugo Almeida']);
  expect(screen.getByRole('columnheader', { name: /^Expert/ })).toHaveAttribute(
    'aria-sort',
    'ascending',
  );
  fireEvent.click(screen.getByRole('button', { name: /^Expert/ }));
  expect(names()).toEqual(['Hugo Almeida', 'Benedikt Larsen', 'Amara Okafor']);

  fireEvent.change(screen.getByLabelText('Next to act'), { target: { value: 'ops' } });
  expect(names()).toEqual(['Amara Okafor']);
  fireEvent.change(screen.getByLabelText('Next to act'), { target: { value: '' } });

  // The search goes to the server (it covers every application, not only loaded ones).
  fireEvent.change(screen.getByLabelText('Find expert or job'), {
    target: { value: 'financial' },
  });
  await waitFor(() => expect(names()).toEqual(['Benedikt Larsen']));
  expect(searches).toContain('financial');
  fireEvent.change(screen.getByLabelText('Find expert or job'), { target: { value: 'nobody' } });
  expect(await screen.findByText('No loaded applications match.')).toBeInTheDocument();
});

it('shows how many match out of the server total', async () => {
  open('/applicants', () => ({ ...listed, total: { count: 120, exact: true } }));
  expect(await screen.findByText('Showing 3 of 120')).toBeInTheDocument();
});

it('shows status and next to act as coloured badges', async () => {
  open('/applicants', () => listed);
  await screen.findByText('Hugo Almeida');
  const table = within(screen.getByRole('table'));
  const status = table.getByText('Offered');
  const owner = table.getByText('Open the review to check');
  // Both are badges, not bare text, so they carry a tone colour.
  expect(status.closest('[data-tone]')).toHaveAttribute('data-tone', 'warning');
  expect(owner.closest('[data-tone]')).toHaveAttribute('data-tone', 'warning');
  expect(table.getByText('Ready').closest('[data-tone]')).toHaveAttribute('data-tone', 'success');
  expect(
    table
      .getAllByText('Expert')
      .find((cell) => cell.closest('td'))
      ?.closest('[data-tone]'),
  ).toHaveAttribute('data-tone', 'info');
});
