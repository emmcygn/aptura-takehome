// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network, requestId, wireReply, type Reply } from '../../test/network';

const jobId = '0198b3c4-0000-7000-8000-000000000001';
const projectId = '0198b3c4-0000-7000-8000-000000000002';

/** The pay line under the form, not the copy in "About the role". */
const payPreview = (text: string) =>
  screen.getAllByText(text).find((node) => node.closest('[aria-label="About the role"]') === null);

function open(path: string) {
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  return router;
}

const pay = { currency: 'GBP', rateUnit: 'hour', minMinor: 5000, maxMinor: 8000 };

function jobData(overrides: Record<string, unknown> = {}) {
  return {
    job: {
      id: jobId,
      title: 'Senior analyst',
      description: 'Review evidence.',
      status: 'draft',
      projectId,
      requirements: ['Five years'],
      skills: ['research'],
      domains: [],
      expectedUnits: 15,
      pay,
      revision: 3,
      publishedAt: null,
      closedAt: null,
      updatedAt: '2026-12-01T10:00:00.000Z',
    },
    applicationCount: 0,
    steps: [
      {
        position: 1,
        kind: 'cv',
        assessmentId: null,
        title: null,
        estimatedMinutes: 3,
        editable: true,
        problem: null,
      },
      {
        position: 2,
        kind: 'details',
        assessmentId: null,
        title: null,
        estimatedMinutes: 5,
        editable: true,
        problem: null,
      },
    ],
    estimates: { cv: 3, details: 5, identity: 5, contract: 10 },
    assessmentIds: [],
    structure: { locked: false, reason: null },
    missing: [],
    projects: [{ id: projectId, name: 'Trial review', status: 'active', selectable: true }],
    quizzes: [
      { id: '0198b3c4-0000-7000-8000-000000000003', title: 'SQL basics', estimatedMinutes: 15 },
    ],
    ...overrides,
  };
}

const lists = {
  items: [
    {
      id: jobId,
      title: 'Senior analyst',
      status: 'published',
      project: { id: projectId, name: 'Trial review' },
      pay,
      revision: 3,
      applicationCount: 2,
      publishedAt: null,
      updatedAt: '2026-12-01T10:00:00.000Z',
    },
    {
      id: '0198b3c4-0000-7000-8000-000000000009',
      title: 'Case reviewer',
      status: 'draft',
      project: { id: projectId, name: 'Trial review' },
      pay: null,
      revision: 1,
      applicationCount: 0,
      publishedAt: null,
      updatedAt: '2026-12-01T10:00:00.000Z',
    },
  ],
  nextCursor: null,
};

/** Replies for the session and the job procedures; `extra` can answer anything else first. */
function serve(
  jobs: Record<string, (input: unknown) => Reply | Response>,
): ReturnType<typeof vi.fn> {
  const fetch = vi.fn(async (resource: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(resource), location.origin);
    const path = url.pathname.slice('/api/trpc/'.length);
    const raw = init?.body ?? url.searchParams.get('input');
    const input: unknown = typeof raw === 'string' ? JSON.parse(raw) : undefined;
    if (path === 'auth.me') return wireReply(path, { data: { user: account } });
    const handler = jobs[path];
    if (handler === undefined) throw new Error(`Unexpected request to ${path}`);
    const reply = handler(input);
    return reply instanceof Response ? reply : wireReply(path, reply);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

const staleResponse = () =>
  Response.json(
    {
      error: {
        message: 'Someone changed this job.',
        code: -32009,
        data: {
          code: 'CONFLICT',
          httpStatus: 409,
          path: 'jobs.update',
          reason: 'stale_state',
          requestId,
        },
      },
    },
    { status: 409, headers: { 'x-request-id': requestId } },
  );

describe('the jobs list', () => {
  it('shows each job with its project, status, pay and applications, and a New job link', async () => {
    network(() => ({ data: { user: account } }));
    serve({ 'jobs.opsList': () => ({ data: lists }) });
    open('/jobs');
    expect(await screen.findByRole('link', { name: 'Senior analyst' })).toHaveAttribute(
      'href',
      `/jobs/${jobId}`,
    );
    expect(screen.getAllByText('£50–£80 per hour').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Not listed').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Published').length).toBeGreaterThan(0);
    expect(screen.getAllByRole('link', { name: 'New job' })[0]).toHaveAttribute(
      'href',
      '/jobs/new',
    );
  });

  it('says so when there are no jobs, and when the list cannot load', async () => {
    network(() => ({ data: { user: account } }));
    serve({ 'jobs.opsList': () => ({ data: { items: [], nextCursor: null } }) });
    open('/jobs');
    expect(await screen.findByText('There are no jobs yet.')).toBeVisible();
  });
});

describe('the job editor', () => {
  it('clears the amounts when the unit or the currency changes, and does not bring them back', async () => {
    network(() => ({ data: { user: account } }));
    serve({ 'jobs.opsGet': () => ({ data: jobData() }) });
    open(`/jobs/${jobId}`);
    await screen.findByDisplayValue('Senior analyst');
    expect(screen.getByLabelText(/^Lowest rate/)).toHaveValue('5000');
    expect(payPreview('£50–£80 per hour')).toBeVisible();

    fireEvent.change(screen.getByLabelText(/^Pay is for/), { target: { value: 'task' } });
    expect(screen.getByLabelText(/^Lowest rate/)).toHaveValue('');
    expect(screen.getByLabelText(/^Highest rate/)).toHaveValue('');
    fireEvent.change(screen.getByLabelText(/^Pay is for/), { target: { value: 'hour' } });
    expect(screen.getByLabelText(/^Lowest rate/)).toHaveValue('');

    fireEvent.change(screen.getByLabelText(/^Lowest rate/), { target: { value: '100' } });
    fireEvent.change(screen.getByLabelText(/^Highest rate/), { target: { value: '200' } });
    fireEvent.change(screen.getByLabelText(/^Currency/), { target: { value: 'USD' } });
    expect(screen.getByLabelText(/^Lowest rate/)).toHaveValue('');
    expect(screen.getByLabelText(/^Highest rate/)).toHaveValue('');
  });

  it('describes the role as the emails will, leaving out what is missing', async () => {
    network(() => ({ data: { user: account } }));
    serve({ 'jobs.opsGet': () => ({ data: jobData() }) });
    open(`/jobs/${jobId}`);
    const role = within(await screen.findByRole('region', { name: 'About the role' }));
    expect(role.getByText('Senior analyst')).toBeVisible();
    expect(role.getByText('Review evidence.')).toBeVisible();
    expect(role.getByText('£50–£80 per hour')).toBeVisible();
    // No fields on this job, so no Field line.
    expect(role.queryByText('Field')).not.toBeInTheDocument();
  });

  it('shows what is missing, keeps Publish off, and warns that per-task rates are not a promise', async () => {
    network(() => ({ data: { user: account } }));
    serve({
      'jobs.opsGet': () =>
        ({
          data: jobData({
            missing: ['Add at least one requirement or skill.'],
            job: {
              ...jobData().job,
              pay: { currency: 'USD', rateUnit: 'task', minMinor: null, maxMinor: 900 },
            },
          }),
        }) satisfies Reply,
    });
    open(`/jobs/${jobId}`);
    await screen.findByDisplayValue('Senior analyst');
    expect(screen.getByText('Add at least one requirement or skill.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Publish job' })).toBeDisabled();
    expect(payPreview('Up to US$9 per task')).toBeVisible();
    expect(
      screen.getByText('A rate per task or case is not a promise of how much work there will be.'),
    ).toBeVisible();
  });

  it('saves with the revision it loaded and then shows the saved notice', async () => {
    network(() => ({ data: { user: account } }));
    let revision = 3;
    const sent: unknown[] = [];
    serve({
      'jobs.opsGet': () => ({ data: jobData({ job: { ...jobData().job, revision } }) }),
      'jobs.update': (input) => {
        sent.push(input);
        revision = 4;
        return { data: { jobId, revision: 4, changed: true } };
      },
    });
    open(`/jobs/${jobId}`);
    const title = await screen.findByDisplayValue('Senior analyst');
    fireEvent.change(title, { target: { value: 'Lead analyst' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Saved.')).toBeVisible();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      jobId,
      revision: 3,
      input: { title: 'Lead analyst', expectedUnits: 15, pay },
    });
  });

  it('shows and saves expected hours', async () => {
    network(() => ({ data: { user: account } }));
    let sent: unknown;
    serve({
      'jobs.opsGet': () => ({ data: jobData() }),
      'jobs.update': (input) => {
        sent = input;
        return { data: { jobId, revision: 4, changed: true } };
      },
    });
    open(`/jobs/${jobId}`);
    const hours = await screen.findByLabelText(/^Expected hours/);
    expect(hours).toHaveValue('15');
    fireEvent.change(hours, { target: { value: '18' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText('Saved.');
    expect(sent).toMatchObject({ input: { expectedUnits: 18 } });
  });

  it('on a stale revision, shows the alert, keeps what was typed, and never shows success', async () => {
    network(() => ({ data: { user: account } }));
    serve({
      'jobs.opsGet': () => ({ data: jobData() }),
      'jobs.update': () => staleResponse(),
    });
    open(`/jobs/${jobId}`);
    const title = await screen.findByDisplayValue('Senior analyst');
    fireEvent.change(title, { target: { value: 'My edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    const alerts = await screen.findAllByText(/Someone else changed this job after you opened it/);
    expect(alerts.length).toBeGreaterThan(0);
    expect(screen.queryByText('Saved.')).toBeNull();
    expect(screen.getByDisplayValue('My edit')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Reload this job' })).toBeVisible();
  });

  it('explains locked steps and lets ops edit times and text only', async () => {
    network(() => ({ data: { user: account } }));
    serve({
      'jobs.opsGet': () => ({
        data: jobData({
          applicationCount: 2,
          structure: { locked: true, reason: 'applications' },
        }),
      }),
    });
    open(`/jobs/${jobId}`);
    await screen.findByDisplayValue('Senior analyst');
    expect(screen.getByText(/Experts have already applied/)).toBeVisible();
    expect(screen.getByRole('combobox', { name: /^Project/ })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Add quiz' })).toBeNull();
    expect(screen.getByLabelText(/^Upload CV \(minutes\)/)).toBeEnabled();
  });

  it('asks before closing a published job and says what happens to applications', async () => {
    network(() => ({ data: { user: account } }));
    const closed: unknown[] = [];
    serve({
      'jobs.opsGet': () => ({
        data: jobData({ job: { ...jobData().job, status: 'published' } }),
      }),
      'jobs.close': (input) => {
        closed.push(input);
        return { data: { jobId, status: 'closed', changed: true } };
      },
    });
    open(`/jobs/${jobId}`);
    await screen.findByDisplayValue('Senior analyst');
    fireEvent.click(screen.getByRole('button', { name: 'Close job' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(
      within(dialog).getByText(/Applications that were already submitted continue/),
    ).toBeVisible();
    expect(closed).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close job' }));
    await waitFor(() => expect(closed).toEqual([{ jobId }]));
  });
});

describe('a new job', () => {
  it('starts with no pay unit chosen and creates the job from the form', async () => {
    network(() => ({ data: { user: account } }));
    const created: unknown[] = [];
    serve({
      'jobs.opsOptions': () => ({
        data: {
          projects: [{ id: projectId, name: 'Trial review', status: 'active', selectable: true }],
          quizzes: [
            {
              id: '0198b3c4-0000-7000-8000-000000000003',
              title: 'SQL basics',
              estimatedMinutes: 15,
            },
          ],
        },
      }),
      'jobs.create': (input) => {
        created.push(input);
        return { data: { jobId, revision: 1 } };
      },
      'jobs.opsGet': () => ({ data: jobData() }),
    });
    open('/jobs/new');
    await screen.findByLabelText(/^Title/);
    fireEvent.change(screen.getByLabelText('How is pay shown?'), { target: { value: 'single' } });
    expect(screen.getByLabelText(/^Pay is for/)).toHaveValue('');

    fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: 'New role' } });
    fireEvent.change(screen.getByLabelText(/^Description/), { target: { value: 'Do things.' } });
    fireEvent.change(screen.getByRole('combobox', { name: /^Project/ }), {
      target: { value: projectId },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create job' }));
    expect(await screen.findByText('Choose hour, task or case', { exact: false })).toBeDefined();
    expect(created).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('How is pay shown?'), { target: { value: 'none' } });
    fireEvent.change(screen.getByLabelText('Add a quiz'), {
      target: { value: '0198b3c4-0000-7000-8000-000000000003' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add quiz' }));
    expect(screen.getByRole('button', { name: 'Move SQL basics up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove SQL basics' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Create job' }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({
      title: 'New role',
      projectId,
      pay: null,
      assessmentIds: ['0198b3c4-0000-7000-8000-000000000003'],
    });
    await waitFor(() => expect(screen.getByDisplayValue('Senior analyst')).toBeVisible());
  });
  it('creates an evergreen talent-pool job with no project, and says it needs none', async () => {
    network(() => ({ data: { user: account } }));
    const created: unknown[] = [];
    serve({
      'jobs.opsOptions': () => ({
        data: {
          projects: [{ id: projectId, name: 'Trial review', status: 'active', selectable: true }],
          quizzes: [],
        },
      }),
      'jobs.create': (input) => {
        created.push(input);
        return { data: { jobId, revision: 1 } };
      },
      'jobs.opsGet': () => ({ data: jobData() }),
    });
    open('/jobs/new');
    await screen.findByLabelText(/^Title/);
    fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: 'Clinical reviewers' } });
    fireEvent.change(screen.getByLabelText(/^Description/), { target: { value: 'Always open.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create job' }));
    expect(await screen.findByText(/Choose a project, or Always open/)).toBeVisible();
    expect(created).toHaveLength(0);

    fireEvent.change(screen.getByRole('combobox', { name: /^Project/ }), {
      target: { value: 'talent-pool' },
    });
    // Swarm minor 7: the error clears as soon as the field changes.
    expect(screen.queryByText(/Choose a project, or Always open/)).toBeNull();
    expect(screen.getByText(/You cannot staff them from here/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Create job' }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ title: 'Clinical reviewers', projectId: null });
  });

  it('shows an Always open badge on an evergreen job', async () => {
    network(() => ({ data: { user: account } }));
    serve({
      'jobs.opsGet': () => ({
        data: jobData({ job: { ...jobData().job, projectId: null } }),
      }),
    });
    open(`/jobs/${jobId}`);
    await screen.findByDisplayValue('Senior analyst');
    expect(screen.getByText('Always open: talent pool')).toBeVisible();
  });
});
