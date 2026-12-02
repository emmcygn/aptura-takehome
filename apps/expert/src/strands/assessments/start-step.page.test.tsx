// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import { gateFor } from './refusal-gate';
import StartStep from './start-step.page';
import {
  ATTEMPT,
  STEP,
  currentScope,
  navigation,
  reactRouterMock,
  renderPage,
  resetKit,
  routerMock,
  rpc,
} from './test-kit';

// Extra time is on in the code that ships (compliance C8); `extra-time-request.test.tsx` checks the
// live value. The mock keeps these tests about the page, whatever the flag says.
vi.mock('./extra-time-open', () => ({ EXTRA_TIME_OPEN: true }));
vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());
void routerMock;
void reactRouterMock;

const delivery = rpc.assessments.delivery;

function startView(state: unknown = { status: 'ready' }, over: Record<string, unknown> = {}) {
  return {
    state,
    serverNow: '2026-12-01T10:00:00.000Z',
    assessment: {
      id: '01936f3e-7b1a-7c3d-8e4f-0123456789ad',
      title: 'Protocol quiz',
      kind: 'quiz',
      instructions: 'Answer every question.',
      itemCount: 5,
      rules: {
        passScore: 60,
        maxAttempts: 2,
        retakeCooldownHours: 24,
        timeLimitSeconds: 900,
        resultValidDays: 365,
      },
      timeLimitWithExtraSeconds: 900,
      attemptsLeft: 2,
      extraTime: { status: 'none', percent: null },
      currentPass: null,
      ...over,
    },
    latestAttemptId: null,
    applicationId: null,
  };
}

const open = () => renderPage(<StartStep params={{ applicationStepId: STEP }} />);

beforeEach(() => {
  resetKit();
  delivery.getStart.mutate.mockResolvedValue(startView());
});
afterEach(cleanup);

it('shows every rule and starts nothing on opening', async () => {
  open();
  expect(await screen.findByRole('heading', { name: 'Protocol quiz' })).toBeInTheDocument();
  expect(screen.getByText('5 questions')).toBeInTheDocument();
  expect(screen.getByText('Time limit 15 minutes')).toBeInTheDocument();
  expect(screen.getByText('Pass mark 60%')).toBeInTheDocument();
  expect(
    screen.getByText('Up to 2 tries in total, including project tests that use this assessment'),
  ).toBeInTheDocument();
  expect(screen.getByText('2 tries left')).toBeInTheDocument();
  expect(screen.getByText('1 day wait between tries')).toBeInTheDocument();
  expect(screen.getByText('A pass lasts 365 days')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Start quiz' })).toBeEnabled();
  expect(delivery.start.mutate).not.toHaveBeenCalled();
});

// Review comment (General, both apps): buttons should line up at consistent sizes.
it('puts Start first and View your application beside it, in one row', async () => {
  delivery.getStart.mutate.mockResolvedValue({
    ...startView(),
    applicationId: '01936f3e-7b1a-7c3d-8e4f-0123456789ab',
  });
  open();
  const start = await screen.findByRole('button', { name: 'Start quiz' });
  const row = screen.getByTestId('start-actions');
  expect(row.className).toContain('flex');
  expect([...row.children].map((child) => child.textContent)).toEqual([
    'Start quiz',
    'View your application',
  ]);
  expect(row.firstElementChild).toBe(start);
});

it('shows extra time in the limit', async () => {
  delivery.getStart.mutate.mockResolvedValue(
    startView({ status: 'ready' }, { timeLimitWithExtraSeconds: 1350 }),
  );
  open();
  expect(
    await screen.findByText('Time limit 15 minutes, 22 minutes 30 seconds with your extra time'),
  ).toBeInTheDocument();
});

const states: Array<[string, unknown, RegExp]> = [
  ['resume', { status: 'resume', attemptId: ATTEMPT }, /attempt in progress/],
  ['cooldown', { status: 'cooldown', retryAt: '2026-12-03T10:00:00.000Z' }, /try again after/],
  [
    'no tries left',
    { status: 'ops_required', reason: 'no_attempts_left', attemptId: ATTEMPT },
    /used all your tries/,
  ],
  [
    'access ended',
    { status: 'ops_required', reason: 'access_ended', attemptId: null },
    /access to this attempt has ended/,
  ],
  ['other attempt', { status: 'other_attempt_open', attemptId: ATTEMPT }, /another attempt open/],
  ...(
    [
      ['not_found', /not available to you/],
      ['account_blocked', /account cannot start/],
      ['application_closed', /application is closed/],
      ['step_locked', /earlier steps/],
      ['step_done', /already complete/],
      ['result_pending', /result is pending/],
      ['project_not_active', /project is not taking/],
      ['consent_required', /accept the project offer/],
      ['requirement_changed', /requirement has changed/],
      ['assessment_not_published', /not ready yet/],
      ['already_passed', /valid pass/],
      ['result_updating', /application is updating/],
      ['version_not_available', /needs an update before anyone can take it/],
    ] as const
  ).map(([reason, text]): [string, unknown, RegExp] => [
    `blocked: ${reason}`,
    { status: 'blocked', reason },
    text,
  ]),
];

it.each(states)('explains %s and offers no Start button', async (_name, state, text) => {
  delivery.getStart.mutate.mockResolvedValue(startView(state));
  open();
  expect(await screen.findByText(text)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Start quiz' })).not.toBeInTheDocument();
});

it('links to the open attempt and to saved answers after access ends', async () => {
  delivery.getStart.mutate.mockResolvedValue(startView({ status: 'resume', attemptId: ATTEMPT }));
  open();
  expect(await screen.findByRole('link', { name: 'Continue your attempt' })).toHaveAttribute(
    'href',
    `/assessments/${ATTEMPT}`,
  );
  cleanup();
  delivery.getStart.mutate.mockResolvedValue(
    startView({ status: 'ops_required', reason: 'access_ended', attemptId: ATTEMPT }),
  );
  open();
  expect(await screen.findByRole('link', { name: 'Read your saved answers' })).toHaveAttribute(
    'href',
    `/assessments/${ATTEMPT}/result`,
  );
});

it('goes to the attempt after Start', async () => {
  const user = userEvent.setup();
  delivery.start.mutate.mockResolvedValue({ attemptId: ATTEMPT, start: startView() });
  open();
  await user.click(await screen.findByRole('button', { name: 'Start quiz' }));
  await waitFor(() =>
    expect(navigation.go).toHaveBeenCalledWith({ to: `/assessments/${ATTEMPT}`, replace: false }),
  );
  expect(delivery.start.mutate).toHaveBeenCalledTimes(1);
  expect(delivery.start.mutate.mock.calls[0]?.[0]).toEqual({
    target: { kind: 'application_step', applicationStepId: STEP },
    requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
});

it('reuses the same request ID after a lost Start reply', async () => {
  const user = userEvent.setup();
  delivery.start.mutate
    .mockRejectedValueOnce(new Error('connection lost'))
    .mockResolvedValueOnce({ attemptId: ATTEMPT, start: startView() });
  open();
  await user.click(await screen.findByRole('button', { name: 'Start quiz' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/will not start a second attempt/);
  await user.click(screen.getByRole('button', { name: 'Start quiz' }));
  await waitFor(() => expect(navigation.go).toHaveBeenCalled());
  const [first, second] = delivery.start.mutate.mock.calls.map(([input]) => input);
  expect(second).toEqual(first);
});

it('shows the new state when Start returns no attempt', async () => {
  const user = userEvent.setup();
  delivery.start.mutate.mockResolvedValue({
    attemptId: null,
    start: startView({ status: 'blocked', reason: 'step_locked' }),
  });
  open();
  await user.click(await screen.findByRole('button', { name: 'Start quiz' }));
  expect(await screen.findByText(/Finish the earlier steps/)).toBeInTheDocument();
  expect(navigation.go).not.toHaveBeenCalled();
});

it('asks for extra time without a reason, and shows the status', async () => {
  const user = userEvent.setup();
  rpc.assessments.extraTime.request.mutate.mockResolvedValue({
    status: 'requested',
    percent: null,
  });
  open();
  await user.click(await screen.findByRole('button', { name: 'Ask for extra time' }));
  expect(await screen.findByText(/request is with the Aptura team/)).toBeInTheDocument();
  // Confirmation copy: it was received, and a person sets it up.
  expect(screen.getByText(/Request received\./)).toHaveTextContent(
    /a person will set up your extra time and email you/,
  );
  expect(rpc.assessments.extraTime.request.mutate).toHaveBeenCalledWith(
    {
      assessmentId: '01936f3e-7b1a-7c3d-8e4f-0123456789ad',
      requestId: expect.any(String),
    },
    expect.anything(),
  );
  expect(screen.queryByRole('button', { name: 'Ask for extra time' })).not.toBeInTheDocument();
});

it('shows a current pass and when it ends, whatever the start state', async () => {
  const pass = { expiresAt: '2027-06-15T12:00:00.000Z' };
  for (const state of [
    { status: 'ready' },
    { status: 'blocked', reason: 'already_passed' },
    { status: 'cooldown', retryAt: '2026-12-03T10:00:00.000Z' },
  ]) {
    delivery.getStart.mutate.mockResolvedValue(startView(state, { currentPass: pass }));
    open();
    expect(
      await screen.findByText(/You have passed this\. Your pass lasts until .*2027/),
    ).toBeVisible();
    expect(document.body.textContent).not.toMatch(/score|correct/i);
    cleanup();
  }
});

it('says a pass that never ends does not expire', async () => {
  delivery.getStart.mutate.mockResolvedValue(
    startView({ status: 'ready' }, { currentPass: { expiresAt: null } }),
  );
  open();
  expect(await screen.findByText('You have passed this. Your pass does not expire.')).toBeVisible();
});

it('says nothing about a pass when there is none', async () => {
  open();
  await screen.findByRole('button', { name: 'Start quiz' });
  expect(screen.queryByText(/You have passed this/)).not.toBeInTheDocument();
});

it('shows the extra-time status from a new view after Start returns no attempt', async () => {
  const user = userEvent.setup();
  delivery.start.mutate.mockResolvedValue({
    attemptId: null,
    start: startView(
      { status: 'ready' },
      { extraTime: { status: 'approved', percent: 50 }, timeLimitWithExtraSeconds: 1350 },
    ),
  });
  open();
  await user.click(await screen.findByRole('button', { name: 'Start quiz' }));
  expect(await screen.findByText(/Extra time approved: 50% more/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Ask for extra time' })).not.toBeInTheDocument();
});

it('has no extra time button for an untimed quiz', async () => {
  delivery.getStart.mutate.mockResolvedValue(
    startView(
      { status: 'ready' },
      {
        rules: {
          passScore: 60,
          maxAttempts: null,
          retakeCooldownHours: null,
          timeLimitSeconds: null,
          resultValidDays: null,
        },
        timeLimitWithExtraSeconds: null,
        attemptsLeft: null,
      },
    ),
  );
  open();
  expect(await screen.findByText('No time limit')).toBeInTheDocument();
  expect(screen.getByText('Unlimited tries')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Ask for extra time' })).not.toBeInTheDocument();
});

it('shows a load error with a retry', async () => {
  const user = userEvent.setup();
  delivery.getStart.mutate.mockRejectedValueOnce(new Error('offline'));
  open();
  expect(await screen.findByRole('alert')).toHaveTextContent(/could not be loaded/i);
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('button', { name: 'Start quiz' })).toBeInTheDocument();
});

it('refuses a link that is not a real step ID', () => {
  renderPage(<StartStep params={{ applicationStepId: 'nope' }} />);
  expect(screen.getByRole('alert')).toHaveTextContent(/not valid/);
  expect(delivery.getStart.mutate).not.toHaveBeenCalled();
});

/* Request IDs. One ID belongs to one intended Start (or extra-time request). A lost reply keeps it,
   so a retry cannot start two. A clear answer from the server ends it. */
const httpError = (status: number, code: string, reason: string) =>
  new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status }), {
      error: { message: 'no', code: -32003, data: { code, httpStatus: status, reason } },
    }),
  });
const finalError = () => httpError(400, 'BAD_REQUEST', 'invalid_input');
const forbidden = () => httpError(403, 'FORBIDDEN', 'wrong_site');
const extra = rpc.assessments.extraTime.request.mutate;
const startIds = () =>
  delivery.start.mutate.mock.calls.map(([input]) => (input as { requestId: string }).requestId);
const extraIds = () =>
  extra.mock.calls.map(([input]) => (input as { requestId: string }).requestId);
const stepKey = `start:${JSON.stringify({ kind: 'application_step', applicationStepId: STEP })}`;
const refuseStart = () =>
  act(async () => {
    gateFor(currentScope() as never, 'account-1', stepKey).refuse(forbidden());
  });
const held = <T,>() => {
  let release: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => (release = resolve));
  return { promise, release };
};
const startClick = async (user: ReturnType<typeof userEvent.setup>) =>
  user.click(await screen.findByRole('button', { name: 'Start quiz' }));
const askClick = async (user: ReturnType<typeof userEvent.setup>) =>
  user.click(await screen.findByRole('button', { name: 'Ask for extra time' }));

it('moves focus once to the refusal when Start has focus and the page is refused (N6)', async () => {
  open();
  const start = await screen.findByRole('button', { name: 'Start quiz' });
  start.focus();
  expect(document.activeElement).toBe(start);
  await refuseStart();
  const alert = await screen.findByRole('alert');
  expect(alert.contains(document.activeElement)).toBe(true);
  expect(document.activeElement?.tagName).not.toBe('BUTTON');
  expect(screen.queryByRole('button', { name: 'Start quiz' })).not.toBeInTheDocument();
});

it('does not move focus when Start was not focused and the page is refused (N6)', async () => {
  open();
  await screen.findByRole('button', { name: 'Start quiz' });
  expect(document.activeElement).toBe(document.body);
  await refuseStart();
  await screen.findByRole('alert');
  expect(document.activeElement).toBe(document.body);
});

it('reuses the same extra-time request ID after a temporary error', async () => {
  const user = userEvent.setup();
  extra
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ status: 'requested', percent: null });
  open();
  await askClick(user);
  await waitFor(() => expect(extra).toHaveBeenCalledTimes(1));
  await askClick(user);
  await waitFor(() => expect(extra).toHaveBeenCalledTimes(2));
  const [first, second] = extraIds();
  expect(second).toBe(first);
});

it('uses a new request ID for the next Start after a final error', async () => {
  const user = userEvent.setup();
  delivery.start.mutate
    .mockRejectedValueOnce(finalError())
    .mockResolvedValueOnce({ attemptId: ATTEMPT, start: startView() });
  open();
  await startClick(user);
  await screen.findByRole('alert');
  await startClick(user);
  await waitFor(() => expect(delivery.start.mutate).toHaveBeenCalledTimes(2));
  const [first, second] = startIds();
  expect(second).not.toBe(first);
});

it('uses a new request ID for the next extra-time request after a final error', async () => {
  const user = userEvent.setup();
  extra
    .mockRejectedValueOnce(finalError())
    .mockResolvedValueOnce({ status: 'requested', percent: null });
  open();
  await askClick(user);
  await waitFor(() => expect(extra).toHaveBeenCalledTimes(1));
  await askClick(user);
  await waitFor(() => expect(extra).toHaveBeenCalledTimes(2));
  const [first, second] = extraIds();
  expect(second).not.toBe(first);
});

// After a refusal the page is replaced, and Try again builds a new Start page with new refs. So a
// new request ID here comes from the new page, not from the refused request clearing its ID.
it('uses a new request ID for the next Start after a refusal and Try again', async () => {
  const user = userEvent.setup();
  delivery.start.mutate
    .mockRejectedValueOnce(forbidden())
    .mockResolvedValueOnce({ attemptId: ATTEMPT, start: startView() });
  open();
  await startClick(user);
  await user.click(await screen.findByRole('button', { name: 'Try again' }));
  await startClick(user);
  await waitFor(() => expect(delivery.start.mutate).toHaveBeenCalledTimes(2));
  const [first, second] = startIds();
  expect(second).not.toBe(first);
});

it('uses a new request ID for the next extra-time request after a refusal and Try again', async () => {
  const user = userEvent.setup();
  extra
    .mockRejectedValueOnce(forbidden())
    .mockResolvedValueOnce({ status: 'requested', percent: null });
  open();
  await askClick(user);
  await user.click(await screen.findByRole('button', { name: 'Try again' }));
  await askClick(user);
  await waitFor(() => expect(extra).toHaveBeenCalledTimes(2));
  const [first, second] = extraIds();
  expect(second).not.toBe(first);
});

// The refusal replaces the page, so this late reply reaches a page that has gone. That means this
// test does not prove that `sendGuarded` ignores the reply, or that the page's own check does:
// either one, or the page being gone, would give the same result.
it('does not open an attempt for a Start reply that comes after the page was refused', async () => {
  const user = userEvent.setup();
  const reply = held<{ attemptId: string; start: ReturnType<typeof startView> }>();
  delivery.start.mutate.mockReturnValueOnce(reply.promise);
  open();
  await startClick(user);
  await waitFor(() => expect(delivery.start.mutate).toHaveBeenCalledTimes(1));
  await refuseStart();
  await act(async () => reply.release({ attemptId: ATTEMPT, start: startView() }));
  expect(navigation.go).not.toHaveBeenCalled();
  expect(await screen.findByRole('alert')).toBeInTheDocument();
});

// As above: the late reply reaches a page that has gone, so this does not prove either rule alone.
it('does not show an accepted extra-time request that comes after the page was refused', async () => {
  const user = userEvent.setup();
  const reply = held<{ status: string; percent: null }>();
  extra.mockReturnValueOnce(reply.promise);
  open();
  await askClick(user);
  await waitFor(() => expect(extra).toHaveBeenCalledTimes(1));
  await refuseStart();
  await act(async () => reply.release({ status: 'requested', percent: null }));
  expect(screen.queryByText(/request is with the Aptura team/)).not.toBeInTheDocument();
  await user.click(await screen.findByRole('button', { name: 'Try again' }));
  await screen.findByRole('button', { name: 'Ask for extra time' });
  expect(screen.queryByText(/request is with the Aptura team/)).not.toBeInTheDocument();
});

it('uses a new request ID for the next Start after Start was accepted without an attempt', async () => {
  const user = userEvent.setup();
  delivery.start.mutate.mockResolvedValue({ attemptId: null, start: startView() });
  open();
  await startClick(user);
  await waitFor(() => expect(delivery.start.mutate).toHaveBeenCalledTimes(1));
  await startClick(user);
  await waitFor(() => expect(delivery.start.mutate).toHaveBeenCalledTimes(2));
  const [first, second] = startIds();
  expect(second).not.toBe(first);
});

it('uses a new request ID for an extra-time request asked again after the first was accepted', async () => {
  const user = userEvent.setup();
  extra.mockResolvedValue({ status: 'requested', percent: null });
  delivery.start.mutate.mockResolvedValue({ attemptId: null, start: startView() });
  open();
  await askClick(user);
  await screen.findByText(/request is with the Aptura team/);
  // A new view from Start brings the button back, so a second request can really be made.
  await startClick(user);
  await askClick(user);
  await waitFor(() => expect(extra).toHaveBeenCalledTimes(2));
  const [first, second] = extraIds();
  expect(second).not.toBe(first);
});
