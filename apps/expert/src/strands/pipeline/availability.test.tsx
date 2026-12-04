// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network, requestId } from '../../test/network';
import { buildActions } from './pending-actions';

const freshAvailability = {
  weeklyHours: 10,
  timezone: 'UTC',
  availableFrom: null,
  availableUntil: null,
  unavailable: false,
  returnsOn: null,
  confirmedAt: '2026-11-30T10:00:00.000Z',
  stale: false,
  status: 'available',
};
const preferences = {
  channels: ['email'],
  frequency: 'any',
  topics: ['new_projects', 'bring_back', 'reminders'],
};
const quiet: Record<string, unknown> = {
  'jobs.list': { jobs: [], nextCursor: null },
  'onboarding.myOffers': [],
  'onboarding.myProof': {
    identity: { state: 'current', nextAction: null, canContinue: false },
    contract: {
      state: 'current',
      nextAction: null,
      canContinue: false,
      missingDetails: false,
      available: true,
    },
  },
  'projects.myInvitations': { invitations: [] },
  'assessments.listMine': { steps: [], attempts: [], nextCursor: null },
  'applications.mine': { applications: [], nextCursor: null },
  'payouts.myStatus': { status: 'ready', waitingOn: null, method: null },
  'experts.myAvailability': freshAvailability,
  'experts.myContactPreferences': preferences,
  'experts.mySetup': {
    returning: false,
    lastProject: null,
    availability: { state: 'current', confirmedAt: freshAvailability.confirmedAt },
    identity: { state: 'current' },
    bank: { state: 'ready' },
    terms: { state: 'missing' },
    details: { done: true },
    cv: { done: true },
  },
  'experts.myEarnings': {
    earned: [],
    onTheWay: [],
    potential: [],
    breakdown: [],
    primaryCurrency: 'GBP',
  },
  'jobs.eligible': { jobs: [] },
  'assessments.delivery.listMine': { steps: [], attempts: [], nextCursor: null },
  'payouts.myPayments': { items: [], nextCursor: null },
  'onboarding.status': { complete: true },
};

/** Opens the app at `path`; every call after sign-in is answered from `routes` and recorded. */
function open(path: string, routes: Record<string, unknown>) {
  const calls: { procedure: string; body: unknown }[] = [];
  const base = network((p) => ({ data: p === 'auth.me' ? { user: account } : null }));
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const procedure = new URL(String(resource), location.origin).pathname.slice(
      '/api/trpc/'.length,
    );
    if (procedure === 'auth.me') return base(resource, init);
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ procedure, body });
    const answer = { ...quiet, ...routes }[procedure];
    return Response.json(
      { result: { data: typeof answer === 'function' ? answer(body) : answer } },
      { headers: { 'x-request-id': requestId } },
    );
  });
  render(<App router={createAppRouter(createMemoryHistory({ initialEntries: [path] }))} />);
  return calls;
}

describe('availability check-in on Home', () => {
  it('asks "Is your availability still right?" when it is stale, and confirms in place', async () => {
    const calls = open('/home', {
      'experts.mySetup': {
        ...(quiet['experts.mySetup'] as object),
        availability: { state: 'stale', confirmedAt: '2026-09-25T00:00:00.000Z' },
      },
      'experts.confirmMyAvailability': freshAvailability,
    });
    const list = await screen.findByTestId('setup-steps-grid');
    expect(within(list).getByRole('heading', { name: 'Availability' })).toBeInTheDocument();
    expect(within(list).getByRole('link', { name: 'Update' })).toHaveAttribute(
      'href',
      '/profile/availability',
    );
    await userEvent.click(within(list).getByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(calls.map((call) => call.procedure)).toContain('experts.confirmMyAvailability'),
    );
  });

  it('shows four setup cards until the expert asks to see them all', async () => {
    open('/home', {
      'experts.mySetup': {
        ...(quiet['experts.mySetup'] as object),
        availability: { state: 'missing', confirmedAt: null },
        identity: { state: 'missing' },
        bank: { state: 'not_started' },
      },
      'assessments.delivery.listMine': {
        steps: [
          {
            applicationStepId: 'one',
            title: 'Test one',
            stepState: 'available',
            startPath: '/one',
          },
          {
            applicationStepId: 'two',
            title: 'Test two',
            stepState: 'available',
            startPath: '/two',
          },
          {
            applicationStepId: 'three',
            title: 'Test three',
            stepState: 'available',
            startPath: '/three',
          },
        ],
        attempts: [],
        nextCursor: null,
      },
    });

    const list = await screen.findByTestId('setup-steps-grid');
    expect(within(list).getAllByRole('article')).toHaveLength(4);
    expect(screen.queryByRole('button', { name: /setup steps/i })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show all (6)' }));
    expect(within(list).getAllByRole('article')).toHaveLength(6);
    expect(screen.getByRole('button', { name: 'Show fewer' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('says nothing when availability was confirmed recently', () => {
    expect(buildActions({ availability: { stale: false } })).toEqual([]);
    expect(buildActions({ availability: { stale: true } }).map((a) => a.id)).toEqual([
      'availability',
    ]);
  });
});

describe('availability and contact tabs on Profile', () => {
  it('saves "not available right now" with a return date', async () => {
    const calls = open('/profile/availability', {
      'experts.saveMyAvailability': (body: unknown) => ({
        ...freshAvailability,
        ...(body as object),
        status: 'unavailable',
      }),
    });
    const card = await screen.findByRole('form', { name: 'Availability' });
    await userEvent.click(within(card).getByRole('checkbox', { name: /Not available right now/ }));
    const back = within(card).getByLabelText(/Back on/);
    await userEvent.type(back, '2027-01-15');
    await userEvent.click(within(card).getByRole('button', { name: 'Save availability' }));
    await within(card).findByText('Availability saved.');
    const save = calls.find((call) => call.procedure === 'experts.saveMyAvailability');
    expect(save?.body).toEqual({
      weeklyHours: 10,
      timezone: 'UTC',
      availableFrom: null,
      availableUntil: null,
      unavailable: true,
      returnsOn: '2027-01-15',
    });
  });

  it('shows contact channels other than email as coming soon, and says unsubscribe still wins', async () => {
    open('/profile/contact', {});
    const card = await screen.findByRole('form', { name: 'Contact preferences' });
    expect(within(card).getByRole('checkbox', { name: 'Email' })).toBeChecked();
    expect(within(card).getByRole('checkbox', { name: 'WhatsApp (coming soon)' })).toBeDisabled();
    expect(within(card).getByText(/unsubscribe link in any email still stops/)).toBeInTheDocument();
  });
});
