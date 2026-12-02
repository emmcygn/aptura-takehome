// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, requestId, wireReply } from '../../test/network';

const projectId = '0198b3c4-0000-7000-8000-000000000001';
const expertId = '0198b3c4-0000-7000-8000-000000000002';
const assignmentId = '0198b3c4-0000-7000-8000-000000000003';
const project = { id: projectId, name: 'Trial review' };
const expected = {
  applicationId: '0198b3c4-0000-7000-8000-000000000004',
  consentId: '0198b3c4-0000-7000-8000-000000000005',
  terms: {
    rateMinor: 5000,
    currency: 'GBP',
    rateUnit: 'hour',
    hoursPerWeek: 10,
    startsOn: null,
  },
};
// Different from the reviewed terms, so the test can tell which ones are shown.
const saved = {
  assignmentId,
  jobTitle: 'Clinical reviewer',
  terms: { ...expected.terms, hoursPerWeek: 12 },
  assignedAt: '2026-12-01T22:30:00.123456Z',
};

const failed = (path: string, status: number) =>
  Response.json(
    {
      error: {
        message: 'failed',
        code: -32603,
        data: {
          code: status === 403 ? 'FORBIDDEN' : 'INTERNAL_SERVER_ERROR',
          httpStatus: status,
          path,
          reason: status === 403 ? 'wrong_role' : 'internal',
          requestId,
        },
      },
    },
    { status, headers: { 'x-request-id': requestId } },
  );

/** The real app with a fake API. `assign` says what the server does with the request. */
function open(assign: (state: { saved: boolean }) => unknown) {
  const state = { saved: false, forbidden: false };
  const calls: { path: string; input: unknown }[] = [];
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(resource), location.origin);
    const path = url.pathname.slice('/api/trpc/'.length);
    if (path === 'auth.me') return wireReply(path, { data: { user: account } });
    const raw = init?.body ?? url.searchParams.get('input');
    calls.push({ path, input: typeof raw === 'string' ? JSON.parse(raw) : undefined });
    if (state.forbidden) return failed(path, 403);
    switch (path) {
      case 'staffing.readyExperts':
        return wireReply(path, {
          data: {
            project: { ...project, status: 'active' },
            items: state.saved
              ? []
              : [{ expertId, fullName: 'Ada Lovelace', jobTitle: 'Clinical reviewer' }],
            nextCursor: null,
          },
        });
      case 'staffing.assignments':
        return wireReply(path, {
          data: {
            project,
            items: state.saved ? [{ ...saved, expertId, fullName: 'Ada Lovelace' }] : [],
            nextCursor: null,
          },
        });
      case 'staffing.preview':
        return wireReply(path, {
          data: {
            project,
            person: { id: expertId, fullName: 'Ada Lovelace' },
            result: state.saved
              ? { status: 'saved', assignment: saved }
              : { status: 'can_assign', jobTitle: 'Clinical reviewer', expected },
          },
        });
      case 'staffing.assign': {
        const reply = assign(state);
        return reply instanceof Response ? reply : wireReply(path, { data: reply });
      }
      default:
        throw new Error(`Unexpected request to ${path}`);
    }
  });
  const router = createAppRouter(
    createMemoryHistory({ initialEntries: [`/projects/${projectId}/staffing`] }),
  );
  render(<App router={router} />, { onCaughtError: () => undefined });
  return { state, calls };
}

async function review() {
  fireEvent.click(await screen.findByRole('button', { name: 'Review Ada Lovelace' }));
  const button = await screen.findByRole('button', { name: 'Assign Ada Lovelace' });
  await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled'));
  return button;
}

const sent = (calls: { path: string; input: unknown }[]) =>
  calls.filter(({ path }) => path === 'staffing.assign').map(({ input }) => input);

it('assigns once with exactly the previewed terms, then shows the saved terms', async () => {
  const { calls } = open((state) => {
    state.saved = true;
    return { expertId, status: 'assigned', assignmentId };
  });
  const button = await review();
  expect(screen.getByText('10')).toBeVisible();
  fireEvent.click(button);
  fireEvent.click(button);
  expect(await screen.findByText('The assignment is saved.')).toBeVisible();
  expect(await screen.findByText('No one is ready for this project yet.')).toBeVisible();
  await waitFor(() => expect(screen.getAllByText('12')).toHaveLength(2));
  expect(screen.queryByText('10')).not.toBeInTheDocument();
  expect(sent(calls)).toEqual([{ projectId, expertId, expected }]);
});

it('checks the real status after an unclear reply, and never sends it again', async () => {
  const { calls } = open((state) => {
    state.saved = true;
    return failed('staffing.assign', 500);
  });
  fireEvent.click(await review());
  expect(
    await screen.findByText('This person has a saved assignment. The details are below.'),
  ).toBeVisible();
  expect(sent(calls)).toHaveLength(1);
});

it('shows a refusal, then clears everything private when access is refused', async () => {
  const { state, calls } = open(() => ({
    expertId,
    status: 'not_eligible',
    reason: 'project_full',
  }));
  fireEvent.click(await review());
  expect(
    await screen.findByText('This project already has all the people it needs.'),
  ).toBeVisible();
  expect(sent(calls)).toHaveLength(1);

  const check = screen.getByRole('button', { name: 'Check again' });
  await waitFor(() => expect(check).not.toHaveAttribute('aria-disabled'));
  state.forbidden = true;
  fireEvent.click(check);
  expect(await screen.findByText("You don't have access to this")).toBeVisible();
  expect(screen.queryByText(/Ada Lovelace/)).not.toBeInTheDocument();
});

it('shows every ready person with their status in one table, without opening each one', async () => {
  const people = [
    { expertId, fullName: 'Ada Lovelace', jobTitle: 'Clinical reviewer' },
    {
      expertId: '0198b3c4-0000-7000-8000-000000000006',
      fullName: 'Priya Noll',
      jobTitle: 'Financial model auditor',
    },
    {
      expertId: '0198b3c4-0000-7000-8000-000000000007',
      fullName: 'Soren Quill',
      jobTitle: 'Financial model auditor',
    },
  ];
  const results: Record<string, unknown> = {
    [people[0]!.expertId]: { status: 'can_assign', jobTitle: 'Clinical reviewer', expected },
    [people[1]!.expertId]: { status: 'needs_consent' },
    [people[2]!.expertId]: { status: 'not_eligible', reason: 'pool_paused' },
  };
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL) => {
    const url = new URL(String(resource), location.origin);
    const path = url.pathname.slice('/api/trpc/'.length);
    const input = JSON.parse(url.searchParams.get('input') ?? '{}') as { expertId?: string };
    switch (path) {
      case 'auth.me':
        return wireReply(path, { data: { user: account } });
      case 'staffing.readyExperts':
        return wireReply(path, {
          data: { project: { ...project, status: 'active' }, items: people, nextCursor: null },
        });
      case 'staffing.assignments':
        return wireReply(path, { data: { project, items: [], nextCursor: null } });
      case 'staffing.preview': {
        const person = people.find(({ expertId: id }) => id === input.expertId)!;
        return wireReply(path, {
          data: {
            project,
            person: { id: person.expertId, fullName: person.fullName },
            result: results[person.expertId],
          },
        });
      }
      default:
        throw new Error(`Unexpected request to ${path}`);
    }
  });
  const router = createAppRouter(
    createMemoryHistory({ initialEntries: [`/projects/${projectId}/staffing`] }),
  );
  render(<App router={router} />, { onCaughtError: () => undefined });

  const table = await screen.findByRole('table', { name: 'Ready people' });
  await waitFor(() => expect(within(table).queryByText('Checking…')).not.toBeInTheDocument());
  const order = () =>
    within(table)
      .getAllByRole('rowheader')
      .map((cell) => cell.textContent);
  // Sorted by status: who can be assigned first.
  expect(order()).toEqual(['Ada Lovelace', 'Priya Noll', 'Soren Quill']);
  expect(within(table).getByText('Can assign')).toBeVisible();
  expect(within(table).getByText('Waiting on them')).toBeVisible();
  expect(
    within(table).getByText('This expert must agree to the project terms first.'),
  ).toBeVisible();
  expect(within(table).getByText("Can't assign")).toBeVisible();
  expect(
    within(table).getByText('This expert is paused, so they cannot be assigned.'),
  ).toBeVisible();

  fireEvent.click(within(table).getByRole('button', { name: /^Expert/ }));
  fireEvent.click(within(table).getByRole('button', { name: /^Expert/ }));
  expect(order()).toEqual(['Soren Quill', 'Priya Noll', 'Ada Lovelace']);

  fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'can_assign' } });
  expect(order()).toEqual(['Ada Lovelace']);
  expect(screen.getByRole('option', { name: 'Waiting on them (1)' })).toBeInTheDocument();

  fireEvent.click(within(table).getByRole('button', { name: 'Review Ada Lovelace' }));
  expect(await screen.findByRole('button', { name: 'Assign Ada Lovelace' })).toBeVisible();
});
