// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';

const projectId = '0198b3c4-0000-7000-8000-0000000000a1';
const stuck = (over: Record<string, unknown>) => ({
  applicationId: '0198b3c4-0000-7000-8000-000000000001',
  expertId: '0198b3c4-0000-7000-8000-000000000011',
  expertName: 'Ada Expert',
  jobId: '0198b3c4-0000-7000-8000-000000000021',
  jobTitle: 'Clinical reviewer',
  projectId,
  projectName: 'Atlas',
  stage: 'identity',
  reasonCode: 'identity_failed',
  reason: 'Identity check failed: document expired',
  daysInStage: 5,
  stageSince: '2026-11-27T10:00:00.000Z',
  actions: [
    { kind: 'nudge', label: 'Send reminder' },
    { kind: 'open_expert', label: 'Open expert record', href: '/experts/e1' },
  ],
  ...over,
});

const counts = {
  applied: 0,
  assessment: 1,
  identity: 1,
  offer: 0,
  contract: 0,
  ready: 1,
  staffed: 0,
};
const rows = [
  stuck({}),
  stuck({
    applicationId: '0198b3c4-0000-7000-8000-000000000002',
    expertName: 'Grace Expert',
    stage: 'assessment',
    reasonCode: 'quiz_not_submitted',
    reason: 'Quiz started 3 days ago, not submitted',
    daysInStage: 3,
  }),
  stuck({
    applicationId: '0198b3c4-0000-7000-8000-000000000003',
    expertName: 'Linus Expert',
    stage: 'ready',
    reasonCode: 'ready_not_staffed',
    reason: 'Ready 10 days, not staffed',
    daysInStage: 10,
    actions: [
      { kind: 'invite_to_project', label: 'Invite to project', href: `/projects/${projectId}` },
      { kind: 'open_expert', label: 'Open expert record', href: '/experts/e3' },
      { kind: 'move_back', label: 'Move back a stage' },
    ],
  }),
];

function open(respond: (path: string, input: unknown) => unknown) {
  const calls: { path: string; input: unknown }[] = [];
  network((path, input) => {
    if (path === 'auth.me') return { data: { user: account } };
    calls.push({ path, input });
    return { data: respond(path, input) };
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/onboarding'] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  return calls;
}

const board = (input: unknown) => {
  const { stage, minDays } = (input ?? {}) as { stage?: string; minDays?: number };
  const shown = rows.filter(
    (r) =>
      (stage === undefined || r.stage === stage) &&
      (minDays === undefined || r.daysInStage >= minDays),
  );
  return {
    counts,
    rows: shown,
    projects: [{ id: projectId, name: 'Atlas' }],
    canMoveBack: true,
    countsExact: true,
    nextCursor: null,
  };
};

it('groups by stage with a count per stage, the reason, days and actions', async () => {
  open((path, input) => board(input));
  expect(await screen.findByText('Identity check failed: document expired')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: /Identity/ })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Assessment/ })).toHaveTextContent('Assessment 1');
  expect(screen.getByText('5 days in stage')).toBeInTheDocument();
  expect(screen.getByText('Ready 10 days, not staffed')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Invite to project: Linus Expert' })).toHaveAttribute(
    'href',
    `/projects/${projectId}`,
  );
});

it('filters by stage and by days', async () => {
  const calls = open((path, input) => board(input));
  await screen.findByText('Identity check failed: document expired');
  fireEvent.click(screen.getByRole('button', { name: /^Ready/ }));
  await waitFor(() =>
    expect(screen.queryByText('Quiz started 3 days ago, not submitted')).toBeNull(),
  );
  expect(screen.getByText('Ready 10 days, not staffed')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'All stages' }));
  fireEvent.change(screen.getByLabelText('Stuck for more than (days)'), { target: { value: '7' } });
  // The days box waits for typing to stop before it asks the server.
  await waitFor(() =>
    expect(calls.some((c) => (c.input as { minDays?: number } | undefined)?.minDays === 7)).toBe(
      true,
    ),
  );
  expect(await screen.findByText('Ready 10 days, not staffed')).toBeInTheDocument();
  expect(screen.queryByText('Quiz started 3 days ago, not submitted')).toBeNull();
});

it('sends one reminder for a double click', async () => {
  const calls = open((path, input) =>
    path === 'onboarding.nudgeExpert' ? { status: 'queued', sentTo: 'Ada Expert' } : board(input),
  );
  const button = await screen.findByRole('button', { name: 'Send reminder: Ada Expert' });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(await screen.findByText('Reminder emailed to Ada Expert.')).toBeInTheDocument();
  expect(calls.filter((c) => c.path === 'onboarding.nudgeExpert')).toHaveLength(1);
});

it('asks before moving someone back, and only then calls it', async () => {
  const calls = open((path, input) =>
    path === 'onboarding.moveBackOneStage' ? { lines: ['Moved back.'] } : board(input),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Move back a stage: Linus Expert' }));
  const dialog = await screen.findByRole('alertdialog');
  expect(within(dialog).getByText(/local demo only/i)).toBeInTheDocument();
  expect(calls.some((c) => c.path === 'onboarding.moveBackOneStage')).toBe(false);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Move back' }));
  await waitFor(() =>
    expect(calls.find((c) => c.path === 'onboarding.moveBackOneStage')?.input).toEqual({
      applicationId: '0198b3c4-0000-7000-8000-000000000003',
      confirm: true,
    }),
  );
});

it('says nobody is stuck when the board is empty', async () => {
  open(() => ({
    counts,
    rows: [],
    projects: [],
    canMoveBack: false,
    countsExact: true,
    nextCursor: null,
  }));
  expect(await screen.findByText('Nobody is stuck here.')).toBeInTheDocument();
});

it('clears the board and shows no access when the API refuses ops', async () => {
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    return { reason: 'wrong_site' };
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/onboarding'] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  await screen.findByText(/Your account can't open the stuck board/);
  expect(screen.queryByText('Ada Expert')).toBeNull();
});

it('asks the server for the next page and keeps the rows already shown', async () => {
  const calls = open((path, input) => {
    const { cursor } = (input ?? {}) as { cursor?: string };
    const all = board(input);
    return cursor === undefined
      ? { ...all, rows: all.rows.slice(0, 1), nextCursor: 'next' }
      : { ...all, counts: null, projects: [], rows: all.rows.slice(1), nextCursor: null };
  });
  const more = await screen.findByRole('navigation', { name: 'More of the board' });
  fireEvent.click(within(more).getByRole('button', { name: 'Load more' }));
  expect(await screen.findByText('Ready 10 days, not staffed')).toBeInTheDocument();
  expect(
    calls
      .filter((c) => c.path === 'onboarding.stuckBoard')
      .map((c) => (c.input as { cursor?: string }).cursor),
  ).toContain('next');
  // The counts from the first page stay.
  expect(screen.getByRole('button', { name: /Assessment/ })).toHaveTextContent('Assessment 1');
});

it('searches by expert or job on the server', async () => {
  const calls = open((path, input) => board(input));
  await screen.findByText('Identity check failed: document expired');
  fireEvent.change(screen.getByLabelText('Search by expert or job'), {
    target: { value: 'Linus' },
  });
  await waitFor(() =>
    expect(
      calls.some((c) => (c.input as { search?: string } | undefined)?.search === 'Linus'),
    ).toBe(true),
  );
});
