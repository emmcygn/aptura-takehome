// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network } from '../../test/network';

const expertId = '0198b3c4-0000-7000-8000-000000000001';
const applicationId = '0198b3c4-0000-7000-8000-000000000002';
const assignmentId = '0198b3c4-0000-7000-8000-000000000003';
const when = '2026-11-20T10:00:00.000Z';

function record(state: { removed: boolean; blocked: boolean; notes: string[] }) {
  return {
    profile: {
      id: expertId,
      name: 'Ada Expert',
      accountStatus: 'active',
      headline: 'Trial reviewer',
      summary: null,
      poolStatus: state.blocked ? 'blocked' : 'active',
      legalName: 'Ada Expert',
      phone: '+44 20 7946 0000',
      countryCode: 'GB',
      timezone: 'Europe/London',
      linkedinUrl: null,
      yearsExperience: 8,
      weeklyHoursAvailable: 20,
      hourlyRateMinor: 9000,
      rateCurrency: 'GBP',
      skills: ['clinical trials'],
      domains: ['healthcare'],
      cvFileId: '0198b3c4-0000-7000-8000-000000000009',
      cvFilename: 'ada-cv.txt',
      cvUploadedAt: when,
    },
    availability: {
      weeklyHours: 20,
      timezone: 'Europe/London',
      availableFrom: null,
      availableUntil: null,
      unavailable: true,
      returnsOn: '2027-01-15',
      confirmedAt: when,
      stale: false,
      status: 'unavailable',
    },
    contactPreferences: {
      channels: ['email'],
      frequency: 'weekly_digest',
      topics: ['new_projects'],
    },
    applications: [
      {
        id: applicationId,
        jobId: '0198b3c4-0000-7000-8000-000000000004',
        jobTitle: 'Clinical reviewer',
        status: 'staffed',
        createdAt: when,
        submittedAt: when,
        statusChangedAt: when,
        stages: [
          {
            id: '0198b3c4-0000-7000-8000-000000000005',
            applicationId,
            kind: 'assessment',
            title: 'Clinical research fundamentals',
            status: 'passed',
            score: 100,
            carriedOver: false,
            statusChangedAt: when,
            completedAt: when,
          },
        ],
        history: [
          {
            id: '0198b3c4-0000-7000-8000-000000000006',
            applicationId,
            type: 'application.submitted',
            occurredAt: when,
            payload: {},
          },
        ],
      },
    ],
    quizResults: [
      {
        id: '0198b3c4-0000-7000-8000-000000000007',
        assessmentId: '0198b3c4-0000-7000-8000-000000000008',
        title: 'Clinical research fundamentals',
        applicationId,
        attemptNumber: 1,
        status: 'graded',
        score: 100,
        passed: true,
        startedAt: when,
        gradedAt: when,
      },
    ],
    resultSummary: [],
    projects: [
      {
        id: assignmentId,
        projectId: '0198b3c4-0000-7000-8000-00000000000a',
        projectName: 'Trial review',
        applicationId,
        roleTitle: null,
        status: state.removed ? 'removed' : 'active',
        assignedAt: when,
        endedAt: state.removed ? when : null,
        removalReason: state.removed ? 'availability' : null,
        removalNote: null,
        removedBy: null,
      },
    ],
    notes: state.notes.map((body, index) => ({
      id: `0198b3c4-0000-7000-8000-0000000001${index}0`,
      body,
      authorId: account.id,
      authorName: 'Olivia Park',
      createdAt: when,
    })),
    poolRemoval: state.blocked ? { occurredAt: when, reason: 'integrity' } : null,
  };
}

function open() {
  const state = { removed: false, blocked: false, notes: [] as string[] };
  const calls: { path: string; input: unknown }[] = [];
  network((path, input) => {
    if (path === 'auth.me') return { data: { user: account } };
    calls.push({ path, input });
    if (path === 'experts.record') return { data: record(state) };
    if (path === 'experts.addNote') {
      state.notes.push((input as { body: string }).body);
      return { data: { noteId: '0198b3c4-0000-7000-8000-00000000000b' } };
    }
    if (path === 'staffing.removeAssignment') {
      state.removed = true;
      return { data: { assignmentId, status: 'removed', endedAt: when } };
    }
    if (path === 'experts.removeFromPool') {
      state.blocked = true;
      return { data: { expertId, status: 'blocked' } };
    }
    throw new Error(`Unexpected request to ${path}`);
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: [`/experts/${expertId}`] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  return calls;
}

it('shows the whole record: profile, skills, CV, stage history, quiz results and projects', async () => {
  open();
  expect(await screen.findByRole('heading', { name: 'Ada Expert' })).toBeInTheDocument();
  expect(screen.getByText('clinical trials', { exact: false })).toBeInTheDocument();
  expect(screen.getByText('ada-cv.txt')).toBeInTheDocument();
  expect(screen.getByText('Not available until 15 Jan 2027')).toBeInTheDocument();
  expect(screen.getByText('At most once a week')).toBeInTheDocument();
  expect(screen.getByText(/application\.submitted/)).toBeInTheDocument();
  expect(screen.getByText(/attempt 1: graded, 100\/100, passed/)).toBeInTheDocument();
  expect(screen.getByText('Trial review')).toBeInTheDocument();
});

it('adds a private note', async () => {
  const calls = open();
  fireEvent.change(await screen.findByLabelText('New private note'), {
    target: { value: 'Strong on protocol review.' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Add private note' }));
  expect(await screen.findByText('Strong on protocol review.')).toBeInTheDocument();
  expect(calls.find(({ path }) => path === 'experts.addNote')?.input).toEqual({
    expertId,
    body: 'Strong on protocol review.',
  });
});

it('asks for a second press before removing from a project, then shows the reason', async () => {
  const calls = open();
  const remove = await screen.findByRole('button', { name: 'Remove from project' });
  fireEvent.change(screen.getByLabelText('Reason for removal from Trial review'), {
    target: { value: 'availability' },
  });
  fireEvent.click(remove);
  expect(calls.some(({ path }) => path === 'staffing.removeAssignment')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm: remove from project' }));
  expect(await screen.findByText('Removal reason: Availability')).toBeInTheDocument();
  expect(calls.find(({ path }) => path === 'staffing.removeAssignment')?.input).toEqual({
    assignmentId,
    reason: 'availability',
  });
  expect(screen.queryByRole('button', { name: 'Remove from project' })).toBeNull();
});

it('removes from the pool with a reason and shows when', async () => {
  const calls = open();
  const pool = (await screen.findByRole('heading', { name: 'Remove from pool' })).closest('div');
  if (pool === null) throw new Error('No pool section');
  fireEvent.change(within(pool).getByLabelText('Reason for removal from the pool'), {
    target: { value: 'integrity' },
  });
  // Compliance C42: no removal without a note.
  fireEvent.click(within(pool).getByRole('button', { name: 'Remove from pool' }));
  expect(await within(pool).findByText(/Say why, in at least 10 characters/)).toBeInTheDocument();
  expect(within(pool).queryByRole('button', { name: /Confirm/ })).toBeNull();
  fireEvent.change(within(pool).getByLabelText(/Private note on removal from the pool/), {
    target: { value: 'Shared quiz answers with another expert.' },
  });
  fireEvent.click(within(pool).getByRole('button', { name: 'Remove from pool' }));
  fireEvent.click(within(pool).getByRole('button', { name: 'Confirm: remove from pool' }));
  expect(await screen.findByText(/Removed from pool for Integrity on/)).toBeInTheDocument();
  expect(calls.find(({ path }) => path === 'experts.removeFromPool')?.input).toEqual({
    expertId,
    reason: 'integrity',
    note: 'Shared quiz answers with another expert.',
  });
});

// Swarm minor 9: an unknown expert ID showed "Something went wrong / Try again".
it('says the expert was not found, with a way back, when the record is a 404', async () => {
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'experts.record') return { status: 404, reason: 'not_found' };
    return { data: null };
  });
  const router = createAppRouter(
    createMemoryHistory({ initialEntries: ['/experts/00000000-0000-0000-0000-000000000000'] }),
  );
  render(<App router={router} />, { onCaughtError: () => undefined });
  expect(await screen.findByRole('heading', { name: 'Expert not found' })).toBeVisible();
  expect(screen.getByRole('link', { name: 'Back to applicants' })).toHaveAttribute(
    'href',
    '/applicants',
  );
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});
