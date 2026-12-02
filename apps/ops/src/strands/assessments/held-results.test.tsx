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

function open() {
  let released = false;
  const calls: { path: string; input: unknown }[] = [];
  network((path, input) => {
    calls.push({ path, input });
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'assessments.heldResults.list') return { data: released ? [] : [row] };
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
