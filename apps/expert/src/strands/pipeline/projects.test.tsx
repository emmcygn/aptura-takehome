// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, requestId, wireReply } from '../../test/network';

const nextCursor = {
  assignedAt: '2026-12-01T22:30:00.123456Z',
  id: '0198b3c4-0000-7000-8000-000000000001',
};
const first = {
  assignmentId: nextCursor.id,
  projectName: 'Trial review',
  jobTitle: 'Clinical reviewer',
  terms: {
    rateMinor: 5000,
    currency: 'GBP',
    rateUnit: 'hour',
    hoursPerWeek: 10,
    startsOn: null,
  },
  assignedAt: nextCursor.assignedAt,
};
const second = {
  ...first,
  assignmentId: '0198b3c4-0000-7000-8000-000000000002',
  projectName: 'Case study',
  terms: null,
};

function open(answer: (input: unknown) => unknown) {
  const inputs: unknown[] = [];
  const state = { forbidden: false };
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL) => {
    const url = new URL(String(resource), location.origin);
    const path = url.pathname.slice('/api/trpc/'.length);
    if (path === 'auth.me') return wireReply(path, { data: { user: account } });
    if (path !== 'staffing.myAssignments') throw new Error(`Unexpected request to ${path}`);
    const raw = url.searchParams.get('input');
    const input: unknown = raw === null ? undefined : JSON.parse(raw);
    inputs.push(input);
    if (!state.forbidden) return wireReply(path, { data: answer(input) });
    return Response.json(
      {
        error: {
          message: 'failed',
          code: -32003,
          data: { code: 'FORBIDDEN', httpStatus: 403, path, reason: 'wrong_role', requestId },
        },
      },
      { status: 403, headers: { 'x-request-id': requestId } },
    );
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/projects'] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  return { inputs, state };
}

it('shows saved projects, sends the exact cursor, and clears them if access is refused', async () => {
  const { inputs, state } = open((input) =>
    JSON.stringify(input) === '{}'
      ? { items: [first], nextCursor }
      : { items: [second], nextCursor: null },
  );
  expect(await screen.findByRole('heading', { name: 'Trial review' })).toBeVisible();
  expect(screen.getByText('£50 per hour (GBP)')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Show more projects' }));
  expect(await screen.findByRole('heading', { name: 'Case study' })).toBeVisible();
  expect(screen.getByText('The terms for this project were not saved.')).toBeVisible();
  expect(inputs).toEqual([{}, { cursor: nextCursor }]);

  state.forbidden = true;
  fireEvent.focus(window);
  expect(await screen.findByText('You can no longer see these projects.')).toBeVisible();
  expect(screen.queryByText('Trial review')).not.toBeInTheDocument();
  expect(screen.queryByText('Case study')).not.toBeInTheDocument();
});

it('shows an empty list, and refuses a reply with an extra field', async () => {
  let extra = {};
  const { inputs } = open(() => ({ items: [], nextCursor: null, ...extra }));
  expect(await screen.findByText('Projects you join will appear here.')).toBeVisible();
  extra = { opsNote: 'Only for ops' };
  fireEvent.focus(window);
  expect(
    await screen.findByText('We could not check for changes. This may be out of date.'),
  ).toBeVisible();
  expect(screen.queryByText('Only for ops')).not.toBeInTheDocument();
  expect(inputs[0]).toEqual({});
});
