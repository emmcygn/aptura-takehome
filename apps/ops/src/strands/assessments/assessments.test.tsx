// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';

const quizId = '0198b3c4-0000-7000-8000-0000000000a1';
const defaultId = '0198b3c4-0000-7000-8000-0000000000a2';
const archivedId = '0198b3c4-0000-7000-8000-0000000000a3';
const ownerJob = '0198b3c4-0000-7000-8000-0000000000b1';
const poolJob = '0198b3c4-0000-7000-8000-0000000000b2';

const base = {
  kind: 'quiz',
  source: 'job_quiz',
  ownerJobId: null,
  domains: [],
  versions: [{ version: 1, published: true }],
  jobs: [],
  attempts: 0,
  graded: 0,
  passRate: null,
  canReuse: true,
  status: 'active',
};

function library(over: { archived?: boolean } = {}) {
  return {
    items: [
      {
        ...base,
        assessmentId: quizId,
        title: 'Claims accuracy check',
        ownerJobId: ownerJob,
        domains: ['insurance'],
        questionCount: 3,
        passMark: 70,
        versions: [
          { version: 1, published: true },
          { version: 2, published: true },
          { version: 3, published: false },
        ],
        jobs: [{ id: ownerJob, title: 'Claims reviewer', status: 'published', evergreen: false }],
        attempts: 4,
        graded: 4,
        passRate: 75,
        status: over.archived ? 'archived' : 'active',
        canReuse: !over.archived,
      },
      {
        ...base,
        assessmentId: defaultId,
        title: 'Expert screening interview',
        kind: 'video_interview',
        source: 'default',
        questionCount: 2,
        passMark: 60,
        canReuse: false,
      },
      {
        ...base,
        assessmentId: archivedId,
        title: 'Retired quiz',
        questionCount: 5,
        passMark: 80,
        status: 'archived',
        canReuse: false,
      },
    ],
    targets: [
      { id: ownerJob, title: 'Claims reviewer', status: 'published', evergreen: false },
      { id: poolJob, title: 'Clinical reviewers (ongoing)', status: 'draft', evergreen: true },
    ],
  };
}

class Refusal {
  constructor(readonly reason: 'try_again') {}
}

function open(respond: (path: string, input: unknown) => unknown) {
  const calls: { path: string; input: unknown }[] = [];
  network((path, input) => {
    if (path === 'auth.me') return { data: { user: account } };
    calls.push({ path, input });
    const reply = respond(path, input);
    return reply instanceof Refusal ? { reason: reply.reason } : { data: reply };
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/assessments'] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  return calls;
}

it('lists every assessment with its rules, versions, jobs, attempts and pass rate', async () => {
  open(() => library());
  expect(await screen.findByRole('heading', { name: 'Claims accuracy check' })).toBeVisible();
  const card = screen.getByRole('heading', { name: 'Claims accuracy check' }).closest('div[class]')!
    .parentElement!.parentElement!;
  expect(within(card).getByText('3')).toBeVisible();
  expect(within(card).getByText('70%')).toBeVisible();
  expect(within(card).getByText('v2 + draft (3)')).toBeVisible();
  expect(within(card).getByText('4 · 75% pass')).toBeVisible();
  expect(within(card).getByRole('link', { name: 'Claims reviewer' })).toHaveAttribute(
    'href',
    `/jobs/${ownerJob}`,
  );
  expect(within(card).getByRole('link', { name: 'Open in the quiz builder' })).toHaveAttribute(
    'href',
    `/jobs/${ownerJob}/quiz`,
  );
  expect(screen.getByRole('heading', { name: 'Expert screening interview' })).toBeVisible();
  expect(screen.getByRole('heading', { name: 'Retired quiz' })).toBeVisible();
  // Only active quizzes offer reuse; an archived or non-quiz assessment does not.
  expect(screen.getAllByRole('button', { name: /^Reuse / })).toHaveLength(1);
  expect(screen.queryByRole('button', { name: 'Archive Retired quiz' })).toBeNull();
  expect(document.body.textContent).not.toMatch(/correct/i);
});

it('is in the menu', async () => {
  open(() => library());
  expect(await screen.findByRole('link', { name: 'Assessments' })).toBeVisible();
});

it('reuses a quiz on a job that does not have it yet, and reloads', async () => {
  let reused = false;
  const calls = open((path) => {
    if (path === 'assessments.library.reuse') {
      reused = true;
      return { jobId: poolJob, assessmentId: quizId, changed: true };
    }
    return library();
  });
  await screen.findByRole('heading', { name: 'Claims accuracy check' });
  const select = screen.getByRole('combobox', {
    name: 'Reuse Claims accuracy check on another job',
  });
  // A job that already has the quiz is not offered again.
  expect(within(select).queryByRole('option', { name: 'Claims reviewer' })).toBeNull();
  fireEvent.change(select, { target: { value: poolJob } });
  fireEvent.click(screen.getByRole('button', { name: 'Reuse Claims accuracy check' }));
  expect(await screen.findByText(/Added to Clinical reviewers \(ongoing\)/)).toBeVisible();
  expect(calls.find(({ path }) => path === 'assessments.library.reuse')?.input).toEqual({
    assessmentId: quizId,
    jobId: poolJob,
  });
  expect(reused).toBe(true);
  await waitFor(() =>
    expect(calls.filter(({ path }) => path === 'assessments.library.list').length).toBeGreaterThan(
      1,
    ),
  );
});

it('shows the refusal when the server will not reuse a quiz', async () => {
  open((path) => (path === 'assessments.library.reuse' ? new Refusal('try_again') : library()));
  await screen.findByRole('heading', { name: 'Claims accuracy check' });
  fireEvent.change(
    screen.getByRole('combobox', { name: 'Reuse Claims accuracy check on another job' }),
    { target: { value: poolJob } },
  );
  fireEvent.click(screen.getByRole('button', { name: 'Reuse Claims accuracy check' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/Someone else made a change/);
  expect(screen.queryByText(/Added to/)).toBeNull();
});

it('asks before archiving, says what stays, and archives', async () => {
  const calls = open((path) => {
    if (path === 'assessments.library.archive') return { assessmentId: quizId, changed: true };
    return library();
  });
  await screen.findByRole('heading', { name: 'Claims accuracy check' });
  fireEvent.click(screen.getByRole('button', { name: 'Archive Claims accuracy check' }));
  const dialog = await screen.findByRole('alertdialog');
  expect(within(dialog).getByText(/every attempt taken, keep it/)).toBeVisible();
  expect(calls.some(({ path }) => path === 'assessments.library.archive')).toBe(false);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Archive' }));
  await waitFor(() =>
    expect(calls.find(({ path }) => path === 'assessments.library.archive')?.input).toEqual({
      assessmentId: quizId,
    }),
  );
});
