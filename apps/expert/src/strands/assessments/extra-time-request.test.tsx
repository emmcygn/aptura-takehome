// @vitest-environment jsdom
/*
 * Compliance C8: with the live value of `EXTRA_TIME_OPEN` (this file does not replace it), a timed
 * quiz offers "Ask for extra time", sends one request, and confirms it. The Start page also says
 * the quiz is marked automatically and that a person can review the result (C6).
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EXTRA_TIME_OPEN } from './extra-time-open';
import StartStep from './start-step.page';
import { STEP, renderPage, resetKit, rpc } from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const extra = rpc.assessments.extraTime.request.mutate;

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

it('is on in the code that ships', () => {
  expect(EXTRA_TIME_OPEN).toBe(true);
});

it('records a request without a reason and confirms it', async () => {
  const user = userEvent.setup();
  delivery.getStart.mutate.mockResolvedValue(startView());
  extra.mockResolvedValue({ status: 'requested', percent: null });
  renderPage(<StartStep params={{ applicationStepId: STEP }} />);
  expect(await screen.findByText(/You do not need to give a reason/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Ask for extra time' }));
  expect(await screen.findByText(/Request received\./)).toBeInTheDocument();
  expect(extra).toHaveBeenCalledTimes(1);
  expect(extra.mock.calls[0]?.[0]).toEqual({
    assessmentId: '01936f3e-7b1a-7c3d-8e4f-0123456789ad',
    requestId: expect.any(String),
  });
  expect(screen.queryByRole('button', { name: 'Ask for extra time' })).not.toBeInTheDocument();
});

it('shows a request that is already open, with no second button', async () => {
  delivery.getStart.mutate.mockResolvedValue(
    startView({ extraTime: { status: 'requested', percent: null } }),
  );
  renderPage(<StartStep params={{ applicationStepId: STEP }} />);
  expect(await screen.findByText(/request is with the Aptura team/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Ask for extra time' })).not.toBeInTheDocument();
});

it('says how the quiz is marked, and that a person can review it', async () => {
  delivery.getStart.mutate.mockResolvedValue(startView());
  renderPage(<StartStep params={{ applicationStepId: STEP }} />);
  expect(await screen.findByTestId('marking-notice')).toHaveTextContent(
    'This quiz is marked automatically against fixed answers. If you think the marking is wrong, you can ask a person to review your result.',
  );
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
  expect(screen.queryByText(/extra time/i)).not.toBeInTheDocument();
});
