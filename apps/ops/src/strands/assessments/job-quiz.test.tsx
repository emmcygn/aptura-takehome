// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';

const jobId = '0198b3c4-0000-7000-8000-0000000000c1';
const versionId = '0198b3c4-0000-7000-8000-0000000000c2';
const assessmentId = '0198b3c4-0000-7000-8000-0000000000c3';
const questions = [1, 2, 3].map((number) => ({
  prompt: `Question ${number}?`,
  options: [
    { text: 'Right', correct: true },
    { text: 'Wrong', correct: false },
  ],
}));
const draft = (holdForReview: boolean) => ({
  assessmentId,
  versionId,
  version: 1,
  title: 'Claims quiz',
  passMark: 70,
  holdForReview,
  questions,
  publishedAt: null,
  assessmentStatus: 'draft',
});

function open(holdForReview: boolean) {
  const calls: { path: string; input: unknown }[] = [];
  network((path, input) => {
    if (path === 'auth.me') return { data: { user: account } };
    calls.push({ path, input });
    if (path === 'assessments.jobQuiz.get') {
      return {
        data: { jobId, quiz: { assessmentId, draft: draft(holdForReview), published: null } },
      };
    }
    return { data: { jobId, assessmentId, versionId, version: 1 } };
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: [`/jobs/${jobId}/quiz`] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  return calls;
}

// Review comment (/assessments/:id/result): "a toggle at quiz creation time to not have live
// scoring appear and results to be pending following manual review. Ops should be able to set this."
it('shows the saved "hold results for review" setting and sends a change with the draft', async () => {
  const calls = open(false);
  const toggle = await screen.findByRole('checkbox', { name: /Hold results for review/ });
  expect(toggle).not.toBeChecked();
  fireEvent.click(toggle);
  expect(toggle).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
  await waitFor(() =>
    expect(
      calls.find((call) => call.path === 'assessments.jobQuiz.updateDraft')?.input,
    ).toMatchObject({ quiz: { holdForReview: true } }),
  );
});

it('loads a draft that already holds results', async () => {
  open(true);
  expect(await screen.findByRole('checkbox', { name: /Hold results for review/ })).toBeChecked();
});

const emptyJobId = '0198b3c4-0000-7000-8000-000000000001';

// Swarm minor 8: a pass mark of 150 went to the server and came back as a 400.
it('highlights a pass mark over 100 and sends nothing', async () => {
  const sent: string[] = [];
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'assessments.jobQuiz.get') return { data: { quiz: null } };
    sent.push(path);
    return { data: null };
  });
  const router = createAppRouter(
    createMemoryHistory({ initialEntries: [`/jobs/${emptyJobId}/quiz`] }),
  );
  render(<App router={router} />, { onCaughtError: () => undefined });
  const passMark = await screen.findByLabelText(/^Pass mark/);
  fireEvent.change(passMark, { target: { value: '150' } });
  expect(screen.getAllByText('Enter a number from 0 to 100.').length).toBeGreaterThan(1);
  fireEvent.click(screen.getByRole('button', { name: /Save draft/ }));
  expect(await screen.findByText('Check the highlighted fields.')).toBeVisible();
  expect(sent.filter((path) => path.startsWith('assessments.jobQuiz.create'))).toEqual([]);
});
