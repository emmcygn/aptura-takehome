// @vitest-environment jsdom
/*
 * Extra time is off for now. With the live value of `EXTRA_TIME_OPEN` (this file does not replace
 * it), a timed quiz shows one sentence in place of every extra-time button and status, an untimed
 * quiz shows nothing about extra time, the server's real time limit (approved time included) is
 * still shown, and no request can be sent. The behaviour with it on is in `start-step.page.test.tsx`,
 * which sets the constant on in its own mock.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXTRA_TIME_OPEN } from './extra-time-open';
import StartStep from './start-step.page';
import { STEP, renderPage, resetKit, rpc } from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const extra = rpc.assessments.extraTime.request.mutate;
const CLOSED =
  "You can't ask for extra time here yet. If extra time has already been approved, it's included in the time shown.";

function startView(over: Record<string, unknown> = {}) {
  return {
    state: { status: 'ready' },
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

beforeEach(() => resetKit());
afterEach(cleanup);

it('is off in the code that ships', () => {
  expect(EXTRA_TIME_OPEN).toBe(false);
});

describe.each([
  ['none', { status: 'none', percent: null }],
  ['requested', { status: 'requested', percent: null }],
  ['approved', { status: 'approved', percent: 50 }],
  ['declined', { status: 'declined', percent: null }],
])('a timed quiz whose extra time is %s', (_name, extraTime) => {
  it('shows the one sentence and no extra-time button, status or request', async () => {
    delivery.getStart.mutate.mockResolvedValue(startView({ extraTime }));
    renderPage(<StartStep params={{ applicationStepId: STEP }} />);
    expect(await screen.findByText(CLOSED)).toBeInTheDocument();
    expect(screen.getAllByText(CLOSED)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /extra time/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/request is with the Aptura team/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Extra time approved/)).not.toBeInTheDocument();
    expect(screen.queryByText(/was declined/)).not.toBeInTheDocument();
    expect(screen.queryByText(/do not need to give a reason/)).not.toBeInTheDocument();
    expect(extra).not.toHaveBeenCalled();
  });
});

// The sentence is for every timed quiz, including one that cannot be started or asked about now.
describe.each([
  ['blocked', { status: 'blocked', reason: 'step_locked' }],
  ['ops_required', { status: 'ops_required', reason: 'no_attempts_left', attemptId: null }],
])('a timed quiz that is %s', (_name, state) => {
  it('shows the one sentence once, and no extra-time button, status or request', async () => {
    delivery.getStart.mutate.mockResolvedValue({
      ...startView({ extraTime: { status: 'approved', percent: 50 } }),
      state,
    });
    renderPage(<StartStep params={{ applicationStepId: STEP }} />);
    expect(await screen.findByText(CLOSED)).toBeInTheDocument();
    expect(screen.getAllByText(CLOSED)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /extra time/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/request is with the Aptura team/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Extra time approved/)).not.toBeInTheDocument();
    expect(extra).not.toHaveBeenCalled();
  });
});

it('still shows the real time limit, with approved time in it, and no more', async () => {
  delivery.getStart.mutate.mockResolvedValue(
    startView({
      extraTime: { status: 'approved', percent: 50 },
      timeLimitWithExtraSeconds: 1350,
    }),
  );
  renderPage(<StartStep params={{ applicationStepId: STEP }} />);
  expect(
    await screen.findByText('Time limit 15 minutes, 22 minutes 30 seconds with your extra time'),
  ).toBeInTheDocument();
  expect(screen.getByText(CLOSED)).toBeInTheDocument();
  expect(screen.queryByText(/Extra time approved/)).not.toBeInTheDocument();
  expect(extra).not.toHaveBeenCalled();
});

it('shows nothing, and so reveals nothing, when the assessment is hidden from this person', async () => {
  delivery.getStart.mutate.mockResolvedValue({
    ...startView(),
    state: { status: 'blocked', reason: 'not_found' },
    assessment: null,
  });
  renderPage(<StartStep params={{ applicationStepId: STEP }} />);
  expect(
    await screen.findByText(
      'This assessment is not available to you. Open it from your application.',
    ),
  ).toBeInTheDocument();
  expect(screen.queryByText(CLOSED)).not.toBeInTheDocument();
  expect(screen.queryByText(/extra time/i)).not.toBeInTheDocument();
  expect(extra).not.toHaveBeenCalled();
});

it('shows nothing about extra time for an untimed quiz', async () => {
  delivery.getStart.mutate.mockResolvedValue(
    startView({
      rules: {
        passScore: 60,
        maxAttempts: null,
        retakeCooldownHours: null,
        timeLimitSeconds: null,
        resultValidDays: null,
      },
      timeLimitWithExtraSeconds: null,
      attemptsLeft: null,
    }),
  );
  renderPage(<StartStep params={{ applicationStepId: STEP }} />);
  expect(await screen.findByText('No time limit')).toBeInTheDocument();
  expect(screen.queryByText(CLOSED)).not.toBeInTheDocument();
  expect(screen.queryByText(/extra time/i)).not.toBeInTheDocument();
  expect(extra).not.toHaveBeenCalled();
});
