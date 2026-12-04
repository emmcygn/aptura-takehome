// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network, requestId, type Reply } from '../../test/network';
import { applicationKey, jobKey } from './application-text';
import { detailsKey } from './details-form';
import { getCvAttach, getSubmitMarker, getWithdraw } from './submit-locks';

/**
 * Cases where the page could send something unsafe, or keep private data. They use the real app,
 * router, session and query client, and raw replies, so each reply's exact format is tested.
 */

const applicationId = '5d1a8f49-76b6-4ac5-9d59-3f3d4f8a1b01';
const otherId = '9a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d';
const jobId = '0c64fd0b-2d5e-4a16-8d2e-9b6a4d0f2c11';
const job = {
  id: jobId,
  title: 'Clinical reviewer',
  description: 'Review clinical notes.',
  requirements: [],
  skills: [],
  domains: [],
  pay: { currency: 'GBP', rateUnit: 'hour', minMinor: 9500, maxMinor: 12000 },
  revision: 3,
  steps: [{ id: 's1', kind: 'cv', title: null, minutes: 5 }],
  totalMinutes: 5,
  accountPaused: false,
  apply: { mode: 'continue', applicationId },
};
const draft = {
  id: applicationId,
  jobId,
  jobTitle: job.title,
  status: 'draft',
  createdAt: '2026-12-01T10:00:00.000000Z',
  submittedAt: null,
  steps: [
    { id: 's1', kind: 'cv', title: null, state: 'passed', carriedOver: false },
    { id: 's2', kind: 'details', title: null, state: 'passed', carriedOver: false },
  ],
  next: { owner: 'expert', code: 'submit', stepId: null },
  quizAvailable: true,
  declineReason: null,
  submittedCv: null,
  canWithdraw: true,
};
const reviewing = {
  ...draft,
  status: 'submitted',
  next: { owner: 'ops', code: 'review', stepId: null },
};
const details = {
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
  cv: { state: 'ready', fileId: 'saved-before', uploadedAt: null },
};

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const ok = (data: unknown) => Response.json({ result: { data } });
const trpc = (path: string | undefined, reason: string, status: number) =>
  Response.json(
    {
      error: {
        code: -32003,
        message: 'failed',
        data: { code: 'CONFLICT', httpStatus: status, path, reason, requestId },
      },
    },
    { status },
  );
const flat = (reason: string, status: number) =>
  Response.json({ error: { reason, message: 'failed', requestId } }, { status });
const lost = (path: string) => trpc(path, 'database_unavailable', 503);

type Answer = () => Response | Promise<Response>;

/** A reply that says when the app's client has read its body, and then had a full turn. */
function watched(response: Response) {
  const read = deferred<void>();
  const json = response.json.bind(response);
  vi.spyOn(response, 'json').mockImplementation(async () => {
    const body: unknown = await json();
    read.resolve();
    return body;
  });
  return {
    response,
    handled: async () => {
      await read.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

function open(path = `/applications/${applicationId}`) {
  const answers: Record<string, Answer> = {
    'jobs.get': () => ok(job),
    'experts.myDetails': () => ok(details),
    'experts.saveMyDetails': () => ok({ complete: true }),
    'experts.attachCv': () => ok({ status: 'attached', fileId: 'file-1', parseId: null }),
    'files.requestUpload': () =>
      ok({ fileId: 'file-1', url: 'https://storage.test/put', headers: {} }),
    'files.confirmUpload': () => ok({ fileId: 'file-1' }),
    'applications.mine': () => ok({ applications: [], nextCursor: null }),
    'profiles.cvReview': () =>
      ok({
        state: 'off',
        reason: null,
        isDemo: false,
        isPartial: false,
        revision: 0,
        suggestions: [],
      }),
    'profiles.getMine': () =>
      ok({
        profile: { revision: 1, values: { skills: [], domains: [] } },
        removed: { skills: [], domains: [] },
      }),
    'profiles.listTerms': () => ok({ skills: [], domains: [] }),
  };
  const state = { me: (() => ({ data: { user: account } })) as () => Reply | Promise<Reply> };
  const events = new EventTarget();
  vi.stubGlobal(
    'BroadcastChannel',
    class {
      addEventListener = events.addEventListener.bind(events);
      close() {}
    },
  );
  const calls: string[] = [];
  const sent: [procedure: string, input: unknown][] = [];
  const base = network((procedure) => {
    calls.push(procedure);
    return procedure === 'auth.me' ? state.me() : { data: null };
  });
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(resource), location.origin);
    if (url.origin !== location.origin) return new Response(null, { status: 200 });
    const procedure = url.pathname.slice('/api/trpc/'.length);
    if (procedure === 'auth.me') return base(resource, init);
    calls.push(procedure);
    if (typeof init?.body === 'string') sent.push([procedure, JSON.parse(init.body)]);
    const answer = answers[procedure];
    if (answer !== undefined) return answer();
    if (procedure !== 'applications.get') return ok(null);
    const raw = url.searchParams.get('input');
    const input = (raw === null ? {} : JSON.parse(raw)) as { applicationId?: string };
    return ok({ ...draft, id: input.applicationId ?? applicationId });
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  return {
    router,
    answers,
    state,
    cache: () => router.options.context.session.getSnapshot().scope.queryClient,
    count: (procedure: string) => calls.filter((call) => call === procedure).length,
    /** What each request for this procedure sent, in order. */
    inputs: (procedure: string) =>
      sent.filter(([name]) => name === procedure).map(([, input]) => input),
    /** The same sign-in is checked again, which hides the page until it is answered. */
    recheck: () => act(() => void events.dispatchEvent(new MessageEvent('message', { data: 'x' }))),
  };
}
type Opened = ReturnType<typeof open>;

const submitButton = () => screen.findByRole('button', { name: 'Submit application' });
const blocked = (element: HTMLElement) => element.getAttribute('aria-disabled') === 'true';

/** Tries every way to send Submit, then proves that a later request could be seen. */
async function trySubmit(app: Opened) {
  const button = await submitButton();
  const user = userEvent.setup();
  button.focus();
  await user.click(button);
  await user.keyboard('{Enter}');
  await user.keyboard(' ');
  const reads = app.count('jobs.get');
  fireEvent(window, new Event('focus'));
  await waitFor(() => expect(app.count('jobs.get')).toBeGreaterThan(reads));
  return app.count('applications.submit');
}

/** Opens the Withdraw dialog and confirms it. */
async function withdraw() {
  const user = userEvent.setup();
  await user.click(
    await screen.findByRole('button', { name: /^(Withdraw application|Try to withdraw again)$/ }),
  );
  const dialog = await screen.findByRole('alertdialog');
  await user.click(within(dialog).getByRole('button', { name: 'Withdraw application' }));
  return { user, dialog };
}

const UNSURE_WITHDRAW = /may still be withdrawn/;

/** Loses a sent Withdraw and closes its dialog, without choosing to keep the application. */
async function loseWithdraw(answer: Answer = () => lost('applications.withdraw')) {
  const app = open();
  app.answers['applications.withdraw'] = answer;
  const { user, dialog } = await withdraw();
  await within(dialog).findByRole('alert');
  expect(app.count('applications.withdraw')).toBe(1);
  // Either label closes it, so this reaches Submit on the unsafe page as well as the safe one.
  await user.click(within(dialog).getByRole('button', { name: /^(Close|Keep application)$/ }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  return { ...app, user };
}

describe('a sent Withdraw that may still run', () => {
  it.each([
    ['a lost reply', () => lost('applications.withdraw')],
    ['a refusal', () => trpc('applications.withdraw', 'stale_state', 409)],
    ['a rate limit', () => trpc('applications.withdraw', 'rate_limited', 429)],
    ['another application’s success', () => ok({ applicationId: otherId, status: 'withdrawn' })],
    ['an unknown success', () => ok({ applicationId, status: 'queued' })],
    ['an empty success', () => ok(null)],
  ] as const)('never lets Submit be sent after %s', async (_name, answer) => {
    const app = await loseWithdraw(answer);
    expect(await trySubmit(app)).toBe(0);
    expect(blocked(await submitButton())).toBe(true);
    expect(await submitButton()).toHaveAccessibleDescription(UNSURE_WITHDRAW);
    expect(
      screen.getAllByText(/experts@aptura.example is a demo placeholder and is not monitored/)
        .length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(/reload|sign in again|another tab/i)).toBeNull();
  });

  it('does not offer to keep the application, and retries only when the person chooses', async () => {
    const app = open();
    app.answers['applications.withdraw'] = () => lost('applications.withdraw');
    const { user, dialog } = await withdraw();
    expect(await within(dialog).findByText(UNSURE_WITHDRAW)).toBeVisible();
    expect(within(dialog).queryByRole('button', { name: 'Keep application' })).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(await trySubmit(app)).toBe(0);
    expect(app.count('applications.withdraw')).toBe(1);
    const again = await withdraw();
    await waitFor(() => expect(app.count('applications.withdraw')).toBe(2));
    expect(within(again.dialog).queryByRole('button', { name: 'Keep application' })).toBeNull();
    expect(await trySubmitAfterClosing(again, app)).toBe(0);
  });

  async function trySubmitAfterClosing(
    { user, dialog }: Awaited<ReturnType<typeof withdraw>>,
    app: Opened,
  ) {
    await within(dialog).findByRole('alert');
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    return trySubmit(app);
  }

  it('still blocks Submit after leaving, and after the page is hidden and shown', async () => {
    const app = await loseWithdraw();
    await act(() => app.router.navigate({ to: '/applications' }));
    await act(() => app.router.navigate({ to: `/applications/${applicationId}` }));
    expect(await trySubmit(app)).toBe(0);

    const session = deferred<Reply>();
    app.state.me = () => session.promise;
    const button = await submitButton();
    app.recheck();
    await waitFor(() => expect(button).not.toBeVisible());
    await act(async () => session.resolve({ data: { user: account } }));
    await waitFor(() => expect(button).toBeVisible());
    expect(await trySubmit(app)).toBe(0);
    // Another application is not affected, so this test can see a Submit that is allowed.
    app.answers['applications.submit'] = () => lost('applications.submit');
    await act(() => app.router.navigate({ to: `/applications/${otherId}` }));
    expect(blocked(await submitButton())).toBe(false);
    expect(await trySubmit(app)).toBe(1);
  });

  it('blocks Submit if the person goes Back and returns while a slow Withdraw still runs', async () => {
    // Normal use: nothing is lost here. The reply is only slow. This uses the app's own history.
    const app = open('/applications');
    const answer = deferred<Response>();
    app.answers['applications.withdraw'] = () => answer.promise;
    app.answers['applications.submit'] = () => lost('applications.submit');
    await screen.findByText('Your applications will appear here.');
    await act(() => app.router.navigate({ to: `/applications/${applicationId}` }));
    await withdraw();
    await waitFor(() => expect(app.count('applications.withdraw')).toBe(1));
    act(() => app.router.history.back());
    expect(await screen.findByText('Your applications will appear here.')).toBeVisible();
    act(() => app.router.history.forward());
    expect(await trySubmit(app)).toBe(0);
    await act(async () => answer.resolve(lost('applications.withdraw')));
    expect(await trySubmit(app)).toBe(0);
  });

  it('is not settled by any status, or by a Withdraw that worked', async () => {
    const app = open();
    app.answers['applications.withdraw'] = () => ok({ applicationId, status: 'withdrawn' });
    await withdraw();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    // Every read since then still says draft.
    expect(await screen.findByText(/Your withdrawal worked/)).toBeVisible();
    expect(await trySubmit(app)).toBe(0);
    for (const status of ['submitted', 'declined', 'staffed', 'withdrawn']) {
      app.answers['applications.get'] = () => ok({ ...reviewing, status, canWithdraw: false });
      const reads = app.count('applications.get');
      fireEvent(window, new Event('focus'));
      await waitFor(() => expect(app.count('applications.get')).toBeGreaterThan(reads));
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Submit application' })).toBeNull(),
      );
    }
    app.answers['applications.get'] = () => ok(draft);
    fireEvent(window, new Event('focus'));
    expect(await trySubmit(app)).toBe(0);
  });

  it('blocks Submit while it runs, and blocks Withdraw while Submit runs', async () => {
    const app = open();
    const answer = deferred<Response>();
    app.answers['applications.withdraw'] = () => answer.promise;
    await withdraw();
    await waitFor(() => expect(app.count('applications.withdraw')).toBe(1));
    // The open dialog covers the page, so click through it, as a late event could.
    const button = screen.getByText('Submit application').closest('button');
    if (button === null) throw new Error('Missing Submit');
    fireEvent.click(button);
    await act(async () => answer.resolve(lost('applications.withdraw')));
    await screen.findByText('Close');
    expect(app.count('applications.submit')).toBe(0);
  });

  it('lets only the first start when Submit and Withdraw are clicked together', async () => {
    const app = open();
    const answer = deferred<Response>();
    app.answers['applications.withdraw'] = () => answer.promise;
    app.answers['applications.submit'] = () => answer.promise;
    const user = userEvent.setup();
    const submit = await submitButton();
    await user.click(screen.getByRole('button', { name: 'Withdraw application' }));
    const confirm = within(await screen.findByRole('alertdialog')).getByRole('button', {
      name: 'Withdraw application',
    });
    // One batch, before the screen can show that either has started.
    act(() => {
      confirm.click();
      submit.click();
      submit.click();
    });
    await waitFor(() => expect(app.count('applications.withdraw')).toBe(1));
    await act(async () => answer.resolve(lost('applications.withdraw')));
    await screen.findByText('Close');
    expect(app.count('applications.submit')).toBe(0);
  });

  it('lets Submit win when it starts first, and sends no Withdraw', async () => {
    const app = open();
    const answer = deferred<Response>();
    app.answers['applications.submit'] = () => answer.promise;
    const user = userEvent.setup();
    const submit = await submitButton();
    await user.click(screen.getByRole('button', { name: 'Withdraw application' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    const confirm = dialog.getByRole('button', { name: 'Withdraw application' });
    act(() => {
      submit.click();
      confirm.click();
    });
    await waitFor(() => expect(app.count('applications.submit')).toBe(1));
    expect(await dialog.findByText(/cannot be withdrawn yet/)).toBeVisible();
    expect(app.count('applications.withdraw')).toBe(0);
    await act(async () => answer.resolve(lost('applications.submit')));
  });

  it('is cleared if it was never sent, and says so', async () => {
    const app = open();
    await submitButton();
    let checks = 0;
    app.state.me = () => {
      checks += 1;
      return { reason: 'database_unavailable' };
    };
    for (const count of [1, 2]) {
      fireEvent(window, new Event('focus'));
      await waitFor(() => expect(checks).toBe(count));
      await act(async () => {});
    }
    expect(await screen.findByText('Connection problem')).toBeVisible();
    const { user, dialog } = await withdraw();
    expect(await within(dialog).findByText(/was not sent/)).toBeVisible();
    expect(app.count('applications.withdraw')).toBe(0);
    await user.click(within(dialog).getByRole('button', { name: 'Keep application' }));
    expect(blocked(await submitButton())).toBe(false);
  });
});

describe('only a tRPC error for the same procedure can be a definite refusal', () => {
  const wrong = (right: string) =>
    [
      ['flat', () => flat('rate_limited', 429)],
      ['for another procedure', () => trpc('jobs.get', 'rate_limited', 429)],
      ['with no procedure', () => trpc(undefined, 'rate_limited', 429)],
      ['right', () => trpc(right, 'rate_limited', 429)],
    ] as const;

  it.each(wrong('applications.submit'))('Submit, %s', async (name, answer) => {
    const app = open();
    app.answers['applications.submit'] = answer;
    await userEvent.click(await submitButton());
    if (name === 'right') {
      await waitFor(() =>
        expect(getSubmitMarker(app.cache(), account.id, applicationId)).toBeUndefined(),
      );
      return;
    }
    expect(await screen.findByText(/may have been submitted/)).toBeVisible();
    expect(await trySubmit(app)).toBe(1);
  });

  it.each(wrong('experts.saveMyDetails'))('Save, %s', async (name, answer) => {
    const app = open();
    app.answers['experts.saveMyDetails'] = answer;
    const user = userEvent.setup();
    const field = await screen.findByLabelText(/Legal name/);
    await user.type(field, ' X');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    expect(await screen.findByText(/Too many attempts/)).toBeVisible();
    // Back to what is saved. Only a definite refusal lets Submit work now.
    await user.type(field, '{Backspace}{Backspace}');
    expect(await trySubmit(app)).toBe(name === 'right' ? 1 : 0);
  });

  it.each(wrong('experts.attachCv'))('Attach, %s', async (name, answer) => {
    const app = open();
    app.answers['experts.attachCv'] = answer;
    const user = userEvent.setup();
    await user.upload(
      await screen.findByLabelText('Your CV'),
      new File(['%PDF'], 'cv.pdf', { type: 'application/pdf' }),
    );
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    if (name === 'right') {
      await user.click(await screen.findByRole('button', { name: 'Remove cv.pdf' }));
      expect(getCvAttach(app.cache(), account.id)).toBeUndefined();
      expect(await trySubmit(app)).toBe(1);
      return;
    }
    expect(await screen.findByText(/could not confirm that your CV was saved/)).toBeVisible();
    expect(await trySubmit(app)).toBe(0);
  });

  it.each(wrong('applications.submit').map(([name]) => name))(
    'already_applied, %s, never unlocks anything',
    async (name) => {
      const app = open();
      app.answers['applications.submit'] = () =>
        name === 'flat'
          ? flat('already_applied', 409)
          : trpc(
              name === 'right'
                ? 'applications.submit'
                : name === 'with no procedure'
                  ? undefined
                  : 'jobs.get',
              'already_applied',
              409,
            );
      await userEvent.click(await submitButton());
      expect(
        await screen.findByText(
          name === 'right' ? /could not yet confirm what happened/ : /may have been submitted/,
        ),
      ).toBeVisible();
      expect(await trySubmit(app)).toBe(1);
    },
  );
});

describe('when a details or CV request shows that access is lost', () => {
  const cvFile = () => new File(['%PDF'], 'cv.pdf', { type: 'application/pdf' });
  const raw = (status: number) => new Response('no', { status });

  /** Everything is hidden: all of Profile's data, or the whole application with its Submit. */
  async function expectCleared(app: Opened) {
    const title = /^(Could not load your details|This application is unavailable)$/;
    expect(await screen.findByText(title)).toBeVisible();
    expect(screen.queryByLabelText(/Legal name/)).toBeNull();
    expect(screen.queryByLabelText('Your CV')).toBeNull();
    expect(screen.queryByText('Personal details: Complete')).toBeNull();
    expect(screen.queryByRole('button', { name: /Submit|[Ww]ithdraw/ })).toBeNull();
    expect(document.body).not.toHaveTextContent('cv.pdf');
    expect(document.body).not.toHaveTextContent(job.title);
    expect(document.body).not.toHaveTextContent(job.description);
    expect(app.cache().getQueryData(detailsKey)).toBeUndefined();
    expect(app.cache().getQueryData(jobKey(jobId))).toBeUndefined();
    expect(app.cache().getQueryData(applicationKey(applicationId))).toBeUndefined();
    expect(app.count('applications.submit')).toBe(0);
  }

  /** Nothing may read the details again until Retry. Retry shows only what it reads. */
  async function expectOnlyRetryReads(app: Opened, marked: boolean) {
    const reads = app.count('experts.myDetails');
    app.answers['experts.myDetails'] = () =>
      ok({ ...details, details: { ...details.details, legalName: 'Grace Hopper' } });
    fireEvent(window, new Event('focus'));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(app.count('experts.myDetails')).toBe(reads);
    if (marked) expect(getCvAttach(app.cache(), account.id)?.fileId).toBe('file-1');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText(/Legal name/)).toHaveValue('Grace Hopper');
    expect(app.count('experts.myDetails')).toBeGreaterThan(reads);
    if (marked) {
      expect(screen.getByText(/could not confirm that your CV was saved/)).toBeVisible();
      expect(getCvAttach(app.cache(), account.id)?.fileId).toBe('file-1');
    }
  }

  const places = [`/applications/${applicationId}`, '/profile'];
  const cases = places.flatMap((path) => [401, 403, 404, 410].map((s) => [path, s] as const));

  it.each(cases)('the CV check clears everything on %s after a %i', async (path, status) => {
    const app = open(path);
    app.answers['experts.attachCv'] = () => lost('experts.attachCv');
    const user = userEvent.setup();
    await user.upload(await screen.findByLabelText('Your CV'), cvFile());
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await screen.findByText(/could not confirm that your CV was saved/);
    expect(screen.getByLabelText(/Legal name/)).toHaveValue('Ada Lovelace');
    app.answers['experts.myDetails'] = () => raw(status);
    await user.click(screen.getByRole('button', { name: 'Check which CV is saved' }));
    await expectCleared(app);
    await expectOnlyRetryReads(app, true);
    // It is still not known which CV is saved, so Submit is blocked after Retry too.
    if (path !== '/profile') expect(await trySubmit(app)).toBe(0);
  });

  it.each(
    places.flatMap(
      (path) =>
        [
          [path, 'files.requestUpload', false],
          [path, 'files.confirmUpload', false],
          [path, 'experts.attachCv', true],
        ] as const,
    ),
  )(
    'on %s, a refused %s clears everything (CV still uncertain: %s)',
    async (path, call, marked) => {
      const app = open(path);
      app.answers[call] = () => raw(403);
      const user = userEvent.setup();
      await user.upload(await screen.findByLabelText('Your CV'), cvFile());
      await user.click(screen.getByRole('button', { name: 'Upload CV' }));
      await expectCleared(app);
      expect(getCvAttach(app.cache(), account.id) !== undefined).toBe(marked);
      await expectOnlyRetryReads(app, marked);
      if (marked && path !== '/profile') expect(await trySubmit(app)).toBe(0);
    },
  );

  // These can also mean that the account is inactive or has changed role. The API says
  // `file_not_found` even when no upload exists, and Attach returns its refusals.
  it.each(
    places.flatMap((path) =>
      (
        [
          ['files.requestUpload', () => trpc('files.requestUpload', 'file_not_found', 404)],
          ['files.confirmUpload', () => trpc('files.confirmUpload', 'file_not_found', 404)],
          ['experts.attachCv', () => ok({ status: 'refused', reason: 'account_blocked' })],
          ['experts.attachCv', () => ok({ status: 'refused', reason: 'not_found' })],
          ...[401, 403, 404, 410].map((status) => ['experts.attachCv', () => raw(status)] as const),
        ] as const
      ).map(([call, answer], index) => ({ path, call, answer, case: index })),
    ),
  )('on $path, $call (case $case) clears everything', async ({ path, call, answer }) => {
    const app = open(path);
    app.answers[call] = answer;
    const user = userEvent.setup();
    await user.upload(await screen.findByLabelText('Your CV'), cvFile());
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await expectCleared(app);
    const marked = getCvAttach(app.cache(), account.id) !== undefined;
    await expectOnlyRetryReads(app, marked);
    if (marked && path !== '/profile') expect(await trySubmit(app)).toBe(0);
  });

  it.each(
    places.flatMap((path) =>
      (
        [
          ['file_not_found', 404],
          ['account_blocked', 403],
        ] as const
      ).map(([reason, status]) => [path, reason, status] as const),
    ),
  )('on %s, the CV check clears everything after %s', async (path, reason, status) => {
    const app = open(path);
    app.answers['experts.attachCv'] = () => lost('experts.attachCv');
    const user = userEvent.setup();
    await user.upload(await screen.findByLabelText('Your CV'), cvFile());
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await screen.findByText(/could not confirm that your CV was saved/);
    app.answers['experts.myDetails'] = () => trpc('experts.myDetails', reason, status);
    await user.click(screen.getByRole('button', { name: 'Check which CV is saved' }));
    await expectCleared(app);
    await expectOnlyRetryReads(app, true);
  });

  it.each(places)(
    'on %s, hides everything while a blocked save reads the details again',
    async (path) => {
      const app = open(path);
      const user = userEvent.setup();
      await user.upload(await screen.findByLabelText('Your CV'), cvFile());
      await user.type(await screen.findByLabelText(/Legal name/), ' X');
      const read = deferred<Response>();
      app.answers['experts.saveMyDetails'] = () =>
        trpc('experts.saveMyDetails', 'account_blocked', 403);
      app.answers['experts.myDetails'] = () => read.promise;
      const reads = app.count('experts.myDetails');
      await user.click(screen.getByRole('button', { name: 'Save details' }));
      await waitFor(() => expect(app.count('experts.myDetails')).toBe(reads + 1));
      const hidden = () => {
        expect(screen.queryByLabelText(/Legal name/)).toBeNull();
        expect(screen.queryByLabelText('Your CV')).toBeNull();
        expect(screen.queryByText('Personal details: Complete')).toBeNull();
        expect(document.body).not.toHaveTextContent('cv.pdf');
        expect(document.body).not.toHaveTextContent('Ada Lovelace');
        expect(document.body).not.toHaveTextContent(job.title);
        expect(screen.queryByRole('button', { name: /Submit|[Ww]ithdraw/ })).toBeNull();
        expect(app.cache().getQueryData(detailsKey)).toBeUndefined();
        expect(app.cache().getQueryData(applicationKey(applicationId))).toBeUndefined();
      };
      hidden();
      fireEvent(window, new Event('focus'));
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      hidden();
      // Only that one read ran while everything was hidden.
      expect(app.count('experts.myDetails')).toBe(reads + 1);
      // That read only shows that access is back. The page then makes its own.
      app.answers['experts.myDetails'] = () => ok(details);
      await act(async () => read.resolve(ok(details)));
      expect(await screen.findByLabelText(/Legal name/)).toHaveValue('Ada Lovelace');
      expect(await screen.findByLabelText('Your CV')).toBeInTheDocument();
      expect(document.body).not.toHaveTextContent('cv.pdf');
    },
  );

  /** Runs the page's 30-second limits at once, without changing any other timer. */
  function holdLimits() {
    const held: (() => void)[] = [];
    const setTimer = window.setTimeout.bind(window);
    vi.spyOn(window, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => {
      if (ms !== 30_000) return setTimer(run, ms);
      held.push(run);
      return 0;
    }) as typeof window.setTimeout);
    return () => act(async () => held.splice(0).forEach((run) => run()));
  }

  /** Leaves an uncertain CV, then lets its check run past its limit. */
  async function slowCheck(path: string) {
    const app = open(path);
    app.answers['experts.attachCv'] = () => lost('experts.attachCv');
    const user = userEvent.setup();
    await user.upload(await screen.findByLabelText('Your CV'), cvFile());
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await screen.findByText(/could not confirm that your CV was saved/);
    const passLimits = holdLimits();
    const late = deferred<Response>();
    app.answers['experts.myDetails'] = () => late.promise;
    const reads = app.count('experts.myDetails');
    await user.click(screen.getByRole('button', { name: 'Check which CV is saved' }));
    await waitFor(() => expect(app.count('experts.myDetails')).toBe(reads + 1));
    await passLimits();
    expect(await screen.findByText(/still cannot confirm that this CV was saved/)).toBeVisible();
    return { app, late };
  }

  it.each(cases)('on %s, a %i after the CV check’s limit clears everything', async (path, code) => {
    const { app, late } = await slowCheck(path);
    await act(async () => late.resolve(raw(code)));
    await expectCleared(app);
    await expectOnlyRetryReads(app, true);
  });

  it('a success after the CV check’s limit changes nothing', async () => {
    const { app, late } = await slowCheck(places[0] ?? '');
    const answer = watched(ok({ ...details, cv: { ...details.cv, fileId: 'file-1' } }));
    await act(async () => {
      late.resolve(answer.response);
      await answer.handled();
    });
    expect(getCvAttach(app.cache(), account.id)?.fileId).toBe('file-1');
    expect(screen.getByText(/could not confirm that your CV was saved/)).toBeVisible();
    expect(await trySubmit(app)).toBe(0);
  });

  it('a refused check from a page that was left closes the next page too', async () => {
    const { app, late } = await slowCheck(places[0] ?? '');
    app.answers['experts.myDetails'] = () => ok(details);
    await act(() => app.router.navigate({ to: '/applications', ignoreBlocker: true }));
    await act(() => app.router.navigate({ to: '/profile' }));
    expect(await screen.findByLabelText(/Legal name/)).toHaveValue('Ada Lovelace');
    await act(async () => late.resolve(raw(403)));
    await expectCleared(app);
    await expectOnlyRetryReads(app, true);
  });

  it('a late success from a page that was left changes nothing', async () => {
    const { app, late } = await slowCheck(places[0] ?? '');
    app.answers['experts.myDetails'] = () => ok(details);
    await act(() => app.router.navigate({ to: '/profile', ignoreBlocker: true }));
    expect(await screen.findByLabelText(/Legal name/)).toHaveValue('Ada Lovelace');
    const answer = watched(ok({ ...details, cv: { ...details.cv, fileId: 'file-1' } }));
    await act(async () => {
      late.resolve(answer.response);
      await answer.handled();
    });
    expect(getCvAttach(app.cache(), account.id)?.fileId).toBe('file-1');
    expect(screen.getByLabelText(/Legal name/)).toHaveValue('Ada Lovelace');
  });

  it.each([401, 403, 404, 410])('clears a new draft if its first read gets a %i', async (code) => {
    const app = open('/applications');
    await screen.findByText('Your applications will appear here.');
    const first = deferred<Response>();
    app.answers['experts.myDetails'] = () => first.promise;
    await act(() => app.router.navigate({ to: `/applications/${applicationId}` }));
    const user = userEvent.setup();
    await user.upload(await screen.findByLabelText('Your CV'), cvFile());
    expect(document.body).toHaveTextContent('cv.pdf');
    await act(async () => first.resolve(raw(code)));
    await expectCleared(app);

    // A refused Retry reads once, then clears everything again.
    app.answers['experts.myDetails'] = () => raw(code);
    const reads = app.count('experts.myDetails');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(app.count('experts.myDetails')).toBe(reads + 1));
    await expectCleared(app);
    await expectOnlyRetryReads(app, false);
  });

  it('the check after an uncertain save clears everything too', async () => {
    const app = open('/profile');
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/Legal name/), ' X');
    app.answers['experts.saveMyDetails'] = () => lost('experts.saveMyDetails');
    app.answers['experts.myDetails'] = () => raw(403);
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await expectCleared(app);
    await expectOnlyRetryReads(app, false);
  });

  it('a late details reply cannot bring anything back', async () => {
    const app = open('/profile');
    app.answers['experts.attachCv'] = () => lost('experts.attachCv');
    const user = userEvent.setup();
    await user.upload(await screen.findByLabelText('Your CV'), cvFile());
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await screen.findByText(/could not confirm that your CV was saved/);
    const late = deferred<Response>();
    app.answers['experts.myDetails'] = () => late.promise;
    const reads = app.count('experts.myDetails');
    act(() => void app.cache().invalidateQueries({ queryKey: detailsKey }));
    await waitFor(() => expect(app.count('experts.myDetails')).toBe(reads + 1));
    app.answers['experts.myDetails'] = () => raw(403);
    await user.click(screen.getByRole('button', { name: 'Check which CV is saved' }));
    await expectCleared(app);
    const old = watched(ok(details));
    await act(async () => {
      late.resolve(old.response);
      await old.handled();
    });
    await expectCleared(app);
  });
});

describe('when Submit, Withdraw or a test link shows that access is lost', () => {
  const stepId = 's3';
  const testing = {
    ...reviewing,
    status: 'in_assessment',
    next: { owner: 'expert', code: 'take_test', stepId },
  };
  const actions = {
    'applications.submit': async () => {
      await userEvent.click(await submitButton());
    },
    'applications.withdraw': async () => {
      await withdraw();
    },
    'applications.stepLink': async () => {
      await userEvent.click(await screen.findByRole('button', { name: 'Open assessment' }));
    },
  };
  type Action = keyof typeof actions;
  const names = Object.keys(actions) as Action[];

  /** Opens the page, runs the action, then holds the next application read. */
  async function refuse(action: Action, answer: Answer) {
    const app = open();
    const page = action === 'applications.stepLink' ? testing : draft;
    app.answers['applications.get'] = () => ok(page);
    await screen.findByText(job.title, { selector: 'h2' });
    if (action !== 'applications.stepLink') await screen.findByLabelText(/Legal name/);
    const reply = deferred<Response>();
    const read = deferred<Response>();
    app.answers[action] = () => reply.promise;
    await actions[action]();
    await waitFor(() => expect(app.count(action)).toBe(1));
    app.answers['applications.get'] = () => read.promise;
    const reads = app.count('applications.get');
    await act(async () => reply.resolve(await answer()));
    await waitFor(() => expect(app.count('applications.get')).toBe(reads + 1));
    return { app, read, page };
  }

  function expectHidden(app: Opened) {
    expect(document.body).not.toHaveTextContent(job.title);
    expect(document.body).not.toHaveTextContent(job.description);
    expect(screen.queryByLabelText(/Legal name/)).toBeNull();
    expect(screen.queryByLabelText('Your CV')).toBeNull();
    expect(app.cache().getQueryData(detailsKey)).toBeUndefined();
    expect(app.cache().getQueryData(jobKey(jobId))).toBeUndefined();
    expect(app.cache().getQueryData(applicationKey(applicationId))).toBeUndefined();
  }

  function expectMarker(app: Opened, action: Action) {
    const cache = app.cache();
    if (action === 'applications.submit')
      expect(getSubmitMarker(cache, account.id, applicationId)?.phase).toBe('uncertain');
    if (action === 'applications.withdraw')
      expect(getWithdraw(cache, account.id, applicationId)?.attempts).toHaveLength(1);
  }

  it.each(names.flatMap((name) => [401, 403, 404, 410].map((status) => [name, status] as const)))(
    '%s, after a %i, hides everything before its read, and keeps it hidden if that fails',
    async (action, status) => {
      const { app, read, page } = await refuse(action, () => new Response('no', { status }));
      expectHidden(app);
      expectMarker(app, action);
      await act(async () => read.resolve(lost('applications.get')));
      expect(await screen.findByText('Could not load your application')).toBeVisible();
      expectHidden(app);
      // Only Retry can show it again, and that settles nothing.
      app.answers['applications.get'] = () => ok(page);
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByText(job.title, { selector: 'h2' })).toBeVisible();
      expectMarker(app, action);
      expect(app.count(action)).toBe(1);
    },
  );

  it.each(['applications.submit', 'applications.stepLink'] as const)(
    '%s says account_blocked, so a new read decides what to show',
    async (action) => {
      const { app, read, page } = await refuse(action, () => trpc(action, 'account_blocked', 403));
      expectHidden(app);
      await act(async () => read.resolve(ok(page)));
      expect(await screen.findByText(job.title, { selector: 'h2' })).toBeVisible();
      expect(screen.getByRole('alert')).toHaveTextContent(
        /experts@aptura.example is a demo placeholder and is not monitored/,
      );
      // It was a definite refusal, so nothing is left waiting.
      expect(getSubmitMarker(app.cache(), account.id, applicationId)).toBeUndefined();
      expect(app.count(action)).toBe(1);
    },
  );

  it.each(['applications.submit', 'applications.stepLink'] as const)(
    '%s says account_blocked, but a read that is refused keeps everything hidden',
    async (action) => {
      const { app, read } = await refuse(action, () => trpc(action, 'account_blocked', 403));
      await act(async () => read.resolve(trpc('applications.get', 'not_found', 404)));
      expect(await screen.findByText('This application is unavailable')).toBeVisible();
      expectHidden(app);
    },
  );

  it('a late read from before the refusal cannot bring anything back', async () => {
    const app = open();
    app.answers['applications.get'] = () => ok(draft);
    await screen.findByLabelText(/Legal name/);
    const reply = deferred<Response>();
    app.answers['applications.submit'] = () => reply.promise;
    await userEvent.click(await submitButton());
    await waitFor(() => expect(app.count('applications.submit')).toBe(1));
    const late = [deferred<Response>(), deferred<Response>()];
    let next = 0;
    app.answers['applications.get'] = () => late[next++]?.promise ?? lost('applications.get');
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(next).toBe(1));
    await act(async () => reply.resolve(new Response('no', { status: 403 })));
    await waitFor(() => expect(next).toBe(2));
    const old = watched(ok(draft));
    await act(async () => {
      late[0]?.resolve(old.response);
      await old.handled();
    });
    expectHidden(app);
    await act(async () => late[1]?.resolve(lost('applications.get')));
    expect(await screen.findByText('Could not load your application')).toBeVisible();
    expectHidden(app);
  });
});

describe('Submit uses only what this page shows', () => {
  const shownA = { cvFileId: 'saved-before', details: details.details };
  const saved = (name: string, fileId: string) => ({
    ...details,
    details: { ...details.details, legalName: name },
    cv: { state: 'ready', fileId, uploadedAt: '2026-12-01T10:30:00.000Z' },
  });
  const submitted = (shown: unknown) => ({
    applicationId,
    revision: job.revision,
    ...(shown as object),
  });

  it('sends the CV and details it shows', async () => {
    const app = open();
    app.answers['applications.submit'] = () => lost('applications.submit');
    await screen.findByLabelText(/Legal name/);
    expect(await trySubmit(app)).toBe(1);
    expect(app.inputs('applications.submit')).toEqual([submitted(shownA)]);
  });

  it.each(['details', 'cv', 'both'] as const)(
    'after tab 2 changes %s, sends what tab 1 still shows, then makes the person check again',
    async (kind) => {
      const app = open();
      const user = userEvent.setup();
      const name = await screen.findByLabelText(/Legal name/);
      // Tab 1 saves details A and CV A, and its own reads show them.
      app.answers['experts.myDetails'] = () => ok(saved('Ada A', 'file-1'));
      await user.clear(name);
      await user.type(name, 'Ada A ');
      await user.click(screen.getByRole('button', { name: 'Save details' }));
      expect(await screen.findByText('Your details are saved.', { selector: '[role=status]' }));
      await user.upload(
        await screen.findByLabelText('Your CV'),
        new File(['%PDF'], 'cv.pdf', { type: 'application/pdf' }),
      );
      await user.click(screen.getByRole('button', { name: 'Upload CV' }));
      expect(await screen.findByText(/Your CV is saved. Applications will use/)).toBeVisible();

      // Tab 2 saves B. Coming back to tab 1 refreshes other things, but it still shows A.
      const nameB = kind === 'cv' ? 'Ada A' : 'Ada B';
      const cvB = kind === 'details' ? 'file-1' : 'file-2';
      app.answers['experts.myDetails'] = () => ok(saved(nameB, cvB));
      const reads = app.count('experts.myDetails');
      act(() => void app.cache().invalidateQueries({ queryKey: detailsKey }));
      await waitFor(() => expect(app.count('experts.myDetails')).toBeGreaterThan(reads));
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(screen.getByLabelText(/Legal name/)).toHaveValue('Ada A ');
      app.answers['applications.submit'] = () =>
        trpc('applications.submit', 'details_changed', 409);
      await user.click(await submitButton());
      expect(await screen.findByText(/Your details or CV have changed/)).toBeVisible();
      const a = { cvFileId: 'file-1', details: saved('Ada A', 'file-1').details };
      expect(app.inputs('applications.submit')).toEqual([submitted(a)]);

      // Both are new, the old messages are gone, and nothing is sent again by itself.
      await waitFor(() => expect(screen.getByLabelText(/Legal name/)).toHaveValue(nameB));
      expect(screen.queryByText(/Your CV is saved. Applications will use/)).toBeNull();
      expect(screen.getByText(/Submit will use the CV uploaded/)).toBeVisible();
      expect(app.count('applications.submit')).toBe(1);

      app.answers['applications.submit'] = () => lost('applications.submit');
      expect(await trySubmit(app)).toBe(2);
      expect(app.inputs('applications.submit')[1]).toEqual(
        submitted({ cvFileId: cvB, details: saved(nameB, cvB).details }),
      );
    },
  );

  it.each([
    ['flat', () => flat('details_changed', 409)],
    ['for another procedure', () => trpc('experts.saveMyDetails', 'details_changed', 409)],
    ['with no procedure', () => trpc(undefined, 'details_changed', 409)],
  ] as const)(
    'details_changed, %s, is uncertain, so nothing is unlocked',
    async (_name, answer) => {
      const app = open();
      app.answers['applications.submit'] = answer;
      await screen.findByLabelText(/Legal name/);
      await userEvent.click(await submitButton());
      expect(await screen.findByText(/may have been submitted/)).toBeVisible();
      expect(await trySubmit(app)).toBe(1);
    },
  );

  it('sends nothing if the new details cannot be loaded', async () => {
    const app = open();
    await screen.findByLabelText(/Legal name/);
    app.answers['applications.submit'] = () => trpc('applications.submit', 'details_changed', 409);
    app.answers['experts.myDetails'] = () => lost('experts.myDetails');
    await userEvent.click(await submitButton());
    expect(await screen.findByText('Could not load your details')).toBeVisible();
    expect(await trySubmit(app)).toBe(1);
    expect(screen.getByText(/could not tell which details and CV/)).toBeVisible();
  });

  it.each([
    ['no CV', { ...details, cv: { state: 'none', fileId: null, uploadedAt: null } }],
    ['incomplete details', { ...details, details: { ...details.details, phone: null } }],
  ])('sends nothing when it shows %s', async (_name, answer) => {
    const app = open();
    app.answers['experts.myDetails'] = () => ok(answer);
    await screen.findByLabelText(/Legal name/);
    expect(await trySubmit(app)).toBe(0);
    expect(screen.getByText(/could not tell which details and CV/)).toBeVisible();
  });

  it('sends a newly saved CV after the person leaves and comes back', async () => {
    const app = open();
    const user = userEvent.setup();
    await user.upload(
      await screen.findByLabelText('Your CV'),
      new File(['%PDF'], 'cv.pdf', { type: 'application/pdf' }),
    );
    app.answers['experts.myDetails'] = () => ok(saved('Ada Lovelace', 'file-1'));
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    expect(await screen.findByText(/Your CV is saved. Applications will use/)).toBeVisible();
    await act(() => app.router.navigate({ to: '/applications' }));
    await act(() => app.router.navigate({ to: `/applications/${applicationId}` }));
    await screen.findByLabelText(/Legal name/);
    app.answers['applications.submit'] = () => lost('applications.submit');
    expect(await trySubmit(app)).toBe(1);
    expect(app.inputs('applications.submit')).toEqual([
      submitted({ ...shownA, cvFileId: 'file-1' }),
    ]);
  });

  it('cannot tell if a CV was used while its slow attach reply is still missing', async () => {
    // Tab 1 uploads a CV. The server has saved it, but the reply is slow.
    const app = open();
    const answer = deferred<Response>();
    app.answers['experts.attachCv'] = () => answer.promise;
    const user = userEvent.setup();
    await user.upload(
      await screen.findByLabelText('Your CV'),
      new File(['%PDF'], 'cv.pdf', { type: 'application/pdf' }),
    );
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await waitFor(() => expect(app.count('experts.attachCv')).toBe(1));
    // Tab 2 submits with that CV. Coming back to tab 1 shows the new status.
    app.answers['applications.get'] = () => ok({ ...reviewing, canWithdraw: false });
    fireEvent(window, new Event('focus'));
    expect(await screen.findByText(/cannot tell whether your unsaved changes/)).toBeVisible();
    await act(async () => {
      answer.resolve(ok({ status: 'attached', fileId: 'file-1', parseId: null }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.getByText(/cannot tell whether your unsaved changes/)).toBeVisible();
    expect(screen.queryByText(/unsaved changes were not used/)).toBeNull();
  });
});

describe('only a draft can be withdrawn here', () => {
  const contact = /Withdrawal support is unavailable in this demo.*experts@aptura.example/s;
  const at = (status: string) => ({ ...reviewing, status, canWithdraw: false });

  it.each(['submitted', 'in_assessment', 'passed', 'offered', 'onboarding', 'ready', 'staffed'])(
    'labels the demo contact placeholder when a fresh page, or one after a reload, shows %s',
    async (status) => {
      const app = open();
      app.answers['applications.get'] = () => ok(at(status));
      expect(await screen.findByText(contact)).toBeVisible();
      expect(screen.queryByRole('button', { name: /withdraw/i })).toBeNull();
    },
  );

  it.each(['declined', 'withdrawn'])('does not say it for %s', async (status) => {
    const app = open();
    app.answers['applications.get'] = () => ok(at(status));
    expect(await screen.findByText(job.title, { selector: 'h2' })).toBeVisible();
    expect(screen.queryByText(contact)).toBeNull();
    expect(screen.queryByRole('button', { name: /withdraw/i })).toBeNull();
  });

  it('shows the saved status when tab 2 submitted before a late Withdraw', async () => {
    const app = open();
    const answer = deferred<Response>();
    app.answers['applications.withdraw'] = () => answer.promise;
    await withdraw();
    await waitFor(() => expect(app.count('applications.withdraw')).toBe(1));
    // Tab 2's Submit was saved first, so the server refuses this one.
    const read = deferred<Response>();
    app.answers['applications.get'] = () => read.promise;
    await act(async () => answer.resolve(trpc('applications.withdraw', 'stale_state', 409)));
    // Until the status is known, do not say how the withdrawal ended.
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => read.resolve(ok(at('submitted'))));
    expect(await screen.findByText(contact)).toBeVisible();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByText(/withdrawal worked|You withdrew|may still be withdrawn/)).toBeNull();
    expect(app.count('applications.withdraw')).toBe(1);
  });

  it('stays unsure after stale_state if its read fails', async () => {
    const app = open();
    await screen.findByLabelText(/Legal name/);
    app.answers['applications.withdraw'] = () => {
      app.answers['applications.get'] = () => lost('applications.get');
      return trpc('applications.withdraw', 'stale_state', 409);
    };
    const { dialog } = await withdraw();
    expect(await within(dialog).findByText(UNSURE_WITHDRAW)).toBeVisible();
    expect(getWithdraw(app.cache(), account.id, applicationId)?.attempts).toHaveLength(1);
  });
});

describe('what the page says and reads after Submit', () => {
  it('says it is checking the result while that works, and warns only if it fails', async () => {
    const app = open();
    const read = deferred<Response>();
    const button = await submitButton();
    app.answers['applications.submit'] = () => ok({ applicationId, status: 'submitted' });
    app.answers['applications.get'] = () => read.promise;
    await userEvent.click(button);
    expect(await screen.findByText(/Your application was submitted. Checking/)).toBeVisible();
    expect(
      screen.queryByText(/could not yet confirm|demo placeholder and is not monitored/),
    ).toBeNull();
    expect(screen.getByLabelText(/Legal name/)).toBeDisabled();
    await act(async () => read.resolve(lost('applications.get')));
    expect(
      await screen.findByText(/could not yet confirm/, undefined, { timeout: 3_000 }),
    ).toBeVisible();
    expect(screen.getByLabelText(/Legal name/)).toBeDisabled();
  });

  it('never loads the job again after access to the application was lost', async () => {
    const app = open();
    const button = await submitButton();
    const answer = deferred<Response>();
    app.answers['applications.submit'] = () => answer.promise;
    await userEvent.click(button);
    await waitFor(() => expect(app.count('applications.submit')).toBe(1));
    app.answers['applications.get'] = () => trpc('applications.get', 'not_found', 404);
    fireEvent(window, new Event('focus'));
    expect(await screen.findByText('This application is unavailable')).toBeVisible();
    const reads = app.count('jobs.get');
    const late = watched(trpc('applications.submit', 'job_changed', 409));
    await act(async () => {
      answer.resolve(late.response);
      await late.handled();
    });
    await waitFor(() =>
      expect(getSubmitMarker(app.cache(), account.id, applicationId)).toBeUndefined(),
    );
    expect(app.count('jobs.get')).toBe(reads);
    expect(app.cache().getQueryData(jobKey(jobId))).toBeUndefined();
  });

  it('clears cached jobs when the application list loses access', async () => {
    const app = open('/applications');
    await screen.findByText('Your applications will appear here.');
    app.cache().setQueryData(jobKey(jobId), job);
    app.answers['applications.mine'] = () => trpc('applications.mine', 'not_found', 403);
    fireEvent(window, new Event('focus'));
    expect(await screen.findByText('Could not load your applications')).toBeVisible();
    expect(app.cache().getQueryData(jobKey(jobId))).toBeUndefined();
  });

  it('says to wait while a CV on this page is being saved', async () => {
    const app = open();
    const answer = deferred<Response>();
    app.answers['experts.attachCv'] = () => answer.promise;
    const user = userEvent.setup();
    await user.upload(
      await screen.findByLabelText('Your CV'),
      new File(['%PDF'], 'cv.pdf', { type: 'application/pdf' }),
    );
    await user.click(screen.getByRole('button', { name: 'Upload CV' }));
    await waitFor(() => expect(app.count('experts.attachCv')).toBe(1));
    expect(await submitButton()).toHaveAccessibleDescription(
      /Your details or CV are being saved. Wait for that to finish./,
    );
    expect(screen.queryByText(/on another page/)).toBeNull();
    await act(async () => answer.resolve(lost('experts.attachCv')));
    // After coming back there is no chosen file, so only the retry itself is running.
    await act(() => app.router.navigate({ to: '/applications', ignoreBlocker: true }));
    await act(() => app.router.navigate({ to: `/applications/${applicationId}` }));
    const retry = deferred<Response>();
    app.answers['experts.attachCv'] = () => retry.promise;
    await user.click(await screen.findByRole('button', { name: 'Try saving that CV again' }));
    await waitFor(() => expect(app.count('experts.attachCv')).toBe(2));
    expect(await submitButton()).toHaveAccessibleDescription(
      /Your details or CV are being saved. Wait for that to finish./,
    );
    expect(screen.queryByText(/on another page/)).toBeNull();
    await act(async () => retry.resolve(lost('experts.attachCv')));
  });
});
