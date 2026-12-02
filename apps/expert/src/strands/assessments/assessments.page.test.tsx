// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Assessments from './assessments.page';
import {
  ATTEMPT,
  STEP,
  mineAttempt,
  mineStep,
  minePage,
  renderPage,
  resetKit,
  rpc,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const listMine = rpc.assessments.delivery.listMine.query;

beforeEach(resetKit);
afterEach(cleanup);

it('says where assessments come from when there are none, and links to opportunities', async () => {
  listMine.mockResolvedValue(minePage());
  renderPage(<Assessments />);
  expect(await screen.findByText('You have no assessments yet')).toBeInTheDocument();
  expect(screen.getByText(/when you apply for a role or join a project/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Browse opportunities' })).toHaveAttribute(
    'href',
    '/opportunities',
  );
});

it('lists steps with what to do next, and past attempts with the right link', async () => {
  listMine.mockResolvedValue({
    steps: [
      {
        applicationStepId: STEP,
        title: 'Protocol quiz',
        kind: 'quiz',
        jobTitle: 'Reviewer',
        stepState: 'available',
        startPath: `/assessments/start/step/${STEP}`,
      },
      {
        applicationStepId: 'x',
        title: 'Case study',
        kind: 'written',
        jobTitle: 'Reviewer',
        stepState: 'locked',
        startPath: '/assessments/start/step/x',
      },
    ],
    attempts: [
      {
        attemptId: ATTEMPT,
        title: 'Protocol quiz',
        kind: 'quiz',
        state: 'open',
        startedAt: '2026-12-01T10:00:00.000Z',
        endedAt: null,
      },
      {
        attemptId: 'done',
        title: 'Older quiz',
        kind: 'quiz',
        state: 'passed',
        startedAt: '2026-11-01T10:00:00.000Z',
        endedAt: '2026-11-01T10:10:00.000Z',
      },
    ],
  });
  renderPage(<Assessments />);
  expect(await screen.findByRole('link', { name: 'Open Protocol quiz' })).toHaveAttribute(
    'href',
    `/assessments/start/step/${STEP}`,
  );
  expect(screen.getByText(/Locked\. Finish the earlier steps first\./)).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Open Case study' })).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Continue Protocol quiz' })).toHaveAttribute(
    'href',
    `/assessments/${ATTEMPT}`,
  );
  expect(screen.getByRole('link', { name: 'View result of Older quiz' })).toHaveAttribute(
    'href',
    '/assessments/done/result',
  );
  expect(document.body.textContent).not.toMatch(/score/i);
});

it('adds both lists from the next page, skips repeats, and stops when there are no more', async () => {
  const user = userEvent.setup();
  listMine
    .mockResolvedValueOnce(
      minePage({
        steps: [mineStep('s1', 'First step')],
        attempts: [mineAttempt('a1', 'First attempt')],
        nextCursor: 'c1',
      }),
    )
    .mockResolvedValueOnce(
      minePage({
        steps: [mineStep('s1', 'First step'), mineStep('s2', 'Second step')],
        attempts: [mineAttempt('a1', 'First attempt'), mineAttempt('a2', 'Second attempt')],
        nextCursor: null,
      }),
    );
  renderPage(<Assessments />);
  await screen.findByText('First step');
  expect(listMine.mock.calls[0]?.[0]).toEqual({});
  await user.click(screen.getByRole('button', { name: 'Load more' }));
  expect(await screen.findByText('Second step')).toBeInTheDocument();
  expect(listMine.mock.calls[1]?.[0]).toEqual({ cursor: 'c1' });
  expect(screen.getAllByText('First step')).toHaveLength(1);
  expect(screen.getAllByText('First attempt')).toHaveLength(1);
  expect(screen.getByText('Second attempt')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
});

it('keeps what is on screen when loading more fails, and retries the same page', async () => {
  const user = userEvent.setup();
  listMine
    .mockResolvedValueOnce(minePage({ steps: [mineStep('s1', 'First step')], nextCursor: 'c1' }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(minePage({ steps: [mineStep('s2', 'Second step')], nextCursor: null }));
  renderPage(<Assessments />);
  await screen.findByText('First step');
  await user.click(screen.getByRole('button', { name: 'Load more' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/could not load more/i);
  expect(screen.getByText('First step')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Try loading more again' }));
  expect(await screen.findByText('Second step')).toBeInTheDocument();
  expect(listMine.mock.calls.map(([input]) => input)).toEqual([
    {},
    { cursor: 'c1' },
    { cursor: 'c1' },
  ]);
  expect(screen.getByText('First step')).toBeInTheDocument();
});

it('starts again from the first page after Refresh', async () => {
  const user = userEvent.setup();
  listMine
    .mockResolvedValueOnce(minePage({ steps: [mineStep('s1', 'Old step')], nextCursor: 'c1' }))
    .mockResolvedValueOnce(minePage({ steps: [mineStep('s2', 'Page two')], nextCursor: null }))
    .mockResolvedValueOnce(minePage({ steps: [mineStep('s3', 'Fresh step')], nextCursor: 'c9' }));
  renderPage(<Assessments />);
  await screen.findByText('Old step');
  await user.click(screen.getByRole('button', { name: 'Load more' }));
  await screen.findByText('Page two');
  await user.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(await screen.findByText('Fresh step')).toBeInTheDocument();
  expect(listMine.mock.calls[2]?.[0]).toEqual({});
  expect(screen.queryByText('Old step')).not.toBeInTheDocument();
  expect(screen.queryByText('Page two')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Load more' })).toBeInTheDocument();
});

it('shows the empty state only when there are no rows and no more pages', async () => {
  listMine.mockResolvedValue(minePage({ nextCursor: 'c1' }));
  renderPage(<Assessments />);
  expect(await screen.findByRole('button', { name: 'Load more' })).toBeInTheDocument();
  expect(screen.queryByText('You have no assessments yet')).not.toBeInTheDocument();
});

it('shows an error with a retry', async () => {
  listMine.mockRejectedValue(new Error('offline'));
  renderPage(<Assessments />);
  expect(await screen.findByRole('alert')).toHaveTextContent(/could not be loaded/);
  expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
});
