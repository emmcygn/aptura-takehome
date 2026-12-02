// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network, requestId, type Reply } from '../../test/network';
import type * as UseRefresh from './use-refresh';

/**
 * What the page does when a read after Submit never ends. `use-refresh.test.ts` proves the exact
 * 30 s limit with fake timers. Here each test ends a wait itself, with the same result as the
 * limit, so nothing depends on real time. Fake timers do not work here: the session code also
 * waits on timers before it sends a request, so a request would never be sent.
 */
const limits = vi.hoisted(() => [] as { ms: number | undefined; expire: () => void }[]);
vi.mock('./use-refresh', async (original) => {
  const real = await original<typeof UseRefresh>();
  return {
    ...real,
    withLimit: <T,>(work: Promise<T>, ms?: number) => {
      const limited = real.withLimit(work, ms);
      limits.push({ ms, expire: limited.cancel });
      return limited;
    },
  };
});
beforeEach(() => void limits.splice(0));

const applicationId = '5d1a8f49-76b6-4ac5-9d59-3f3d4f8a1b01';
const jobId = '0c64fd0b-2d5e-4a16-8d2e-9b6a4d0f2c11';
const job = {
  id: jobId,
  title: 'Clinical reviewer',
  description: 'Review clinical notes.',
  requirements: [],
  skills: [],
  domains: [],
  pay: { currency: 'GBP', rateUnit: 'hour', minMinor: 9500, maxMinor: 12000 },
  revision: 3,
  steps: [{ id: 's1', kind: 'cv', title: null, minutes: 5 }],
  totalMinutes: 5,
  accountPaused: false,
  apply: { mode: 'continue', applicationId },
};
const draft = {
  id: applicationId,
  jobId,
  jobTitle: job.title,
  status: 'draft',
  createdAt: '2026-12-01T10:00:00.000000Z',
  submittedAt: null,
  steps: [
    { id: 's1', kind: 'cv', title: null, state: 'passed', carriedOver: false },
    { id: 's2', kind: 'details', title: null, state: 'passed', carriedOver: false },
  ],
  next: { owner: 'expert', code: 'submit', stepId: null },
  quizAvailable: true,
  declineReason: null,
  submittedCv: null,
  canWithdraw: true,
};
const details = {
  details: {
    legalName: 'Ada Lovelace',
    phone: '+44 20 7946 0958',
    countryCode: 'GB',
    timezone: 'Europe/London',
    linkedinUrl: null,
    weeklyHoursAvailable: 12,
    hourlyRate: null,
  },
  complete: true,
  cv: { state: 'ready', fileId: 'f1', uploadedAt: '2026-11-30T10:00:00.000000Z' },
};

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const ok = (data: unknown) =>
  Response.json({ result: { data } }, { headers: { 'x-request-id': requestId } });
const refuse = (reason: string, status: number) =>
  Response.json(
    {
      error: {
        code: -32003,
        message: 'failed',
        data: {
          code: 'CONFLICT',
          httpStatus: status,
          path: 'applications.submit',
          reason,
          requestId,
        },
      },
    },
    { status },
  );

type Answer = () => Response | Promise<Response>;

function open() {
  const answers: Record<'get' | 'job' | 'submit', Answer> = {
    get: () => ok(draft),
    job: () => ok(job),
    submit: () => ok({ applicationId, status: 'submitted' }),
  };
  const state = { me: (() => ({ data: { user: account } })) as () => Reply | Promise<Reply> };
  const counts = { get: 0, job: 0, submit: 0 };
  const base = network((path) => (path === 'auth.me' ? state.me() : { data: null }));
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(resource), location.origin);
    const answer = (name: keyof typeof answers) => {
      counts[name] += 1;
      return answers[name]();
    };
    switch (url.pathname.slice('/api/trpc/'.length)) {
      case 'auth.me':
        return base(resource, init);
      case 'applications.get':
        return answer('get');
      case 'applications.submit':
        return answer('submit');
      case 'jobs.get':
        return answer('job');
      case 'experts.myDetails':
        return ok(details);
      default:
        return ok(null);
    }
  });
  const router = createAppRouter(
    createMemoryHistory({ initialEntries: [`/applications/${applicationId}`] }),
  );
  render(<App router={router} />, { onCaughtError: () => undefined });
  return { answers, counts, state };
}

/** Ends the newest wait as the limit does, once `count` waits have started. */
async function expire(count: number) {
  await waitFor(() => expect(limits).toHaveLength(count));
  expect(limits.at(-1)?.ms).toBe(30_000);
  await act(async () => limits.at(-1)?.expire());
}

const checkButton = () => screen.findByRole('button', { name: 'Check again' });

function expectLocked() {
  expect(screen.getByLabelText(/Legal name/)).toBeDisabled();
  expect(screen.getByLabelText('Your CV')).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Withdraw application' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Submit application' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
}

describe('a read after Submit that never ends', () => {
  it('counts Submit as uncertain, keeps every lock, and Check again does not stay busy', async () => {
    const app = open();
    const user = userEvent.setup();
    const button = await screen.findByRole('button', { name: 'Submit application' });
    const late = deferred<Response>();
    app.answers.get = () => late.promise;
    await user.click(button);
    // It is still waiting for the read, so only the limit can end it. Until then nothing is wrong.
    expect(await screen.findByText(/Your application was submitted. Checking/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Submitting…' })).toBeVisible();
    await expire(1);
    expect(await screen.findByText(/could not yet confirm what happened/)).toBeVisible();
    await screen.findByRole('button', { name: 'Submit application' });
    expectLocked();

    const reads = app.counts.get;
    await user.click(await checkButton());
    await waitFor(() => expect(app.counts.get).toBe(reads + 1));
    expect(await checkButton()).toBeDisabled();
    await expire(2);
    expect(await checkButton()).toBeEnabled();
    expectLocked();

    // A read that ends late and still says draft changes nothing.
    await act(async () => late.resolve(ok(draft)));
    await act(async () => {});
    expect(screen.getByText(/could not yet confirm what happened/)).toBeVisible();
    expectLocked();
    expect(app.counts.submit).toBe(1);
  });

  it('can check again after the page was hidden during a check that never ends', async () => {
    const events = new EventTarget();
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        addEventListener = events.addEventListener.bind(events);
        close() {}
      },
    );
    const app = open();
    const user = userEvent.setup();
    app.answers.submit = () => refuse('database_unavailable', 503);
    await user.click(await screen.findByRole('button', { name: 'Submit application' }));
    await screen.findByText(/may have been submitted/);
    await screen.findByRole('button', { name: 'Submit application' });
    app.answers.get = () => new Promise(() => undefined);
    const waits = limits.length;
    await user.click(await checkButton());
    await waitFor(() => expect(limits).toHaveLength(waits + 1));
    const check = await checkButton();
    expect(check).toBeDisabled();

    // The app hides the page while it checks the same sign-in again.
    const session = deferred<Reply>();
    app.state.me = () => session.promise;
    act(() => void events.dispatchEvent(new MessageEvent('message', { data: 'x' })));
    await waitFor(() => expect(check).not.toBeVisible());
    // The limit has not passed. Hiding the page ends the wait, and the session also cancels the
    // read, so this does not show which one freed the button. `use-refresh.test.ts` covers the
    // wait by itself. React updates a hidden page late, so look once it is shown again.
    await act(async () => session.resolve({ data: { user: account } }));
    await waitFor(() => expect(check).toBeVisible());
    await waitFor(() => expect(check).toBeEnabled());
    expect(limits).toHaveLength(waits + 1);
    expect(screen.getByText(/may have been submitted/)).toBeVisible();
    expectLocked();
  });
});

describe('a job read after a definite refusal that never ends', () => {
  it('shows the refusal at once and does not keep Submit busy', async () => {
    const app = open();
    app.answers.submit = () => refuse('job_changed', 409);
    const button = await screen.findByRole('button', { name: 'Submit application' });
    app.answers.job = () => new Promise(() => undefined);
    await userEvent.click(button);
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Submitting…' })).toBeVisible();
    expect(screen.getByLabelText(/Legal name/)).toBeEnabled();
    await expire(1);
    expect(await screen.findByRole('button', { name: 'Submit application' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
    // The new terms were never read, so the page does not claim to show them.
    expect(screen.queryByText('This job has changed')).toBeNull();
    expect(app.counts.submit).toBe(1);
  });
});
