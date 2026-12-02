// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network, requestId } from '../../test/network';
import { buildActions } from './pending-actions';

const noProof = {
  identity: { state: 'current', nextAction: null, canContinue: false },
  contract: {
    state: 'current',
    nextAction: null,
    canContinue: false,
    missingDetails: false,
    available: true,
  },
};
const quiet: Record<string, unknown> = {
  'jobs.list': { jobs: [], nextCursor: null },
  'onboarding.myOffers': [],
  'onboarding.myProof': noProof,
  'projects.myInvitations': { invitations: [] },
  'assessments.listMine': { steps: [], attempts: [], nextCursor: null },
  'applications.mine': { applications: [], nextCursor: null },
  'payouts.myStatus': { status: 'ready', waitingOn: null, method: null },
};

function openHome(routes: Record<string, unknown>) {
  const calls: string[] = [];
  const base = network((path) => ({ data: path === 'auth.me' ? { user: account } : null }));
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const procedure = new URL(String(resource), location.origin).pathname.slice(
      '/api/trpc/'.length,
    );
    if (procedure === 'auth.me') return base(resource, init);
    calls.push(procedure);
    return Response.json(
      { result: { data: { ...quiet, ...routes }[procedure] } },
      { headers: { 'x-request-id': requestId } },
    );
  });
  render(<App router={createAppRouter(createMemoryHistory({ initialEntries: ['/home'] }))} />);
  return calls;
}

const job = {
  id: 'j1',
  title: 'Clinical reviewer',
  pay: { currency: 'GBP', rateUnit: 'hour', minMinor: 9500, maxMinor: 12000 },
  totalMinutes: 55,
  requirements: [],
};

describe('next actions on Home', () => {
  it('says so when nothing is pending', async () => {
    openHome({ 'jobs.list': { jobs: [job], nextCursor: null } });
    await screen.findByText('Clinical reviewer');
    expect(await screen.findByTestId('no-pending-actions')).toHaveTextContent(
      'Nothing needs you right now.',
    );
    expect(screen.getByRole('heading', { name: 'Next actions', level: 2 })).toBeVisible();
    expect(screen.queryByTestId('pending-actions')).toBeNull();
  });

  it('puts several actions above the jobs, most urgent first, each with one button', async () => {
    const calls = openHome({
      'jobs.list': { jobs: [job], nextCursor: null },
      'onboarding.myOffers': [{ id: 'o1', status: 'sent', jobTitle: 'Clinical reviewer' }],
      'onboarding.myProof': {
        ...noProof,
        identity: { state: 'none', nextAction: 'start', canContinue: false },
      },
      'applications.mine': {
        applications: [{ id: 'a1', status: 'draft', jobTitle: 'Legal analyst' }],
        nextCursor: null,
      },
    });
    const list = await screen.findByTestId('pending-actions');
    const titles = within(list)
      .getAllByRole('heading', { level: 3 })
      .map((heading) => heading.textContent);
    expect(titles).toEqual([
      'Answer your offer',
      'Verify your identity',
      'Finish your application',
    ]);
    expect(within(list).getAllByRole('link')).toHaveLength(3);
    expect(
      within(list).getByRole('link', { name: 'Continue your application for Legal analyst' }),
    ).toHaveAttribute('href', '/applications/a1');
    const heading = screen.getByRole('heading', { name: 'Next actions', level: 2 });
    const jobs = screen.getByText('Clinical reviewer');
    expect(heading.compareDocumentPosition(jobs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(calls[0]).toBe('jobs.list');
  });
});

describe('buildActions order', () => {
  it('orders offer, terms, identity, invite, quiz, application, bank', () => {
    const open = { state: 'none', nextAction: 'start', canContinue: false };
    const ids = buildActions({
      offers: [{ id: 'o', status: 'sent', jobTitle: null }],
      proof: {
        identity: open,
        contract: { ...open, missingDetails: false, available: true },
      },
      invitations: [{ id: 'i', status: 'pending', open: true, projectName: 'P' }],
      steps: [{ applicationStepId: 's', title: 'Q', stepState: 'available', startPath: '/x' }],
      applications: [{ id: 'a', status: 'draft', jobTitle: 'J' }],
      payout: { status: 'needs_attention', waitingOn: null },
    }).map((action) => action.id);
    expect(ids).toEqual([
      'offer-o',
      'terms',
      'identity',
      'invite-i',
      'step-s',
      'application-a',
      'bank',
    ]);
  });

  it('asks to verify identity only when a job requires it and no valid check is approved', () => {
    const contract = {
      state: 'current',
      nextAction: 'none',
      canContinue: false,
      missingDetails: false,
      available: true,
    };
    const identityCard = (identity: {
      state: string;
      nextAction: string | null;
      canContinue: boolean;
    }) =>
      buildActions({ proof: { identity, contract } }).find((action) => action.id === 'identity');
    // Required (the API offers Start) and never done.
    expect(identityCard({ state: 'none', nextAction: 'start', canContinue: false })).toMatchObject({
      title: 'Verify your identity',
      button: 'Start check',
      href: '/profile/id-check',
    });
    // Required again because the approved one lapsed.
    expect(
      identityCard({ state: 'expired', nextAction: 'start', canContinue: false })?.text,
    ).toMatch(/expired/);
    // Started and still open.
    expect(
      identityCard({ state: 'open', nextAction: 'continue', canContinue: true }),
    ).toMatchObject({
      button: 'Continue check',
    });
    // Not required: no job needs it, so the API offers nothing.
    expect(identityCard({ state: 'none', nextAction: 'none', canContinue: false })).toBeUndefined();
    expect(
      identityCard({ state: 'expired', nextAction: 'none', canContinue: false }),
    ).toBeUndefined();
    // Approved and still valid, refused (our team decides), or handed in and waiting.
    expect(
      identityCard({ state: 'current', nextAction: 'none', canContinue: false }),
    ).toBeUndefined();
    expect(
      identityCard({ state: 'rejected', nextAction: 'wait_for_team', canContinue: false }),
    ).toBeUndefined();
    expect(
      identityCard({ state: 'waiting', nextAction: 'check_again', canContinue: true }),
    ).toBeUndefined();
  });

  it('skips answered offers, closed invites, locked quizzes and a ready payout', () => {
    expect(
      buildActions({
        offers: [{ id: 'o', status: 'accepted', jobTitle: null }],
        invitations: [{ id: 'i', status: 'pending', open: false, projectName: 'P' }],
        steps: [{ applicationStepId: 's', title: 'Q', stepState: 'locked', startPath: '/x' }],
        applications: [{ id: 'a', status: 'submitted', jobTitle: 'J' }],
        payout: { status: 'ready', waitingOn: null },
      }),
    ).toEqual([]);
  });
});
