// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';

const projectId = '0198b3c4-0000-7000-8000-000000000001';

function project(jobs: unknown[]) {
  return {
    project: {
      id: projectId,
      name: 'Oncology trial protocol review',
      clientName: null,
      description: 'Review protocols.',
      status: 'active',
      requiredSkills: ['protocol review'],
      requiredDomains: [],
      headcountTarget: 5,
      startsOn: null,
      endsOn: null,
    },
    jobs,
    activeCount: 0,
    nextStatuses: [],
  };
}

function open(jobs: unknown[]) {
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'projects.opsGet') return { data: project(jobs) };
    if (path === 'projects.invitations') {
      return { data: { items: [], nextCursor: null, total: { count: 0, exact: true } } };
    }
    if (path === 'matching.list') return { data: { rows: [] } };
    return { data: null };
  });
  const router = createAppRouter(
    createMemoryHistory({ initialEntries: [`/projects/${projectId}`] }),
  );
  render(<App router={router} />, { onCaughtError: () => undefined });
}

// Swarm M5: every invite started at £90 per hour, while the job paid US$450 per case.
it("starts the invite pay from the project's job, in its currency and unit", async () => {
  open([
    {
      id: '0198b3c4-0000-7000-8000-000000000002',
      title: 'Oncology evidence reviewer',
      status: 'published',
      rateMinMinor: 45000,
      rateMaxMinor: 45000,
      rateCurrency: 'USD',
      rateUnit: 'case',
    },
  ]);
  expect(await screen.findByLabelText('Rate')).toHaveValue('450');
  expect(screen.getByLabelText('Currency')).toHaveValue('USD');
  expect(screen.getByLabelText('Per')).toHaveValue('case');
});

it('leaves the rate empty when no job lists pay', async () => {
  open([]);
  expect(await screen.findByLabelText('Rate')).toHaveValue('');
});
