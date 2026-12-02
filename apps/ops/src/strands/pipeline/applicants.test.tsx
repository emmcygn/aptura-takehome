// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';

const applicationId = '0198b3c4-0000-7000-8000-000000000001';
const jobId = '0198b3c4-0000-7000-8000-000000000002';
const expertId = '0198b3c4-0000-7000-8000-000000000003';

function open(path: string, respond: (path: string) => unknown) {
  network((called) => {
    if (called === 'auth.me') return { data: { user: account } };
    return { data: respond(called) };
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
