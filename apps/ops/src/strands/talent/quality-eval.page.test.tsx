// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';

const suite = {
  assessor: 'fake-v1',
  kappa: 0.87,
  observedAgreement: 93.8,
  labels: 16,
  trusted: false,
  enoughLabels: false,
  provisional: true,
  badge: 'Provisional (16 of 200 labels)',
  summary: 'Judge provisional for this project.',
  byCategory: [{ category: 'mediocre', humanMean: 2.5, aiMean: 3.2, agreement: 100 }],
  rows: [
    {
      id: 'good_01',
      category: 'good',
      task: 'Review the statistics section.',
      output: 'The sample size is too small.',
      humanScore: 5,
      humanPass: true,
      aiScore: 5,
      aiPass: true,
      aiFlags: [],
      rationale: '7 rubric terms, no hedges.',
      agree: true,
      gap: 0,
    },
  ],
};

const plan = {
  enabled: false,
  reason: 'off',
  model: 'claude-test',
  maxSamples: 20,
  sampleIds: ['good_01'],
  estimate: { typicalUsd: 0.01, maxUsd: 0.05 },
};

function open() {
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'quality.evalSuite') return { data: suite };
    if (path === 'quality.claudeEval') return { data: plan };
    return { data: null };
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/quality/eval'] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
}

// Compliance C9: below 200 labels the page says provisional, never trusted.
it('explains the verdict and the numbers in plain words', async () => {
  open();
  expect(await screen.findByText('Provisional (16 of 200 labels)')).toBeVisible();
  expect(screen.queryByText(/^Trusted/)).not.toBeInTheDocument();
  expect(screen.getByText(/The AI gave the same pass or fail as a person on/)).toHaveTextContent(
    'Not yet. The AI gave the same pass or fail as a person on 93.8% of 16 samples. Its agreement score is 0.87; we trust it from 0.6, once at least 200 samples are labelled.',
  );
  expect(screen.getByText('fake-v1 (a rules-based stand-in, not a real AI)')).toBeVisible();
  expect(screen.getByText('What these numbers mean')).toBeInTheDocument();
  expect(screen.getByText('Agreement score (κ, "kappa")')).toBeInTheDocument();

  const table = screen.getByRole('table', { name: 'How close the AI was, by kind of work' });
  expect(within(table).getByRole('rowheader', { name: 'So-so work' })).toBeVisible();
  expect(within(table).getByRole('columnheader', { name: 'Same pass/fail' })).toBeVisible();

  expect(screen.getByText('Sample good_01')).toBeVisible();
  expect(screen.getByText(/Person scored 5 \/ 5 \(pass\) · AI scored 5\.0 \/ 5/)).toBeVisible();
  expect(screen.getByText('Why the AI scored it this way:')).toBeVisible();
});

it('links to the rubric editor', async () => {
  open();
  expect(await screen.findByRole('link', { name: 'Open the rubric editor' })).toHaveAttribute(
    'href',
    '/quality/rubrics',
  );
});
