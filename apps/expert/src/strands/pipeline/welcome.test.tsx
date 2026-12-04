// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network, requestId } from '../../test/network';
import { buildActions } from './pending-actions';
import { finishLater, forgetFinishLater } from './welcome-state';

type Status = {
  cv: boolean;
  details: boolean;
  complete: boolean;
  done: number;
  nextStep: 'cv' | 'details' | null;
  shouldRedirect: boolean;
};
const status = (cv: boolean, details: boolean, shouldRedirect = !details): Status => ({
  cv,
  details,
  complete: cv && details,
  done: Number(cv) + Number(details),
  nextStep: !cv ? 'cv' : !details ? 'details' : null,
  shouldRedirect,
});

const emptyDetails = {
  details: {
    legalName: null,
    phone: null,
    countryCode: null,
    timezone: null,
    linkedinUrl: null,
    weeklyHoursAvailable: null,
    hourlyRate: null,
  },
  complete: false,
  cv: { state: 'ready', fileId: null, uploadedAt: null },
};
const review = {
  state: 'ready',
  reason: null,
  isDemo: true,
  isPartial: false,
  revision: 3,
  suggestions: [
    {
      id: '0d6c4f7e-6d77-4a8f-9c55-1a7f5f0b2d11',
      field: 'headline',
      status: 'open',
      items: [{ value: 'Clinical pharmacologist', quote: '' }],
    },
    {
      id: '0d6c4f7e-6d77-4a8f-9c55-1a7f5f0b2d12',
      field: 'skills',
      status: 'open',
      items: [
        { value: 'clinical trials', quote: '', label: 'Clinical trials' },
        { value: 'pharmacovigilance', quote: '', label: 'Pharmacovigilance' },
      ],
    },
    {
      id: '0d6c4f7e-6d77-4a8f-9c55-1a7f5f0b2d13',
      field: 'domains',
      status: 'open',
      items: [{ value: 'oncology', quote: '', label: 'Oncology' }],
    },
  ],
};
const quiet: Record<string, unknown> = {
  'outreach.claimInvite': null,
  'experts.dismissWelcome': { dismissed: true },
  'experts.myDetails': emptyDetails,
  'experts.myContactPreferences': {
    channels: ['email'],
    frequency: 'any',
    topics: ['new_projects', 'bring_back', 'reminders'],
  },
  'profiles.listTerms': {
    skills: ['clinical trials', 'pharmacovigilance'],
    domains: ['finance', 'healthcare', 'oncology'],
    labels: { finance: 'Finance', healthcare: 'Healthcare', oncology: 'Oncology' },
  },
  'profiles.getMine': {
    profile: { revision: 3, values: { skills: [], domains: [] } },
    removed: { skills: [], domains: [] },
  },
  'profiles.cvReview': review,
  'jobs.list': { jobs: [], nextCursor: null },
};

type Answer = unknown | ((body: unknown) => unknown);

/** Opens the app at `path`; every call after sign-in is answered from `routes` and recorded. */
function open(path: string, routes: Record<string, Answer>) {
  const calls: { procedure: string; body: unknown }[] = [];
  const base = network((p) => ({ data: p === 'auth.me' ? { user: account } : null }));
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(resource), location.origin);
    const procedure = url.pathname.slice('/api/trpc/'.length);
    if (procedure === 'auth.me') return base(resource, init);
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ procedure, body });
    const answer: Answer = { ...quiet, ...routes }[procedure];
    return Response.json(
      { result: { data: typeof answer === 'function' ? answer(body) : answer } },
      { headers: { 'x-request-id': requestId } },
    );
  });
  const history = createMemoryHistory({ initialEntries: [path] });
  render(<App router={createAppRouter(history)} />);
  return { calls, history };
}

beforeEach(() => forgetFinishLater());

describe('the guided setup at /welcome', () => {
  it('starts a new expert at the CV step, and Skip for now moves on with a note', async () => {
    open('/welcome', { 'onboarding.status': status(false, false) });
    expect(await screen.findByRole('heading', { name: 'Add your CV' })).toBeInTheDocument();
    expect(screen.getByText('Step 1 of 2: Your CV (0 of 2 done)')).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
    expect(screen.getByRole('radio', { name: /Paste the text/ })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Skip for now' }));
    const heading = await screen.findByRole('heading', { name: 'Your details' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByText(/No CV for now/)).toBeInTheDocument();
    expect(screen.getByText('Step 2 of 2: Your details (0 of 2 done)')).toBeInTheDocument();
    // Without a CV the button says it only saves the details.
    expect(screen.getByRole('button', { name: 'Save details' })).toBeInTheDocument();
  });

  it('refuses pasted text that is too short to be a CV', async () => {
    open('/welcome', { 'onboarding.status': status(false, false) });
    await userEvent.click(await screen.findByRole('radio', { name: /Paste the text/ }));
    await userEvent.type(screen.getByLabelText(/Your CV as text/), 'Too short');
    await userEvent.click(screen.getByRole('button', { name: 'Use this text' }));
    expect(screen.getByText(/Paste a little more/)).toBeInTheDocument();
  });

  it('resumes at the details step, prefills from the CV and saves in one go', async () => {
    let state = status(true, false);
    const { calls } = open('/welcome', {
      'onboarding.status': () => state,
      'experts.saveWelcomeDetails': () => ({ complete: true }),
      'profiles.addTerm': () => ({ revision: 4 }),
      'profiles.decideCvSuggestion': (body: unknown) => ({
        suggestionId: (body as { suggestionId: string }).suggestionId,
        status: 'added',
        changed: true,
      }),
      'experts.saveMyContactPreferences': (body: unknown) => {
        state = status(true, true);
        return body;
      },
    });
    expect(await screen.findByRole('heading', { name: 'Your details' })).toBeInTheDocument();
    expect(screen.getByText('Step 2 of 2: Your details (1 of 2 done)')).toBeInTheDocument();

    const form = screen.getByRole('form', { name: 'Your details' });
    await waitFor(() =>
      expect(within(form).getByLabelText(/^Headline/)).toHaveValue('Clinical pharmacologist'),
    );
    expect(within(form).getByLabelText(/^Main field/)).toHaveValue('oncology');
    expect(within(form).getByLabelText(/^Full legal name/)).toHaveValue('Alex Example');

    // One click accepts every suggested skill.
    await userEvent.click(screen.getByRole('button', { name: 'Add all 2 skills' }));
    await screen.findByText('Skills added to your profile.');
    expect(calls.find((call) => call.procedure === 'profiles.decideCvSuggestion')?.body).toEqual({
      suggestionId: '0d6c4f7e-6d77-4a8f-9c55-1a7f5f0b2d12',
      expectedRevision: 3,
      decision: 'accept',
    });

    await userEvent.selectOptions(within(form).getByLabelText(/^Country/), 'GB');
    await userEvent.selectOptions(within(form).getByLabelText(/^Time zone/), 'Europe/London');
    await userEvent.type(within(form).getByLabelText(/^Hours a week/), '12');
    await userEvent.type(within(form).getByLabelText(/^Phone number/), '+44 20 7946 0958');
    await userEvent.click(within(form).getByRole('radio', { name: 'At most once a week' }));
    await userEvent.click(within(form).getByRole('button', { name: 'Save and finish' }));

    const done = await screen.findByRole('heading', { name: 'You’re set up' });
    await waitFor(() => expect(done).toHaveFocus());
    expect(screen.getByRole('link', { name: 'Go to Home' })).toHaveAttribute('href', '/home');
    const body = (name: string) => calls.find((call) => call.procedure === name)?.body;
    expect(body('experts.saveWelcomeDetails')).toEqual({
      legalName: 'Alex Example',
      phone: '+44 20 7946 0958',
      countryCode: 'GB',
      timezone: 'Europe/London',
      weeklyHoursAvailable: 12,
      headline: 'Clinical pharmacologist',
    });
    expect(body('profiles.addTerm')).toEqual({
      expectedRevision: 3,
      field: 'domains',
      tag: 'oncology',
      shown: 'none',
    });
    expect(body('experts.saveMyContactPreferences')).toEqual({
      channels: ['email'],
      topics: ['new_projects', 'bring_back', 'reminders'],
      frequency: 'weekly_digest',
    });
  });

  it('announces missing details and sends nothing', async () => {
    const { calls } = open('/welcome', {
      'onboarding.status': status(true, false),
      'profiles.cvReview': { ...review, state: 'waiting', suggestions: [] },
    });
    const form = await screen.findByRole('form', { name: 'Your details' });
    const name = within(form).getByLabelText(/^Full legal name/);
    // The sign-up name fills it in; the expert removes it.
    await waitFor(() => expect(name).toHaveValue('Alex Example'));
    await userEvent.clear(name);
    await userEvent.click(within(form).getByRole('button', { name: 'Save and finish' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent(/^Check the \d+ fields/);
    await waitFor(() => expect(within(form).getByLabelText(/^Full legal name/)).toHaveFocus());
    expect(calls.some((call) => call.procedure === 'experts.saveWelcomeDetails')).toBe(false);
    expect(screen.getByText(/We’re still reading your CV/)).toBeInTheDocument();
  });

  it('finishes after details without a CV or phone', async () => {
    let state = status(false, false);
    const { calls } = open('/welcome', {
      'onboarding.status': () => state,
      'profiles.getMine': {
        profile: {
          revision: 1,
          values: {
            skills: [],
            domains: [{ value: 'finance', source: { origin: 'expert', evidence: [] } }],
          },
        },
        removed: { skills: [], domains: [] },
      },
      'experts.saveWelcomeDetails': () => ({ complete: true }),
      'experts.saveMyContactPreferences': (body: unknown) => {
        state = status(false, true);
        return body;
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Skip for now' }));
    const form = await screen.findByRole('form', { name: 'Your details' });
    await waitFor(() => expect(within(form).getByLabelText(/^Main field/)).toHaveValue('finance'));
    await userEvent.type(within(form).getByLabelText(/^Headline/), 'Credit risk analyst');
    await userEvent.selectOptions(within(form).getByLabelText(/^Country/), 'GB');
    await userEvent.selectOptions(within(form).getByLabelText(/^Time zone/), 'UTC');
    await userEvent.type(within(form).getByLabelText(/^Hours a week/), '5');
    await userEvent.click(within(form).getByRole('button', { name: 'Save details' }));
    const heading = await screen.findByRole('heading', { name: 'You’re set up' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByRole('link', { name: 'Go to Home' })).toHaveAttribute('href', '/home');
    expect(
      calls.find((call) => call.procedure === 'experts.saveWelcomeDetails')?.body,
    ).toMatchObject({ phone: null, weeklyHoursAvailable: 5 });
  });

  it('opens the done screen for an expert who has already finished', async () => {
    open('/welcome', { 'onboarding.status': status(true, true) });
    expect(await screen.findByRole('heading', { name: 'You’re set up' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'I’ll finish later' })).toBeNull();
  });

  it('I’ll finish later goes Home, where the banner resumes the setup', async () => {
    let state = status(true, false);
    const { history } = open('/welcome', {
      'onboarding.status': () => state,
      'experts.dismissWelcome': () => {
        state = status(true, false, false);
        return { dismissed: true };
      },
    });
    await screen.findByRole('heading', { name: 'Your details' });
    await userEvent.click(screen.getByRole('button', { name: 'I’ll finish later' }));
    const banner = await screen.findByTestId('finish-setup');
    expect(history.location.pathname).toBe('/home');
    expect(
      within(banner).getByRole('heading', { name: 'Finish setting up (1 of 2 done)' }),
    ).toBeInTheDocument();
    expect(
      within(banner).getByRole('link', { name: 'Finish setting up: add your details' }),
    ).toHaveAttribute('href', '/welcome');
  });
});

describe('the Home hook', () => {
  it('sends an unfinished setup to /welcome on a visit', async () => {
    const { history } = open('/home', { 'onboarding.status': status(false, false) });
    await screen.findByRole('heading', { name: 'Add your CV' });
    expect(history.location.pathname).toBe('/welcome');
  });

  it('shows the banner instead after I’ll finish later, counting what is done', async () => {
    finishLater(account.id);
    const { history } = open('/home', { 'onboarding.status': status(false, false) });
    const banner = await screen.findByTestId('finish-setup');
    expect(within(banner).getByRole('heading')).toHaveTextContent(
      'Finish setting up (0 of 2 done)',
    );
    expect(within(banner).getByRole('link')).toHaveTextContent('Start setup');
    expect(history.location.pathname).toBe('/home');
  });

  it('does nothing once the setup is finished', async () => {
    const { history } = open('/home', { 'onboarding.status': status(true, true) });
    await screen.findByRole('heading', { name: 'Home', level: 1 });
    expect(screen.queryByTestId('finish-setup')).toBeNull();
    expect(history.location.pathname).toBe('/home');
  });

  it('puts "Apply to your first project" in the next actions once setup is finished', () => {
    const ids = (sources: Parameters<typeof buildActions>[0]) =>
      buildActions(sources).map((action) => action.id);
    expect(ids({ setup: { complete: true }, applications: [] })).toEqual(['first-project']);
    expect(ids({ setup: { complete: false }, applications: [] })).toEqual([]);
    expect(
      ids({
        setup: { complete: true },
        applications: [{ id: 'a1', status: 'submitted', jobTitle: 'Clinical reviewer' }],
      }),
    ).toEqual([]);
  });

  it('never gates the profile page', async () => {
    const { history } = open('/profile', { 'onboarding.status': status(false, false) });
    await screen.findByRole('heading', { name: 'Profile', level: 1 });
    expect(history.location.pathname).toBe('/profile');
  });
});
