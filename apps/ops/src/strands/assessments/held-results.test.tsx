// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';

const attemptId = '0198b3c4-0000-7000-8000-000000000001';

const row = {
  attemptId,
  expertName: 'Grace Nakamura',
  title: 'Clinical research fundamentals',
  jobTitle: 'Protocol reviewer',
  autoScore: 85,
  passScore: 70,
  submittedAt: '2026-12-02T10:00:00.000Z',
  endReason: 'handed_in',
  questions: 2,
  answered: 2,
  suggestedPass: true,
};

const second = {
  ...row,
  attemptId: '0198b3c4-0000-7000-8000-000000000002',
  expertName: 'Tomas Okafor',
};

function open() {
  let released = false;
  const calls: { path: string; input: unknown }[] = [];
  network((path, input) => {
    calls.push({ path, input });
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'assessments.heldResults.list') {
      const { cursor, search } = (input ?? {}) as { cursor?: string; search?: string };
      if (released || (search && !row.expertName.includes(search))) {
        return { data: { items: [], nextCursor: null, total: { count: 0, exact: true } } };
      }
      if (cursor === 'p2') return { data: { items: [second], nextCursor: null, total: null } };
      return { data: { items: [row], nextCursor: 'p2', total: { count: 2, exact: true } } };
    }
    if (path === 'assessments.heldResults.release') {
      released = true;
      return { data: { attemptId, passed: (input as { passed: boolean }).passed } };
    }
    return { data: null };
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/assessments/held'] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  return calls;
}

it('shows each held attempt with the score and answers, for ops only', async () => {
  open();
  const list = within(await screen.findByRole('list', { name: 'Held results' }));
  expect(list.getByText('Grace Nakamura')).toBeVisible();
  expect(list.getByText('Clinical research fundamentals · for Protocol reviewer')).toBeVisible();
  expect(list.getByText('85 / 100 (pass mark 70)')).toBeVisible();
  expect(list.getByText('2 of 2 questions answered')).toBeVisible();
  expect(list.getByText('Score suggests pass')).toBeVisible();
});

it('releases a fail with a note, once, and clears the row', async () => {
  const calls = open();
  fireEvent.change(await screen.findByLabelText(/^Note/), {
    target: { value: 'Answer 2 copied from the brief.' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Release fail for Grace Nakamura' }));
  expect(await screen.findByText('Nothing waiting for review.')).toBeVisible();
  const sent = calls.filter(({ path }) => path === 'assessments.heldResults.release');
  expect(sent).toHaveLength(1);
  expect(sent[0]?.input).toMatchObject({
    attemptId,
    passed: false,
    note: 'Answer 2 copied from the brief.',
  });
  await waitFor(() => expect(screen.queryByText('Grace Nakamura')).not.toBeInTheDocument());
});

it('shows 1 of 2, loads the next page on request, and searches on the server', async () => {
  const calls = open();
  await screen.findByRole('list', { name: 'Held results' });
  const more = screen.getByRole('navigation', { name: 'More held results' });
  expect(within(more).getByText('Showing 1 of 2')).toBeVisible();
  fireEvent.click(within(more).getByRole('button', { name: 'Load more' }));
  expect(await screen.findByText('Tomas Okafor')).toBeVisible();
  expect(within(more).getByText('Showing 2 of 2')).toBeVisible();
  expect(
    calls.filter(({ path }) => path === 'assessments.heldResults.list').at(-1)?.input,
  ).toMatchObject({ cursor: 'p2' });
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search by expert or quiz' }), {
    target: { value: 'Nobody' },
  });
  expect(await screen.findByText('No held results match.')).toBeVisible();
  expect(
    calls.filter(({ path }) => path === 'assessments.heldResults.list').at(-1)?.input,
  ).toMatchObject({ search: 'Nobody' });
});

// Compliance C63: a fail closes the application, so it is never released without a reason.
it('does not release a fail without a note of at least 10 characters', async () => {
  const calls = open();
  fireEvent.change(await screen.findByLabelText(/^Note/), { target: { value: 'too short' } });
  fireEvent.click(screen.getByRole('button', { name: 'Release fail for Grace Nakamura' }));
  expect(
    await screen.findByText('Say why this is a fail, in at least 10 characters.'),
  ).toBeVisible();
  expect(calls.filter(({ path }) => path === 'assessments.heldResults.release')).toHaveLength(0);
  expect(screen.getByText(/disclosed if they ask for their data/)).toBeVisible();
});
