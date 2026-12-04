// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network, requestId } from '../../test/network';
import { applicationKey, applicationsKey, jobKey } from './application-text';
import {
  beginSharedWrite,
  clearSubmitMarker,
  getSubmitMarker,
  setSubmitMarker,
} from './submit-locks';

function deferred() {
  let resolve: (value: unknown) => void = () => undefined;
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** The apply journey through the real app shell, router and session, with a fake API. */

const applicationId = '5d1a8f49-76b6-4ac5-9d59-3f3d4f8a1b01';
const jobId = '0c64fd0b-2d5e-4a16-8d2e-9b6a4d0f2c11';
const stepId = '7a0e6f0e-3e4c-4d8d-93f4-6d0c5bb0d7a2';

const pay = { currency: 'GBP', rateUnit: 'hour', minMinor: 9500, maxMinor: 12000 };
const job = {
  id: jobId,
  title: 'Clinical reviewer',
  description: 'Review clinical notes.',
  requirements: ['Registered clinician'],
  skills: ['Triage'],
  domains: [],
  pay,
  revision: 3,
  steps: [
    { id: 's1', kind: 'cv', title: null, minutes: 5 },
    { id: 's2', kind: 'details', title: null, minutes: 5 },
    { id: 's3', kind: 'assessment', title: 'Clinical quiz', minutes: 45 },
  ],
  totalMinutes: 55,
  accountPaused: false,
  targetPassRatePct: null,
  expectedUnits: null,
  estimateMinor: null,
  estimateCurrency: null,
  apply: { mode: 'start', applicationId: null },
};

const application = {
  id: applicationId,
  jobId,
  jobTitle: job.title,
  status: 'draft',
  createdAt: '2026-12-01T10:00:00.000000Z',
  submittedAt: null,
  steps: [
    { id: 's1', kind: 'cv', title: null, state: 'passed', carriedOver: false },
    { id: 's2', kind: 'details', title: null, state: 'passed', carriedOver: false },
    { id: stepId, kind: 'assessment', title: 'Clinical quiz', state: 'locked', carriedOver: false },
  ],
  next: { owner: 'expert', code: 'submit', stepId: null },
  quizAvailable: true,
  declineReason: null,
  submittedCv: null,
  canWithdraw: true,
};

const completeDetails = {
  details: {
    legalName: 'Ada Lovelace',
    phone: '+44 20 7946 0958',
    countryCode: 'GB',
    timezone: 'Europe/London',
    linkedinUrl: null,
    weeklyHoursAvailable: 12,
    hourlyRate: null,
  },
  complete: true,
  cv: { state: 'ready', fileId: 'f1', uploadedAt: '2026-11-30T10:00:00.000000Z' },
};

/** Makes the fake API answer with this error. */
class Fail {
  constructor(
    readonly reason: string,
    readonly status = 412,
  ) {}
}
const fail = (reason: string, status?: number) => new Fail(reason, status);

/** What each procedure answers: a value, a `fail(...)`, or a function that picks one. */
type Routes = Record<string, unknown>;

function open(path: string, routes: Routes) {
  const calls: { path: string; input: unknown }[] = [];
  const base = network((procedure, input) => {
    calls.push({ path: procedure, input });
    return procedure === 'auth.me' ? { data: { user: account } } : { data: null };
  });
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(resource), location.origin);
    const procedure = url.pathname.slice('/api/trpc/'.length);
    if (procedure === 'auth.me') return base(resource, init);
    const raw = init?.body ?? url.searchParams.get('input');
    const input: unknown = typeof raw === 'string' ? JSON.parse(raw) : undefined;
    calls.push({ path: procedure, input });
    const route = routes[procedure];
    const answer: unknown =
      typeof route === 'function' ? await Reflect.apply(route, undefined, [input]) : route;
    if (answer instanceof Fail) {
      const code =
        answer.status === 404
          ? 'NOT_FOUND'
          : answer.status === 403
            ? 'FORBIDDEN'
            : 'PRECONDITION_FAILED';
      return Response.json(
        {
          error: {
            code: -32003,
            message: 'failed',
            data: {
              code,
              httpStatus: answer.status,
              path: procedure,
              reason: answer.reason,
              requestId,
            },
          },
        },
        { status: answer.status, headers: { 'x-request-id': requestId } },
      );
    }
    return Response.json({ result: { data: answer } }, { headers: { 'x-request-id': requestId } });
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  return { router, calls };
}

const draftRoutes = (extra: Routes = {}): Routes => ({
  'applications.get': application,
  'jobs.get': { ...job, apply: { mode: 'continue', applicationId } },
  'experts.myDetails': completeDetails,
  ...extra,
});

describe('opportunities', () => {
  it('shows the exact pay, the time and a link, and pages on request', async () => {
    const second = {
      ...job,
      id: 'b2',
      title: 'Second job',
      pay: { ...pay, minMinor: 100, maxMinor: null },
    };
    open('/opportunities', {
      'jobs.list': (input: unknown) =>
        typeof input !== 'object' || input === null || !('cursor' in input)
          ? {
              jobs: [{ ...job, totalMinutes: 55 }],
              nextCursor: { publishedAt: '2026-12-01T10:00:00.000000Z', id: jobId },
            }
          : { jobs: [second], nextCursor: null },
    });
    const card = (await screen.findByText('Clinical reviewer')).closest('li');
    if (card === null) throw new Error('Missing card');
    expect(within(card).getByText('£95–£120 per hour')).toBeVisible();
    expect(within(card).getByText('Time to complete: About 55 min')).toBeVisible();
    expect(within(card).getByRole('link', { name: 'View Clinical reviewer' })).toHaveAttribute(
      'href',
      `/opportunities/${jobId}`,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Show more jobs' }));
    expect(await screen.findByText('Second job')).toBeVisible();
  });

  it('says so when there are no jobs, and retries after an error', async () => {
    let attempt = 0;
    open('/opportunities', {
      'jobs.list': () => {
        attempt += 1;
        return attempt === 1 ? fail('internal_error', 503) : { jobs: [], nextCursor: null };
      },
    });
    expect(await screen.findByText('Could not load opportunities')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No open projects right now.')).toBeVisible();
  });
});

describe('an opportunity', () => {
  it('shows selectivity, the work estimate and private practice link when available', async () => {
    open(`/opportunities/${jobId}`, {
      'jobs.get': {
        ...job,
        targetPassRatePct: 15,
        expectedUnits: 15,
        estimateMinor: 135_000,
        estimateCurrency: 'GBP',
      },
    });
    const panel = (await screen.findByRole('heading', { name: 'How selective is this?' })).closest(
      'section',
    );
    if (panel === null) throw new Error('Missing selectivity panel');
    expect(
      within(panel).getByText("About 15 in 100 people pass this project's test."),
    ).toBeVisible();
    expect(within(panel).getByText('up to £1,350 for ~15 hours')).toBeVisible();
    expect(within(panel).getByRole('link', { name: 'Practice first' })).toHaveAttribute(
      'href',
      `/opportunities/${jobId}/practice`,
    );
  });

  it('omits unavailable selectivity and estimate copy but still offers practice', async () => {
    open(`/opportunities/${jobId}`, { 'jobs.get': job });
    const panel = (await screen.findByRole('heading', { name: 'How selective is this?' })).closest(
      'section',
    );
    if (panel === null) throw new Error('Missing selectivity panel');
    expect(within(panel).queryByText(/in 100 people pass/)).toBeNull();
    expect(within(panel).queryByText(/up to .* for ~/)).toBeNull();
    expect(within(panel).getByRole('link', { name: 'Practice first' })).toBeVisible();
  });

  it('shows the steps with their times and starts an application', async () => {
    const { router, calls } = open(`/opportunities/${jobId}`, {
      'jobs.get': job,
      'applications.start': { applicationId },
      ...draftRoutes({ 'jobs.get': job }),
    });
    expect(await screen.findByText('Steps (About 55 min in total)')).toBeVisible();
    expect(screen.getByText('Clinical quiz (About 45 min)')).toBeVisible();
    expect(screen.queryByText(/account is paused/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Start application' }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/applications/${applicationId}`),
    );
    expect(calls.filter(({ path }) => path === 'applications.start')).toHaveLength(1);
  });

  it('applies with the saved profile in one click and opens the application', async () => {
    const { router, calls } = open(`/opportunities/${jobId}`, {
      'jobs.get': job,
      'applications.quickApplyStatus': { available: true, reason: null },
      'applications.quickApply': { applicationId, status: 'in_assessment' },
      ...draftRoutes({ 'jobs.get': job }),
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Apply with saved profile' }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/applications/${applicationId}`),
    );
    expect(calls.filter(({ path }) => path === 'applications.quickApply')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Start application' })).toBeNull();
  });

  it('says the account is paused before the Apply action, which still works', async () => {
    open(`/opportunities/${jobId}`, { 'jobs.get': { ...job, accountPaused: true } });
    const note = await screen.findByText(
      "Your account is paused. You can apply, but you can't start the quiz until the Aptura team makes your account active again.",
    );
    const apply = screen.getByRole('button', { name: 'Start application' });
    expect(apply).toBeEnabled();
    expect(note.compareDocumentPosition(apply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    ['closed', 'This job is closed to new applications.'],
    ['paused', 'This job is paused. You can apply if it opens again.'],
    [
      'blocked',
      'Your account cannot apply right now. experts@aptura.example is a demo placeholder and is not monitored.',
    ],
  ])('explains a %s job and offers no Start button', async (mode, text) => {
    open(`/opportunities/${jobId}`, {
      'jobs.get': { ...job, apply: { mode, applicationId: null } },
    });
    expect(await screen.findByText(text)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Start application' })).toBeNull();
  });

  it('takes an expert who already applied to their application', async () => {
    const { router } = open(`/opportunities/${jobId}`, {
      'jobs.get': (() => {
        let reads = 0;
        return () => {
          reads += 1;
          return reads === 1 ? job : { ...job, apply: { mode: 'applied', applicationId } };
        };
      })(),
      'applications.start': fail('already_applied', 409),
      'applications.get': application,
      'experts.myDetails': completeDetails,
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Start application' }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/applications/${applicationId}`),
    );
  });

  it('says the job is unavailable when it is not found', async () => {
    open(`/opportunities/${jobId}`, { 'jobs.get': fail('not_found', 404) });
    expect(await screen.findByText('This job is unavailable')).toBeVisible();
  });
});

describe('submitting', () => {
  it('sends the revision that was on screen, then shows the status', async () => {
    let submitted = false;
    const { calls } = open(
      `/applications/${applicationId}`,
      draftRoutes({
        'applications.submit': () => {
          submitted = true;
          return { applicationId, status: 'submitted' };
        },
        'applications.get': () =>
          submitted
            ? {
                ...application,
                status: 'submitted',
                next: { owner: 'expert', code: 'take_test', stepId },
                quizAvailable: true,
              }
            : application,
      }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Submit application' }));
    expect(await screen.findByText('Your turn: take the assessment.')).toBeVisible();
    expect(calls.find(({ path }) => path === 'applications.submit')?.input).toEqual({
      applicationId,
      revision: 3,
      cvFileId: completeDetails.cv.fileId,
      details: completeDetails.details,
    });
    expect(screen.queryByRole('button', { name: 'Submit application' })).toBeNull();
  });

  it('shows the new terms after job_changed and waits for a new click', async () => {
    let reads = 0;
    let submits = 0;
    const { calls } = open(
      `/applications/${applicationId}`,
      draftRoutes({
        'jobs.get': () => {
          reads += 1;
          return {
            ...job,
            revision: reads === 1 ? 3 : 4,
            pay: reads === 1 ? pay : { ...pay, rateUnit: 'task' },
            apply: { mode: 'continue', applicationId },
          };
        },
        'applications.submit': () => {
          submits += 1;
          return submits === 1 ? fail('job_changed', 409) : { applicationId, status: 'submitted' };
        },
      }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Submit application' }));
    expect(
      await screen.findByText('This job has changed. Review the new details, then submit again.'),
    ).toBeVisible();
    expect(screen.getByText('Pay before: £95–£120 per hour')).toBeVisible();
    expect(screen.getByText('Pay now: £95–£120 per task')).toBeVisible();
    expect(submits).toBe(1);
    await userEvent.click(screen.getByRole('button', { name: 'Submit application' }));
    await waitFor(() => expect(submits).toBe(2));
    const shown = { cvFileId: completeDetails.cv.fileId, details: completeDetails.details };
    expect(
      calls.filter(({ path }) => path === 'applications.submit').map(({ input }) => input),
    ).toEqual([
      { applicationId, revision: 3, ...shown },
      { applicationId, revision: 4, ...shown },
    ]);
  });

  it('shows the saved application after already_applied', async () => {
    let applied = false;
    open(
      `/applications/${applicationId}`,
      draftRoutes({
        'applications.submit': () => {
          applied = true;
          return fail('already_applied', 409);
        },
        'applications.get': () =>
          applied
            ? {
                ...application,
                status: 'submitted',
                next: { owner: 'ops', code: 'review', stepId: null },
              }
            : application,
      }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Submit application' }));
    expect(
      await screen.findByText(
        'Our team is reviewing your application. You do not need to do anything.',
      ),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Submit application' })).toBeNull();
  });

  it.each([
    ['stale_state', 409, 'This has changed. Check the latest details and try again.'],
    ['job_closed', 412, 'This job is closed to new applications.'],
    ['job_paused', 412, 'This job is paused. You can apply if it opens again.'],
    [
      'account_blocked',
      403,
      'Your account cannot apply right now. experts@aptura.example is a demo placeholder and is not monitored.',
    ],
    ['steps_unfinished', 412, 'Add your CV and complete your details, then submit.'],
  ])('explains %s', async (reason, status, text) => {
    open(
      `/applications/${applicationId}`,
      draftRoutes({ 'applications.submit': fail(reason, status) }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Submit application' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
  });

  // Changed results. `application_cv_busy` and `details_incomplete` used to be shown as plain
  // refusals. Neither is on the Submit list of reasons that prove nothing was saved, so both are
  // uncertain. The API can return `application_cv_busy` (`errors.ts`, from the CV trigger), but
  // Submit already holds the user's lock, so it is not a normal result here.
  it.each([
    ['application_cv_busy', 409],
    ['details_incomplete', 412],
    ['some_unknown_reason', 412],
  ])('treats %s as uncertain, not as a refusal', async (reason, status) => {
    const { calls } = open(
      `/applications/${applicationId}`,
      draftRoutes({ 'applications.submit': fail(reason, status) }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Submit application' }));
    expect(await screen.findByText(/may have been submitted/)).toBeVisible();
    expect(calls.filter(({ path }) => path === 'applications.submit')).toHaveLength(1);
  });

  it('cannot be submitted twice at once', async () => {
    let release: () => void = () => undefined;
    let submits = 0;
    open(
      `/applications/${applicationId}`,
      draftRoutes({
        'applications.submit': () => {
          submits += 1;
          return new Promise((resolve) => {
            release = () => resolve({ applicationId, status: 'submitted' });
          });
        },
      }),
    );
    const user = userEvent.setup();
    await user.dblClick(
      await screen.findByRole('button', { name: /Submit application|Submitting/ }),
    );
    expect(submits).toBe(1);
    await act(async () => release());
  });
});

describe('the application page states', () => {
  it('shows not found, and an error with a retry', async () => {
    open(`/applications/${applicationId}`, { 'applications.get': fail('not_found', 404) });
    expect(await screen.findByText('This application is unavailable')).toBeVisible();
  });

  it('retries a failed load', async () => {
    let attempt = 0;
    open(
      `/applications/${applicationId}`,
      draftRoutes({
        'applications.get': () => {
          attempt += 1;
          return attempt === 1 ? fail('database_unavailable', 503) : application;
        },
      }),
    );
    expect(await screen.findByText('Could not load your application')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Submit application' })).toBeVisible();
  });

  it('keeps the page and typed text when a refresh fails, and drops it when it is gone', async () => {
    let state: 'ok' | 'down' | 'gone' = 'ok';
    open(
      `/applications/${applicationId}`,
      draftRoutes({
        'experts.myDetails': {
          ...completeDetails,
          details: { ...completeDetails.details, legalName: null },
          complete: false,
        },
        'applications.get': () =>
          state === 'ok'
            ? application
            : state === 'down'
              ? fail('database_unavailable', 503)
              : fail('not_found', 404),
      }),
    );
    const name = await screen.findByLabelText(/Legal name/);
    await userEvent.type(name, 'Ada');
    state = 'down';
    fireEvent(window, new Event('focus'));
    expect(
      await screen.findByText('We could not check for changes. This may be out of date.'),
    ).toBeVisible();
    expect(screen.getByLabelText(/Legal name/)).toHaveValue('Ada');
    expect(screen.getByRole('heading', { name: 'Clinical reviewer', level: 2 })).toBeVisible();

    state = 'gone';
    fireEvent(window, new Event('focus'));
    expect(await screen.findByText('This application is unavailable')).toBeVisible();
    expect(screen.queryByLabelText(/Legal name/)).toBeNull();
  });

  it.each([401, 403, 404, 410])(
    'drops the application when a refresh returns %s, and a later 503 brings nothing back',
    async (status) => {
      let state: 'ok' | 'gone' | 'down' = 'ok';
      const { router, calls } = open(
        `/applications/${applicationId}`,
        draftRoutes({
          'applications.get': () =>
            state === 'ok'
              ? application
              : state === 'gone'
                ? fail('not_found', status)
                : fail('database_unavailable', 503),
        }),
      );
      await screen.findByRole('button', { name: 'Submit application' });
      state = 'gone';
      fireEvent(window, new Event('focus'));
      expect(await screen.findByText('This application is unavailable')).toBeVisible();
      const queryClient = router.options.context.session.getSnapshot().scope.queryClient;
      expect(queryClient.getQueryData(applicationKey(applicationId))).toBeUndefined();
      expect(screen.queryByRole('heading', { name: 'Clinical reviewer', level: 2 })).toBeNull();
      const reads = calls.filter(({ path }) => path === 'applications.get').length;
      // A later server error, and more refreshes, neither bring the page back nor read again.
      state = 'down';
      fireEvent(window, new Event('focus'));
      fireEvent(document, new Event('visibilitychange'));
      await act(async () => {});
      expect(screen.getByText('This application is unavailable')).toBeVisible();
      expect(screen.queryByRole('heading', { name: 'Clinical reviewer', level: 2 })).toBeNull();
      expect(queryClient.getQueryData(applicationKey(applicationId))).toBeUndefined();
      expect(calls.filter(({ path }) => path === 'applications.get')).toHaveLength(reads);
    },
  );

  it('does not restart a slow read every time it polls', async () => {
    const timer = vi.spyOn(window, 'setInterval');
    const slow = deferred();
    let reads = 0;
    open(
      `/applications/${applicationId}`,
      draftRoutes({
        'applications.get': () => {
          reads += 1;
          return reads === 1
            ? {
                ...application,
                status: 'submitted',
                next: { owner: 'system', code: 'updating', stepId },
              }
            : slow.promise;
        },
      }),
    );
    await screen.findByText('We are updating your application. You do not need to do anything.');
    const poll = timer.mock.calls.find(([, delay]) => delay === 2_000)?.[0];
    if (typeof poll !== 'function') throw new Error('Missing poll');
    act(() => poll());
    await waitFor(() => expect(reads).toBe(2));
    // Two more rounds while the second read is still running.
    act(() => poll());
    act(() => poll());
    await act(async () => {});
    expect(reads).toBe(2);
    await act(async () => slow.resolve(application));
  });

  it('says the account is paused before Submit, and Submit still works', async () => {
    open(
      `/applications/${applicationId}`,
      draftRoutes({
        'jobs.get': { ...job, accountPaused: true, apply: { mode: 'continue', applicationId } },
      }),
    );
    expect(
      await screen.findByText(
        "Your account is paused. You can apply, but you can't start the quiz until the Aptura team makes your account active again.",
      ),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Submit application' })).toBeEnabled();
  });

  it('asks before withdrawing, and says it is final', async () => {
    open(`/applications/${applicationId}`, draftRoutes());
    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw application' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(
      'This is final. You cannot apply for Clinical reviewer again.',
    );
  });
});

describe('Submit markers and the account-wide lock', () => {
  const reviewing = {
    ...application,
    status: 'submitted',
    next: { owner: 'ops', code: 'review', stepId: null },
  };
  const otherId = '9a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d';
  const asked = (input: unknown) =>
    typeof input === 'object' && input !== null && 'applicationId' in input
      ? String(input.applicationId)
      : applicationId;
  const listRoute = {
    'applications.mine': {
      applications: [
        {
          id: applicationId,
          jobId,
          jobTitle: job.title,
          status: 'draft',
          createdAt: application.createdAt,
          submittedAt: null,
          next: application.next,
          quizAvailable: true,
        },
      ],
      nextCursor: null,
    },
  };
  const submitCount = (calls: { path: string }[]) =>
    calls.filter(({ path }) => path === 'applications.submit').length;
  const submitControl = () => screen.getByRole('button', { name: 'Submit application' });
  const expectLocked = () => {
    expect(screen.getByLabelText(/Legal name/)).toBeDisabled();
    expect(screen.getByLabelText('Your CV')).toBeDisabled();
    expect(submitControl()).toHaveAttribute('aria-disabled', 'true');
  };
  const clientOf = (router: ReturnType<typeof open>['router']) =>
    router.options.context.session.getSnapshot().scope.queryClient;

  it.each([
    ['worked', () => ({ applicationId, status: 'submitted' })],
    ['said already_applied', () => fail('already_applied', 409)],
  ])(
    'keeps every lock after Submit %s until a completed read shows it is no longer a draft',
    async (_label, submit) => {
      let read: 'draft' | 'down' | 'done' = 'draft';
      const { calls } = open(
        `/applications/${applicationId}`,
        draftRoutes({
          ...listRoute,
          'applications.submit': submit,
          'applications.get': () =>
            read === 'draft'
              ? application
              : read === 'down'
                ? fail('database_unavailable', 503)
                : reviewing,
        }),
      );
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: 'Submit application' }));
      // The read after Submit comes back as a draft: nothing is released.
      expect(await screen.findByText(/could not yet confirm what happened/)).toBeVisible();
      expectLocked();
      expect(screen.getByRole('button', { name: 'Withdraw application' })).toBeDisabled();
      // A failed read does not release anything either, and Check again ends by itself.
      read = 'down';
      const reads = calls.filter(({ path }) => path === 'applications.get').length;
      await user.click(screen.getByRole('button', { name: 'Check again' }));
      await waitFor(() =>
        expect(calls.filter(({ path }) => path === 'applications.get').length).toBeGreaterThan(
          reads,
        ),
      );
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled(),
      );
      expectLocked();
      // Leaving and coming back does not release it, and sends nothing.
      await user.click(screen.getAllByRole('link', { name: 'Applications' })[0] as HTMLElement);
      await user.click(
        await screen.findByRole('link', { name: 'Open your application for Clinical reviewer' }),
      );
      read = 'draft';
      await screen.findByText(/could not yet confirm what happened/);
      expectLocked();
      expect(submitCount(calls)).toBe(1);
      // Only a completed read that shows it is not a draft releases the locks.
      read = 'done';
      await user.click(screen.getByRole('button', { name: 'Check again' }));
      expect(await screen.findByText(/reviewing your application/)).toBeVisible();
      expect(screen.queryByText(/could not yet confirm/)).toBeNull();
    },
  );

  it('shows the uncertain message and Check again whatever the job and next step say', async () => {
    let job503 = false;
    let closed = false;
    const { calls } = open(
      `/applications/${applicationId}`,
      draftRoutes({
        'applications.submit': fail('database_unavailable', 503),
        'jobs.get': () =>
          job503
            ? fail('database_unavailable', 503)
            : { ...job, apply: { mode: closed ? 'closed' : 'continue', applicationId } },
      }),
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Submit application' }));
    expect(await screen.findByText(/may have been submitted/)).toBeVisible();
    expect(
      screen.getAllByText(/experts@aptura.example is a demo placeholder and is not monitored/)
        .length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(/reload|sign out/i)).toBeNull();
    for (const change of [
      () => {
        closed = true;
      },
      () => {
        job503 = true;
      },
    ]) {
      change();
      fireEvent(window, new Event('focus'));
      await waitFor(() =>
        expect(calls.filter(({ path }) => path === 'jobs.get').length).toBeGreaterThan(1),
      );
      await act(async () => {});
      expect(screen.getByText(/may have been submitted/)).toBeVisible();
      expect(screen.getByRole('button', { name: 'Check again' })).toBeVisible();
      expect(screen.queryByText(/closed before you submitted/)).toBeNull();
    }
  });

  it('locks Profile and another draft, and Profile follows a marker as it changes', async () => {
    const { router, calls } = open('/profile', {
      ...draftRoutes(),
      'applications.get': (input: unknown) => ({ ...application, id: asked(input) }),
    });
    await screen.findByLabelText(/Legal name/);
    expect(screen.getByLabelText(/Legal name/)).toBeEnabled();
    const queryClient = clientOf(router);
    // A Submit for some application starts: the open page locks, with a reason.
    act(() =>
      setSubmitMarker(queryClient, account.id, applicationId, {
        phase: 'sent',
        attempt: 'one',
      }),
    );
    expect(screen.getByLabelText(/Legal name/)).toBeDisabled();
    expect(screen.getByLabelText('Your CV')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save details' })).toBeDisabled();
    expect(screen.getAllByText(/while a Submit is waiting for its answer/).length).toBeGreaterThan(
      0,
    );
    // An older attempt cannot release a newer marker.
    act(() => clearSubmitMarker(queryClient, account.id, applicationId, 'zero'));
    expect(screen.getByLabelText(/Legal name/)).toBeDisabled();
    // A different application's marker releases nothing of this one.
    act(() => clearSubmitMarker(queryClient, account.id, otherId));
    expect(screen.getByLabelText(/Legal name/)).toBeDisabled();
    // Another draft is locked too, but its own Submit is not made to look blocked.
    await act(() => router.navigate({ to: `/applications/${otherId}` }));
    await screen.findByRole('button', { name: 'Submit application' });
    expectLockedForms();
    expect(submitControl()).not.toHaveAttribute('aria-disabled', 'true');
    await act(() => router.navigate({ to: '/profile' }));
    await screen.findByLabelText(/Legal name/);
    expect(screen.getByLabelText(/Legal name/)).toBeDisabled();
    // The matching attempt releases it, and the open page unlocks.
    act(() => clearSubmitMarker(queryClient, account.id, applicationId, 'one'));
    expect(screen.getByLabelText(/Legal name/)).toBeEnabled();
    expect(calls.filter(({ path }) => path === 'experts.saveMyDetails')).toHaveLength(0);
  });

  it('leaves Profile open when only another account has a marker', async () => {
    const { router } = open('/profile', draftRoutes());
    await screen.findByLabelText(/Legal name/);
    const queryClient = clientOf(router);
    // A marker for another account's key is not this account's lock.
    act(() =>
      setSubmitMarker(queryClient, 'someone-else', applicationId, { phase: 'sent', attempt: 'x' }),
    );
    expect(screen.getByLabelText(/Legal name/)).toBeEnabled();
  });

  it('blocks Submit while a details save or CV upload runs on any page', async () => {
    const { router, calls } = open(`/applications/${applicationId}`, draftRoutes());
    await screen.findByRole('button', { name: 'Submit application' });
    const queryClient = clientOf(router);
    let end = () => {};
    act(() => {
      end = beginSharedWrite(queryClient, account.id);
    });
    expect(submitControl()).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText(/Your details or CV are being saved. Wait/)).toBeVisible();
    const user = userEvent.setup();
    submitControl().focus();
    await user.click(submitControl());
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(submitCount(calls)).toBe(0);
    act(() => end());
    expect(submitControl()).not.toHaveAttribute('aria-disabled', 'true');
  });

  const expectLockedForms = () => {
    expect(screen.getByLabelText(/Legal name/)).toBeDisabled();
    expect(screen.getByLabelText('Your CV')).toBeDisabled();
  };

  it('says it is still waiting while Submit runs, and can check, without saying it was lost', async () => {
    const answer = deferred();
    const { calls } = open(
      `/applications/${applicationId}`,
      draftRoutes({ 'applications.submit': () => answer.promise }),
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Submit application' }));
    await waitFor(() => expect(submitCount(calls)).toBe(1));
    expect(await screen.findByText(/still waiting for the answer/)).toBeVisible();
    expect(screen.queryByText(/did not get an answer|may have been submitted/)).toBeNull();
    // The button has another name while Submit runs, and is blocked then too.
    const expectWaiting = () => {
      expectLockedForms();
      expect(screen.getByRole('button', { name: 'Submitting…' })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
    };
    expectWaiting();
    // Checking reads the application. A draft releases nothing, and nothing is sent again.
    const reads = calls.filter(({ path }) => path === 'applications.get').length;
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() =>
      expect(calls.filter(({ path }) => path === 'applications.get')).toHaveLength(reads + 1),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled());
    expectWaiting();
    expect(screen.getByText(/still waiting for the answer/)).toBeVisible();
    // Once the answer is known to be lost, the words say so.
    await act(async () => answer.resolve(fail('database_unavailable', 503)));
    expect(
      await screen.findByText(/may have been submitted. We did not get an answer/),
    ).toBeVisible();
    await screen.findByRole('button', { name: 'Submit application' });
    expectLocked();
    expect(submitCount(calls)).toBe(1);
  });

  it.each([
    ['success', { applicationId, status: 'submitted' }],
    ['already_applied', fail('already_applied', 409)],
  ])('a late %s cannot bring back a marker that a newer read has cleared', async (_label, late) => {
    const answer = deferred();
    let read: () => unknown = () => application;
    const { router, calls } = open(
      `/applications/${applicationId}`,
      draftRoutes({
        'applications.submit': () => answer.promise,
        'applications.get': () => read(),
      }),
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Submit application' }));
    await waitFor(() => expect(submitCount(calls)).toBe(1));
    read = () => reviewing;
    await user.click(await screen.findByRole('button', { name: 'Check again' }));
    expect(await screen.findByText(/reviewing your application/)).toBeVisible();
    const cache = clientOf(router);
    expect(getSubmitMarker(cache, account.id, applicationId)).toBeUndefined();

    // Every later read fails, so no read can hide a marker that came back.
    read = () => fail('database_unavailable', 503);
    const reads = calls.filter(({ path }) => path === 'applications.get').length;
    await act(async () => answer.resolve(late));
    // The page reads again only after it has handled the late answer.
    await waitFor(() =>
      expect(calls.filter(({ path }) => path === 'applications.get').length).toBeGreaterThan(reads),
    );
    expect(getSubmitMarker(cache, account.id, applicationId)).toBeUndefined();
    await act(() => router.navigate({ to: '/profile' }));
    expect(await screen.findByLabelText(/Legal name/)).toBeEnabled();
  });

  it('clears a late marker when a new read shows the same final status again', async () => {
    const { router } = open(
      `/applications/${applicationId}`,
      draftRoutes({ 'applications.get': reviewing }),
    );
    expect(await screen.findByText(/reviewing your application/)).toBeVisible();
    const cache = clientOf(router);
    // As when Submit is sent just as a refresh shows that another tab has submitted it.
    act(() =>
      setSubmitMarker(cache, account.id, applicationId, { phase: 'uncertain', attempt: 'one' }),
    );
    expect(getSubmitMarker(cache, account.id, applicationId)).toBeDefined();
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(getSubmitMarker(cache, account.id, applicationId)).toBeUndefined());
  });

  it('rechecks the marker when Withdraw is confirmed, if it was set after the dialog opened', async () => {
    const { router, calls } = open(`/applications/${applicationId}`, draftRoutes());
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Withdraw application' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    act(() =>
      setSubmitMarker(clientOf(router), account.id, applicationId, {
        phase: 'sent',
        attempt: 'one',
      }),
    );
    await user.click(dialog.getByRole('button', { name: 'Withdraw application' }));
    expect(await dialog.findByText(/cannot be withdrawn yet/)).toBeVisible();
    expect(calls.filter(({ path }) => path === 'applications.withdraw')).toHaveLength(0);
  });

  it('never says that a lost Withdraw worked, and reads the application again', async () => {
    const { calls } = open(
      `/applications/${applicationId}`,
      draftRoutes({ 'applications.withdraw': fail('database_unavailable', 503) }),
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Withdraw application' }));
    const reads = calls.filter(({ path }) => path === 'applications.get').length;
    const dialog = within(await screen.findByRole('alertdialog'));
    await user.click(dialog.getByRole('button', { name: 'Withdraw application' }));
    // Changed result. "Please try again" was wrong, because the first one may still run.
    expect(await dialog.findByText(/may still be withdrawn/)).toBeVisible();
    await waitFor(() =>
      expect(calls.filter(({ path }) => path === 'applications.get').length).toBeGreaterThan(reads),
    );
    expect(screen.queryByText(/withdrew|was withdrawn|been withdrawn/i)).toBeNull();
    expect(calls.filter(({ path }) => path === 'applications.withdraw')).toHaveLength(1);
  });

  it('locks Profile and another draft during a real Submit, and sends nothing from them', async () => {
    const answer = deferred();
    const { router, calls } = open(
      `/applications/${applicationId}`,
      draftRoutes({
        'applications.submit': () => answer.promise,
        'applications.get': (input: unknown) => ({ ...application, id: asked(input) }),
      }),
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Submit application' }));
    await waitFor(() => expect(submitCount(calls)).toBe(1));
    const writes = () =>
      calls.filter(({ path }) =>
        ['experts.saveMyDetails', 'files.requestUpload', 'experts.attachCv'].includes(path),
      );
    const tryEverything = async () => {
      expectLockedForms();
      const name = screen.getByLabelText<HTMLInputElement>(/Legal name/);
      const form = name.form;
      if (form === null) throw new Error('Missing form');
      fireEvent.change(name, { target: { value: 'Someone else' } });
      fireEvent.submit(form);
      fireEvent.change(screen.getByLabelText('Your CV'), {
        target: { files: [new File(['%PDF'], 'new.pdf', { type: 'application/pdf' })] },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Upload CV' }));
      await act(async () => {});
      expect(screen.getByLabelText(/Legal name/)).toHaveValue('Ada Lovelace');
      expect(screen.queryByText(/new\.pdf/)).toBeNull();
    };
    await tryEverything();
    await act(() => router.navigate({ to: '/profile', ignoreBlocker: true }));
    await screen.findByLabelText(/Legal name/);
    await tryEverything();
    await act(() => router.navigate({ to: `/applications/${otherId}` }));
    await screen.findByRole('button', { name: 'Submit application' });
    await tryEverything();
    // The lost answer keeps all of it locked.
    await act(async () => answer.resolve(fail('database_unavailable', 503)));
    await waitFor(() =>
      expect(getSubmitMarker(clientOf(router), account.id, applicationId)?.phase).toBe('uncertain'),
    );
    await tryEverything();
    expect(writes()).toEqual([]);
    // Without the marker the same save goes out, so this test could see one.
    act(() => clearSubmitMarker(clientOf(router), account.id, applicationId));
    await user.type(screen.getByLabelText(/Legal name/), ' King');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(writes()).toHaveLength(1));
  });

  it.each(['job_closed', 'job_paused', 'job_changed', 'steps_unfinished', 'stale_state'])(
    'a definite %s releases every lock, even when the reads after it fail',
    async (reason) => {
      let down = false;
      const { router, calls } = open(
        `/applications/${applicationId}`,
        draftRoutes({
          'applications.submit': () => {
            down = true;
            return fail(reason, reason === 'job_changed' || reason === 'stale_state' ? 409 : 412);
          },
          'applications.get': () => (down ? fail('database_unavailable', 503) : application),
          'jobs.get': () =>
            down
              ? fail('database_unavailable', 503)
              : { ...job, apply: { mode: 'continue', applicationId } },
        }),
      );
      await userEvent.click(await screen.findByRole('button', { name: 'Submit application' }));
      await waitFor(() =>
        expect(getSubmitMarker(clientOf(router), account.id, applicationId)).toBeUndefined(),
      );
      expect(await screen.findByLabelText(/Legal name/)).toBeEnabled();
      expect(screen.getByLabelText('Your CV')).toBeEnabled();
      expect(screen.queryByText(/may have been submitted|could not yet confirm/)).toBeNull();
      expect(submitCount(calls)).toBe(1);
    },
  );

  it('treats not_found after Submit as uncertain, because a plain 404 looks the same', async () => {
    const { router, calls } = open(
      `/applications/${applicationId}`,
      draftRoutes({ 'applications.submit': fail('not_found', 404) }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Submit application' }));
    expect(await screen.findByText(/may have been submitted/)).toBeVisible();
    // The whole page was cleared and read again, so wait for its new form before checking it.
    await screen.findByLabelText(/Legal name/);
    expectLocked();
    expect(getSubmitMarker(clientOf(router), account.id, applicationId)).toBeDefined();
    expect(submitCount(calls)).toBe(1);
  });

  it('stops typing in every field from the moment a marker is set', async () => {
    const { router } = open('/profile', draftRoutes());
    await screen.findByLabelText(/Legal name/);
    const cache = clientOf(router);
    const changes: [RegExp, string][] = [
      [/Legal name/, 'Someone else'],
      [/Phone number/, '+44 20 0000 0000'],
      [/Country code/, 'US'],
      [/Time zone/, 'UTC'],
      [/LinkedIn profile/, 'https://linkedin.com/in/new'],
      [/Hours available each week/, '40'],
      [/Currency code/, 'USD'],
      [/Hourly rate in minor units/, '100'],
    ];
    for (const [label, value] of changes) {
      const input = screen.getByLabelText<HTMLInputElement>(label);
      const before = input.value;
      // One batch for each field: the marker is set, and the change comes before the field is
      // disabled. The first event makes the screen catch up, so each field needs its own marker.
      act(() => {
        setSubmitMarker(cache, account.id, applicationId, { phase: 'sending', attempt: 'one' });
        expect(input).toBeEnabled();
        fireEvent.change(input, { target: { value } });
      });
      expect(input).toBeDisabled();
      expect(input).toHaveValue(before);
      // Without the marker, the same change works, so this test can see it.
      act(() => clearSubmitMarker(cache, account.id, applicationId, 'one'));
      fireEvent.change(input, { target: { value } });
      expect(input).toHaveValue(value);
    }
  });
});

describe('when access to an application is lost', () => {
  it.each([401, 403, 404, 410])(
    'clears what that refusal covers after a %s, keeps the markers, and reads nothing more',
    async (status) => {
      let gone = false;
      const { router, calls } = open(
        `/applications/${applicationId}`,
        draftRoutes({
          'applications.get': () => (gone ? fail('not_found', status) : application),
        }),
      );
      await screen.findByRole('button', { name: 'Submit application' });
      const cache = router.options.context.session.getSnapshot().scope.queryClient;
      act(() => {
        setSubmitMarker(cache, account.id, applicationId, { phase: 'uncertain', attempt: 'one' });
        cache.setQueryData([...applicationsKey, 'a cached page'], { applications: ['private'] });
      });
      expect(cache.getQueryData(applicationKey(applicationId))).toBeDefined();
      expect(cache.getQueryData(jobKey(jobId))).toBeDefined();
      gone = true;
      fireEvent(window, new Event('focus'));
      expect(await screen.findByText('This application is unavailable')).toBeVisible();
      await waitFor(() =>
        expect(cache.getQueryData(applicationKey(applicationId))).toBeUndefined(),
      );
      expect(cache.getQueryData(jobKey(jobId))).toBeUndefined();
      expect(
        cache.getQueriesData({ queryKey: applicationsKey }).every(([, data]) => data === undefined),
      ).toBe(true);
      expect(getSubmitMarker(cache, account.id, applicationId)).toBeDefined();

      // Even a good answer must not be asked for. A job page afterwards shows that reads work.
      gone = false;
      const count = (path: string) => calls.filter((call) => call.path === path).length;
      const reads = count('applications.get');
      const jobReads = count('jobs.get');
      fireEvent(window, new Event('focus'));
      await act(() => router.navigate({ to: `/opportunities/${jobId}` }));
      await waitFor(() => expect(count('jobs.get')).toBe(jobReads + 1));
      expect(count('applications.get')).toBe(reads);
    },
  );

  it('ignores an older read that answers after access was lost', async () => {
    const older = deferred();
    const answers: (() => unknown)[] = [
      () => application,
      () => older.promise,
      () => fail('not_found', 404),
    ];
    const { router, calls } = open(
      `/applications/${applicationId}`,
      draftRoutes({ 'applications.get': () => answers.shift()?.() }),
    );
    await screen.findByRole('button', { name: 'Submit application' });
    const cache = router.options.context.session.getSnapshot().scope.queryClient;
    const reads = () => calls.filter(({ path }) => path === 'applications.get').length;
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(reads()).toBe(2));
    fireEvent(window, new Event('focus'));
    expect(await screen.findByText('This application is unavailable')).toBeVisible();
    expect(reads()).toBe(3);

    // Only go on once the app has read the old reply's body. Otherwise this proves nothing.
    const bodyRead = deferred();
    const json = Reflect.get(Response.prototype, 'json') as () => Promise<unknown>;
    vi.spyOn(Response.prototype, 'json').mockImplementation(async function (this: Response) {
      const body: unknown = await json.call(this);
      if (JSON.stringify(body).includes('A late title')) bodyRead.resolve(undefined);
      return body;
    });
    await act(async () => {
      older.resolve({ ...application, jobTitle: 'A late title' });
      await bodyRead.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByText('This application is unavailable')).toBeVisible();
    expect(screen.queryByText('A late title')).toBeNull();
    expect(cache.getQueryData(applicationKey(applicationId))).toBeUndefined();
    expect(reads()).toBe(3);
  });
});

describe('the lists', () => {
  const listed = (title: string) => ({
    ...application,
    id: `id-${title}`,
    jobTitle: title,
    status: 'submitted',
    next: { owner: 'ops', code: 'review', stepId: null },
  });

  it('puts focus on the first new job after Show more jobs', async () => {
    open('/opportunities', {
      'jobs.list': (input: unknown) =>
        typeof input !== 'object' || input === null || !('cursor' in input)
          ? { jobs: [job], nextCursor: { publishedAt: '2026-12-01T10:00:00.000000Z', id: jobId } }
          : { jobs: [{ ...job, id: 'b2', title: 'Second job' }], nextCursor: null },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Show more jobs' }));
    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'View Second job' })).toHaveFocus(),
    );
  });

  it.each([
    ['/opportunities', 'Show more jobs', 'View Second'],
    ['/applications', 'Show more applications', 'Open your application for Second'],
  ])('%s leaves focus alone if the person moved it while more loaded', async (path, more, link) => {
    const next = deferred();
    const isNext = (input: unknown) =>
      typeof input === 'object' && input !== null && 'cursor' in input;
    open(path, {
      'jobs.list': (input: unknown) =>
        isNext(input)
          ? next.promise
          : { jobs: [job], nextCursor: { publishedAt: '2026-12-01T10:00:00.000000Z', id: jobId } },
      'applications.mine': (input: unknown) =>
        isNext(input)
          ? next.promise
          : {
              applications: [listed('First')],
              nextCursor: { createdAt: '2026-12-01T10:00:00.000000Z', id: 'id-First' },
            },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: more }));
    // Any link outside the list will do. Home is always in the menu.
    const chosen = screen.getAllByRole('link', { name: 'Home' })[0] as HTMLElement;
    act(() => chosen.focus());
    await act(async () =>
      next.resolve({
        jobs: [{ ...job, id: 'b2', title: 'Second' }],
        applications: [listed('Second')],
        nextCursor: null,
      }),
    );
    expect(await screen.findByRole('link', { name: link })).toBeVisible();
    expect(chosen).toHaveFocus();
  });

  it('puts focus on the first new application after Show more applications', async () => {
    open('/applications', {
      'applications.mine': (input: unknown) =>
        typeof input !== 'object' || input === null || !('cursor' in input)
          ? {
              applications: [listed('First')],
              nextCursor: { createdAt: '2026-12-01T10:00:00.000000Z', id: 'id-First' },
            }
          : { applications: [listed('Second')], nextCursor: null },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Show more applications' }));
    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Open your application for Second' })).toHaveFocus(),
    );
  });

  it.each([401, 403, 404, 410])(
    'drops the list when a refresh returns %s, and a later 503 brings nothing back',
    async (status) => {
      let state: 'ok' | 'gone' | 'down' = 'ok';
      const { router, calls } = open('/applications', {
        'applications.mine': () =>
          state === 'ok'
            ? { applications: [listed('First')], nextCursor: null }
            : state === 'gone'
              ? fail('not_found', status)
              : fail('database_unavailable', 503),
      });
      await screen.findByText('First');
      state = 'gone';
      fireEvent(window, new Event('focus'));
      expect(await screen.findByText('Could not load your applications')).toBeVisible();
      expect(screen.queryByText('First')).toBeNull();
      const queryClient = router.options.context.session.getSnapshot().scope.queryClient;
      const cachedData = () =>
        queryClient.getQueriesData({ queryKey: applicationsKey }).map(([, data]) => data);
      // An empty entry may remain, but no data.
      expect(cachedData().every((data) => data === undefined)).toBe(true);
      const reads = calls.filter(({ path }) => path === 'applications.mine').length;
      state = 'down';
      fireEvent(window, new Event('focus'));
      await act(async () => {});
      expect(screen.queryByText('First')).toBeNull();
      expect(cachedData().every((data) => data === undefined)).toBe(true);
      expect(calls.filter(({ path }) => path === 'applications.mine')).toHaveLength(reads);
    },
  );

  it('clears the whole list when a later page loses access, and reads again only after Retry', async () => {
    let second: 'ok' | 'gone' = 'gone';
    const { calls } = open('/applications', {
      'applications.mine': (input: unknown) => {
        if (typeof input !== 'object' || input === null || !('cursor' in input)) {
          return {
            applications: [listed('First')],
            nextCursor: { createdAt: '2026-12-01T10:00:00.000000Z', id: 'id-First' },
          };
        }
        return second === 'gone'
          ? fail('not_found', 403)
          : { applications: [listed('Second')], nextCursor: null };
      },
    });
    const user = userEvent.setup();
    await screen.findByText('First');
    await user.click(screen.getByRole('button', { name: 'Show more applications' }));
    expect(await screen.findByText('Could not load your applications')).toBeVisible();
    expect(screen.queryByText('First')).toBeNull();
    const reads = calls.filter(({ path }) => path === 'applications.mine').length;
    fireEvent(window, new Event('focus'));
    await act(async () => {});
    expect(calls.filter(({ path }) => path === 'applications.mine')).toHaveLength(reads);
    // Retry reads the first page again, and shows only what it returns.
    second = 'ok';
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('First')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Show more applications' })).toBeVisible();
  });

  it('does not let a late first-page reply bring the list back after page 2 lost access', async () => {
    const lateFirst = deferred();
    const secondPage = deferred();
    let firstReads = 0;
    const { router } = open('/applications', {
      'applications.mine': (input: unknown) => {
        if (typeof input !== 'object' || input === null || !('cursor' in input)) {
          firstReads += 1;
          return firstReads === 1
            ? {
                applications: [listed('First')],
                nextCursor: { createdAt: '2026-12-01T10:00:00.000000Z', id: 'id-First' },
              }
            : lateFirst.promise;
        }
        return secondPage.promise;
      },
    });
    const user = userEvent.setup();
    await screen.findByText('First');
    await user.click(screen.getByRole('button', { name: 'Show more applications' }));
    // A refresh of page 1 is still running when page 2 is refused.
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(firstReads).toBe(2));
    await act(async () => secondPage.resolve(fail('not_found', 403)));
    expect(await screen.findByText('Could not load your applications')).toBeVisible();
    expect(screen.queryByText('First')).toBeNull();
    await act(async () => lateFirst.resolve({ applications: [listed('First')], nextCursor: null }));
    await act(async () => {});
    expect(screen.queryByText('First')).toBeNull();
    const queryClient = router.options.context.session.getSnapshot().scope.queryClient;
    expect(
      queryClient
        .getQueriesData({ queryKey: applicationsKey })
        .every(([, data]) => data === undefined),
    ).toBe(true);
  });

  it('keeps the list and says it may be out of date after an ordinary error', async () => {
    let down = false;
    open('/applications', {
      'applications.mine': () =>
        down
          ? fail('database_unavailable', 503)
          : { applications: [listed('First')], nextCursor: null },
    });
    await screen.findByText('First');
    down = true;
    fireEvent(window, new Event('focus'));
    expect(
      await screen.findByText('We could not check for changes. This may be out of date.'),
    ).toBeVisible();
    expect(screen.getByText('First')).toBeVisible();
  });
});

describe('the home page requests', () => {
  // `app.test.tsx` ("discards an old private reply") answers every call except `auth.me` with
  // one shared pending reply slot. This records what writes to such a slot on the home page.
  it('loads the page jobs and the global earnings pill after the session', async () => {
    const paths: string[] = [];
    network((path) => {
      paths.push(path);
      return path === 'auth.me' ? { data: { user: account } } : new Promise(() => undefined);
    });
    const router = createAppRouter(createMemoryHistory({ initialEntries: ['/opportunities'] }));
    render(<App router={router} />, { onCaughtError: () => undefined });
    await screen.findByRole('button', { name: account.fullName });
    await waitFor(() =>
      expect(paths.filter((path) => path !== 'auth.me').sort()).toEqual([
        'experts.myEarnings',
        'jobs.list',
      ]),
    );
  });
});

describe('the next action', () => {
  it('opens the assessment through its link and stays in this app', async () => {
    const { router } = open(`/applications/${applicationId}`, {
      ...draftRoutes(),
      'applications.get': {
        ...application,
        status: 'submitted',
        next: { owner: 'expert', code: 'take_test', stepId },
      },
      'applications.stepLink': { url: `https://elsewhere.test/assessments/start/step/${stepId}` },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Open assessment' }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/assessments/start/step/${stepId}`),
    );
  });

  it('explains test_unavailable from the link', async () => {
    open(`/applications/${applicationId}`, {
      ...draftRoutes(),
      'applications.get': {
        ...application,
        status: 'submitted',
        next: { owner: 'expert', code: 'take_test', stepId },
      },
      'applications.stepLink': fail('test_unavailable', 503),
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Open assessment' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This assessment is unavailable right now. Please try again later.',
    );
  });

  const submittedWith = (next: unknown, quizAvailable = true) =>
    open(`/applications/${applicationId}`, {
      ...draftRoutes(),
      'applications.get': { ...application, status: 'submitted', next, quizAvailable },
    });
  const noWayIn = () => {
    const entry = /^(Open|Continue) assessment$|retry options|^Start/i;
    expect(screen.queryByRole('button', { name: entry })).toBeNull();
    expect(screen.queryByRole('link', { name: entry })).toBeNull();
  };

  it('shows when the next try opens, in local time, with no button', async () => {
    submittedWith({
      owner: 'expert',
      code: 'wait_to_retry',
      stepId,
      retryAt: '2026-12-05T12:00:00.000Z',
    });
    expect(
      await screen.findByText(/You can try this assessment again after .*5 Dec 2026/),
    ).toBeVisible();
    noWayIn();
  });

  it('explains that another test comes first and links to a page that exists', async () => {
    const { router } = submittedWith({
      owner: 'expert',
      code: 'finish_other_test',
      stepId,
      attemptId: 'a1',
    });
    expect(
      await screen.findByText(
        /Finish the assessment you already started for another application first/,
      ),
    ).toBeVisible();
    await userEvent.click(screen.getByRole('link', { name: 'Open My assessments' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/assessments'));
  });

  it.each([
    [{ owner: 'ops', code: 'more_tries', stepId }, 'Our team has to give you more tries'],
    [{ owner: 'ops', code: 'account_on_hold', stepId }, 'Your account is on hold'],
  ])('says the team has to act for %o, with no way into the quiz', async (next, text) => {
    submittedWith(next);
    expect(await screen.findByText(new RegExp(text))).toBeVisible();
    noWayIn();
  });

  it.each(['take_test', 'continue_test', 'retry_test'])(
    'says the quiz is not available yet for %s, with no Start button',
    async (code) => {
      submittedWith({ owner: 'expert', code, stepId }, false);
      expect(await screen.findByText('The assessment is not available yet.')).toBeVisible();
      noWayIn();
    },
  );

  it('shows the Start button when the quiz is available', async () => {
    submittedWith({ owner: 'expert', code: 'take_test', stepId }, true);
    expect(await screen.findByRole('button', { name: 'Open assessment' })).toBeVisible();
  });

  it('says the same on the list when the quiz is not available', async () => {
    open('/applications', {
      'applications.mine': {
        applications: [
          {
            ...application,
            status: 'submitted',
            next: { owner: 'expert', code: 'take_test', stepId },
            quizAvailable: false,
          },
        ],
        nextCursor: null,
      },
    });
    expect(await screen.findByText('The assessment is not available yet.')).toBeVisible();
  });

  it.each([
    [
      { owner: 'expert', code: 'continue_test', stepId },
      'Your turn: finish the assessment you started.',
    ],
    [
      { owner: 'system', code: 'marking', stepId },
      'We are marking your assessment. You do not need to do anything.',
    ],
    [
      { owner: 'ops', code: 'mark_test', stepId },
      'Our team is marking your assessment. You do not need to do anything.',
    ],
    [
      { owner: 'ops', code: 'send_offer', stepId: null },
      'You passed. Our team will send you an offer next.',
    ],
    [
      { owner: 'expert', code: 'view_onboarding', stepId: null },
      'Your turn: open Onboarding to see what to do next.',
    ],
  ])('says who acts next for %o', async (next, text) => {
    open(`/applications/${applicationId}`, {
      ...draftRoutes(),
      'applications.get': { ...application, status: 'submitted', next },
    });
    expect(await screen.findByText(text)).toBeVisible();
  });
});
