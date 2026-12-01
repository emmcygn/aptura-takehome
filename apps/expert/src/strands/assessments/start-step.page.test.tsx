// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { QueryClient, QueryClientProvider, queryOptions } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import StartStep from './start-step.page';

const requests = vi.hoisted(() => ({
  startPage: vi.fn(),
  start: vi.fn(),
  saveAnswers: vi.fn(),
  submit: vi.fn(),
}));

vi.mock('../../router', () => ({
  usePrivateApi: () => {
    const rpc = {
      assessments: {
        startPage: { query: requests.startPage },
        start: { mutate: requests.start },
        saveAnswers: { mutate: requests.saveAnswers },
        submit: { mutate: requests.submit },
      },
    };
    return {
      forWrite: () => rpc,
      query: (key: readonly unknown[], read: (rpc: unknown, signal: AbortSignal) => unknown) =>
        queryOptions({ queryKey: key, queryFn: ({ signal }) => read(rpc, signal) }),
    };
  },
}));

afterEach(cleanup);

beforeEach(() => {
  vi.resetAllMocks();
  requests.startPage.mockResolvedValue({
    status: { status: 'ready', remaining: 2 },
    timeLimitSeconds: 120,
    remaining: 2,
    attempt: null,
  });
});

function openPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <StartStep params={{ applicationStepId: '01936f3e-7b1a-7c3d-8e4f-0123456789ab' }} />
    </QueryClientProvider>,
  );
}

it('reads the practice rules without starting an attempt', async () => {
  openPage();
  expect(await screen.findByRole('button', { name: 'Start practice quiz' })).toBeEnabled();
  expect(screen.getByText(/2 attempts left/)).toBeInTheDocument();
  expect(screen.getByText(/2 minutes/)).toBeInTheDocument();
  expect(requests.start).not.toHaveBeenCalled();
  expect(requests.saveAnswers).not.toHaveBeenCalled();
});

it('shows a save error and lets the expert retry with the same draft', async () => {
  const keyboard = userEvent.setup();
  const now = new Date();
  const attempt = {
    id: 'attempt',
    state: 'open',
    revision: 0,
    answers: {},
    serverTime: now.toISOString(),
    endReason: null,
    dueAt: new Date(now.getTime() + 120_000).toISOString(),
    cutoffAt: new Date(now.getTime() + 125_000).toISOString(),
    questions: [{ id: 'q1', prompt: 'Choose an option', options: ['First', 'Second'] }],
  };
  requests.start.mockResolvedValue({
    status: { status: 'resume' },
    timeLimitSeconds: 120,
    remaining: 1,
    attempt,
  });
  requests.saveAnswers.mockRejectedValueOnce(new Error('connection failed'));
  requests.saveAnswers.mockResolvedValueOnce({
    outcome: 'saved',
    attempt: { ...attempt, revision: 1, answers: { q1: 1 } },
  });
  openPage();
  fireEvent.click(await screen.findByRole('button', { name: 'Start practice quiz' }));
  const option = await screen.findByRole('radio', { name: 'Second' });
  option.focus();
  await keyboard.keyboard(' ');
  expect(option).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Save answers' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not confirm your save');
  fireEvent.click(screen.getByRole('button', { name: 'Save answers' }));
  expect(await screen.findByText('Answers saved.')).toBeInTheDocument();
  expect(requests.saveAnswers).toHaveBeenCalledTimes(2);
  expect(requests.saveAnswers.mock.calls.map(([input]) => input)).toEqual([
    { attemptId: 'attempt', revision: 0, answers: { q1: 1 } },
    { attemptId: 'attempt', revision: 0, answers: { q1: 1 } },
  ]);
});

it('recovers a lost hand-in reply by reading the saved result without resending', async () => {
  const now = new Date();
  const attempt = {
    id: 'attempt',
    state: 'open',
    revision: 1,
    answers: { q1: 1 },
    serverTime: now.toISOString(),
    endReason: null,
    dueAt: new Date(now.getTime() + 120_000).toISOString(),
    cutoffAt: new Date(now.getTime() + 125_000).toISOString(),
    questions: [{ id: 'q1', prompt: 'Choose an option', options: ['First', 'Second'] }],
  };
  const page = { status: { status: 'resume' }, timeLimitSeconds: 120, remaining: 1, attempt };
  requests.startPage.mockResolvedValueOnce(page).mockResolvedValueOnce({
    ...page,
    status: { status: 'blocked', reason: 'result_updating' },
    attempt: { ...attempt, state: 'passed', endReason: 'handed_in' },
  });
  requests.submit.mockRejectedValueOnce(new Error('reply lost'));
  openPage();
  fireEvent.click(await screen.findByRole('button', { name: 'Hand in' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not confirm your hand-in');
  expect(screen.getByRole('button', { name: 'Hand in' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  expect(await screen.findByText('You passed the practice quiz.')).toBeInTheDocument();
  expect(requests.submit).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'Check status' })).toBeEnabled();
});

it('checks a timed-out sitting without making an automatic write', async () => {
  const now = new Date();
  const attempt = {
    id: 'attempt',
    state: 'open',
    revision: 0,
    answers: {},
    serverTime: now.toISOString(),
    endReason: null,
    dueAt: new Date(now.getTime() - 5_000).toISOString(),
    cutoffAt: now.toISOString(),
    questions: [{ id: 'q1', prompt: 'Choose an option', options: ['First', 'Second'] }],
  };
  const page = { status: { status: 'resume' }, timeLimitSeconds: 120, remaining: 1, attempt };
  requests.startPage.mockResolvedValueOnce(page).mockResolvedValueOnce({
    ...page,
    status: { status: 'ready', remaining: 1 },
    attempt: { ...attempt, state: 'ended', endReason: 'time_limit' },
  });
  openPage();
  expect(
    await screen.findByText('Time expired and the attempt ended without a result.'),
  ).toBeInTheDocument();
  expect(requests.start).not.toHaveBeenCalled();
  expect(requests.saveAnswers).not.toHaveBeenCalled();
  expect(requests.submit).not.toHaveBeenCalled();
});

it('allows a manual status check while the cutoff job is still pending', async () => {
  const now = new Date();
  const attempt = {
    id: 'attempt',
    state: 'open',
    revision: 0,
    answers: {},
    serverTime: now.toISOString(),
    endReason: null,
    dueAt: new Date(now.getTime() - 5_000).toISOString(),
    cutoffAt: now.toISOString(),
    questions: [{ id: 'q1', prompt: 'Choose an option', options: ['First', 'Second'] }],
  };
  const page = { status: { status: 'resume' }, timeLimitSeconds: 120, remaining: 1, attempt };
  requests.startPage
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce({
      ...page,
      attempt: { ...attempt, serverTime: new Date(now.getTime() + 1).toISOString() },
    })
    .mockResolvedValue({
      ...page,
      status: { status: 'ready', remaining: 1 },
      attempt: { ...attempt, state: 'ended', endReason: 'time_limit' },
    });
  openPage();
  expect(await screen.findByRole('timer')).toHaveTextContent('Time limit reached');
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(requests.startPage).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  expect(await screen.findByText(/ended without a result/)).toBeInTheDocument();
});

it('can close a still-open attempt after the server confirms the cutoff has passed', async () => {
  const now = new Date();
  const attempt = {
    id: 'attempt',
    state: 'open',
    revision: 1,
    answers: { q1: 1 },
    serverTime: now.toISOString(),
    endReason: null,
    dueAt: new Date(now.getTime() - 6_000).toISOString(),
    cutoffAt: new Date(now.getTime() - 1_000).toISOString(),
    questions: [{ id: 'q1', prompt: 'Choose an option', options: ['First', 'Second'] }],
  };
  const finished = { ...attempt, state: 'passed', endReason: 'time_limit' };
  const page = { status: { status: 'resume' }, timeLimitSeconds: 120, remaining: 1, attempt };
  let closed = false;
  requests.startPage.mockImplementation(() =>
    Promise.resolve(closed ? { ...page, attempt: finished } : page),
  );
  requests.submit.mockImplementation(() => {
    closed = true;
    return Promise.resolve({ outcome: 'closed', attempt: finished });
  });
  openPage();
  const close = await screen.findByRole('button', { name: 'Finish timed-out attempt' });
  expect(requests.submit).not.toHaveBeenCalled();
  fireEvent.click(close);
  expect(await screen.findByText('You passed the practice quiz.')).toBeInTheDocument();
  expect(requests.submit).toHaveBeenCalledWith(
    { attemptId: 'attempt', revision: 1 },
    expect.anything(),
  );
});
