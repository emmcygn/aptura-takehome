// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network, requestId, type Reply } from '../../test/network';
import { getCvAttach, setSubmitMarker } from './submit-locks';

/** An uncertain CV attach, through the real app, router, session and query client. */

const applicationId = '5d1a8f49-76b6-4ac5-9d59-3f3d4f8a1b01';
const otherId = '9a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d';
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
const details = (fileId: string | null) => ({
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
  cv: { state: fileId === null ? 'none' : 'ready', fileId, uploadedAt: null },
});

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
          code: 'PRECONDITION_FAILED',
          httpStatus: status,
          path: 'experts.attachCv',
          reason,
          requestId,
        },
      },
    },
    { status },
  );
const lost = () => refuse('database_unavailable', 503);
const attached = (fileId: string, status = 'attached') => ok({ status, fileId, parseId: null });
const returned = (reason: string) => ok({ status: 'refused', reason });

type Answer = (fileId: string) => Response | Promise<Response>;

function open(path = `/applications/${applicationId}`) {
  const state = {
    /** The answers to each attach, in order. After these run out, an attach works. */
    attach: [] as Answer[],
    read: (() => ok(details('saved-before'))) as () => Response | Promise<Response>,
    me: (() => ({ data: { user: account } })) as () => Reply | Promise<Reply>,
  };
  const sent: { path: string; fileId?: string }[] = [];
  const base = network((procedure) => (procedure === 'auth.me' ? state.me() : { data: null }));
  let uploads = 0;
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(resource), location.origin);
    if (url.origin !== location.origin) return new Response(null, { status: 200 });
    const procedure = url.pathname.slice('/api/trpc/'.length);
    if (procedure === 'auth.me') return base(resource, init);
    const raw = init?.body ?? url.searchParams.get('input');
    const input = (typeof raw === 'string' ? JSON.parse(raw) : {}) as Record<string, string>;
    sent.push({ path: procedure, ...(input['fileId'] ? { fileId: input['fileId'] } : {}) });
    switch (procedure) {
      case 'files.requestUpload':
        uploads += 1;
        return ok({ fileId: `file-${uploads}`, url: 'https://storage.test/put', headers: {} });
      case 'files.confirmUpload':
        return ok({ fileId: input['fileId'] });
      case 'experts.attachCv': {
        const fileId = input['fileId'] ?? '';
        return (state.attach.shift() ?? attached)(fileId);
      }
      case 'experts.myDetails':
        return state.read();
      case 'applications.get':
        return ok({ ...draft, id: input['applicationId'] ?? applicationId });
      case 'applications.mine':
        return ok({ applications: [], nextCursor: null });
      case 'applications.submit':
        return lost();
      case 'jobs.get':
        return ok(job);
      default:
        return ok(null);
    }
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  const cache = () => router.options.context.session.getSnapshot().scope.queryClient;
  return {
    router,
    state,
    sent,
    cache,
    marker: () => getCvAttach(cache(), account.id),
    count: (procedure: string) => sent.filter((call) => call.path === procedure).length,
    attaches: () => sent.filter((call) => call.path === 'experts.attachCv').map((c) => c.fileId),
  };
}

const picker = () => screen.findByLabelText('Your CV');
const retry = () => screen.findByRole('button', { name: 'Try saving that CV again' });
const check = () => screen.findByRole('button', { name: 'Check which CV is saved' });
const submit = () => screen.findByRole('button', { name: 'Submit application' });
const UNSURE = /could not confirm that your CV was saved/;

async function upload(name = 'private-name.pdf') {
  const user = userEvent.setup();
  await user.upload(await picker(), new File(['%PDF'], name, { type: 'application/pdf' }));
  await user.click(await screen.findByRole('button', { name: 'Upload CV' }));
  return user;
}

/** Loses the first attach answer, and gives the app with the marker for `file-1`. */
async function loseAttach(path?: string) {
  const app = open(path);
  app.state.attach = [lost];
  const user = await upload();
  expect(await screen.findByText(UNSURE)).toBeVisible();
  expect(app.marker()?.fileId).toBe('file-1');
  return { ...app, user };
}

async function expectBlocked(app: ReturnType<typeof open>) {
  expect(await picker()).toBeDisabled();
  const button = await submit();
  expect(button).toHaveAttribute('aria-disabled', 'true');
  expect(button).toHaveAccessibleDescription(/CV/);
  const user = userEvent.setup();
  button.focus();
  await user.click(button);
  await user.keyboard('{Enter}');
  await user.keyboard(' ');
  expect(app.count('applications.submit')).toBe(0);
}

describe('an uncertain CV attach', () => {
  it('is marked before it is sent, and the marker has no file name', async () => {
    const answer = deferred<Response>();
    const app = open();
    let whenSent: unknown;
    app.state.attach = [
      () => {
        whenSent = app.marker();
        return answer.promise;
      },
    ];
    await upload();
    await waitFor(() => expect(app.attaches()).toEqual(['file-1']));
    expect(whenSent).toMatchObject({ fileId: 'file-1' });
    expect(Object.keys(whenSent as object).toSorted()).toEqual(['attempts', 'fileId', 'running']);
    expect(JSON.stringify(whenSent)).not.toContain('private-name');
    await act(async () => answer.resolve(attached('file-1')));
    expect(await screen.findByText(/Your CV is saved. Applications/)).toBeVisible();
    expect(app.marker()).toBeUndefined();
  });

  it('blocks Submit and every other CV, and the page never sends it again by itself', async () => {
    const app = await loseAttach();
    await expectBlocked(app);
    act(() => void window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(app.count('jobs.get')).toBeGreaterThan(1));
    expect(app.attaches()).toEqual(['file-1']);
    expect(app.count('files.requestUpload')).toBe(1);
    expect(
      screen.getAllByText(/experts@aptura.example.*demo placeholder; not monitored/).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(/reload|sign out|another tab/i)).toBeNull();
  });

  it('stays on other pages and after coming back, and retries only that same file', async () => {
    const app = await loseAttach();
    await act(() => app.router.navigate({ to: '/applications', ignoreBlocker: true }));
    await act(() => app.router.navigate({ to: `/applications/${otherId}` }));
    expect(await screen.findByText(UNSURE)).toBeVisible();
    await expectBlocked(app);
    await act(() => app.router.navigate({ to: '/profile' }));
    expect(await screen.findByText(UNSURE)).toBeVisible();
    expect(await picker()).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Upload CV' })).toBeNull();
    expect(app.attaches()).toEqual(['file-1']);

    await app.user.click(await retry());
    expect(await screen.findByText(/Your CV is saved. Applications/)).toBeVisible();
    expect(app.attaches()).toEqual(['file-1', 'file-1']);
    // It did not upload anything again.
    expect(app.count('files.requestUpload')).toBe(1);
    expect(app.marker()).toBeUndefined();
    expect(await picker()).toBeEnabled();
  });

  it.each([
    ['attached', () => attached('file-1')],
    ['already_attached', () => attached('file-1', 'already_attached')],
    ['cv_older_file', () => returned('cv_older_file')],
  ] as const)('is settled when a retry of that file says %s', async (_name, answer) => {
    const app = await loseAttach();
    app.state.attach = [answer];
    await app.user.click(await retry());
    await waitFor(() => expect(app.marker()).toBeUndefined());
    await waitFor(() => expect(screen.queryByText(UNSURE)).toBeNull());
    expect(await picker()).toBeEnabled();
  });

  it('does not offer to upload a file that the page no longer has', async () => {
    const app = await loseAttach();
    await act(() => app.router.navigate({ to: '/profile', ignoreBlocker: true }));
    app.state.attach = [() => returned('cv_older_file')];
    await app.user.click(await retry());
    expect(await screen.findByText('A newer CV is already saved.')).toBeVisible();
    expect(app.marker()).toBeUndefined();
    expect(await picker()).toBeEnabled();
    expect(screen.queryByText(/upload this file/)).toBeNull();
  });

  it('is not settled by a success that names another file', async () => {
    const app = await loseAttach();
    app.state.attach = [() => attached('file-9')];
    await app.user.click(await retry());
    await waitFor(() => expect(app.attaches()).toHaveLength(2));
    await waitFor(async () => expect(await retry()).toBeEnabled());
    expect(app.marker()?.attempts).toHaveLength(2);
    expect(screen.queryByText(/Your CV is saved. Applications/)).toBeNull();
    await expectBlocked(app);
  });

  /** These may also mean that access was lost, so the page hides everything until Retry. */
  async function retryIfHidden(reason: string) {
    if (reason !== 'not_found' && reason !== 'account_blocked') return;
    expect(await screen.findByText('This application is unavailable')).toBeVisible();
    expect(screen.queryByLabelText('Your CV')).toBeNull();
    expect(screen.queryByRole('button', { name: /Submit|[Ww]ithdraw/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  }

  it.each([
    ['not_found', () => returned('not_found')],
    ['account_blocked', () => returned('account_blocked')],
    ['file_not_ready', () => returned('file_not_ready')],
    ['rate_limited', () => refuse('rate_limited', 429)],
  ] as const)('is kept when a later %s refuses only the retry', async (name, answer) => {
    const app = await loseAttach();
    const before = app.marker()?.attempts;
    app.state.attach = [answer];
    await app.user.click(await retry());
    await waitFor(() => expect(app.attaches()).toHaveLength(2));
    await waitFor(() => expect(app.marker()?.running).toEqual([]));
    expect(app.marker()?.attempts).toEqual(before);
    await retryIfHidden(name);
    expect(app.marker()?.attempts).toEqual(before);
    await expectBlocked(app);
  });

  it.each([
    ['not_found', () => returned('not_found')],
    ['account_blocked', () => returned('account_blocked')],
    ['file_not_ready', () => returned('file_not_ready')],
    ['rate_limited', () => refuse('rate_limited', 429)],
  ] as const)('does not start when the only attach gets %s', async (name, answer) => {
    const app = open();
    app.state.attach = [answer];
    await upload();
    if (name === 'not_found' || name === 'account_blocked') await retryIfHidden(name);
    else expect(await screen.findByRole('alert')).toBeVisible();
    expect(app.attaches()).toEqual(['file-1']);
    expect(app.marker()).toBeUndefined();
    expect(screen.queryByText(UNSURE)).toBeNull();
    expect(await picker()).toBeEnabled();
  });

  it.each([
    ['an unknown returned reason', () => returned('something_new')],
    ['an unknown status', () => ok({ status: 'queued', fileId: 'file-1' })],
    ['an empty result', () => ok(null)],
    ['an unknown error', () => refuse('something_new', 409)],
    ['request_timeout', () => refuse('request_timeout', 408)],
    ['try_again', () => refuse('try_again', 409)],
    // A plain 404 or 403 also loses access, which `submit-safety` covers.
    ['a raw 400', () => new Response('no', { status: 400 })],
    ['a lost connection', () => Promise.reject(new TypeError('Failed to fetch'))],
  ] as const)('is uncertain after %s', async (_name, answer) => {
    const app = open();
    app.state.attach = [answer];
    await upload();
    expect(await screen.findByText(UNSURE)).toBeVisible();
    expect(app.marker()).toMatchObject({ fileId: 'file-1', running: [] });
    expect(app.marker()?.attempts).toHaveLength(1);
  });

  /** The session check before each request now fails, so no request can leave. */
  async function failSessionChecks(app: ReturnType<typeof open>) {
    let checks = 0;
    app.state.me = () => {
      checks += 1;
      return { reason: 'database_unavailable' };
    };
    // The app says so after two failed checks in a row, so this also shows both were handled.
    for (const count of [1, 2]) {
      act(() => void window.dispatchEvent(new Event('focus')));
      await waitFor(() => expect(checks).toBe(count));
      await act(async () => {});
    }
    expect(await screen.findByText('Connection problem')).toBeVisible();
  }

  it('is not marked when the only attach never left', async () => {
    const app = open();
    // A definite refusal of the attach, so Try again goes straight to the attach.
    app.state.attach = [() => refuse('rate_limited', 429)];
    const user = await upload();
    await screen.findByRole('button', { name: 'Try again' });
    await failSessionChecks(app);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/We could not connect/)).toBeVisible();
    expect(app.attaches()).toEqual(['file-1']);
    expect(app.marker()).toBeUndefined();
    expect(screen.queryByText(UNSURE)).toBeNull();
  });

  it('loses only the retry that never left, and keeps the earlier attempt', async () => {
    const app = await loseAttach();
    const before = app.marker()?.attempts;
    await failSessionChecks(app);
    await app.user.click(await retry());
    expect(await screen.findByText(/We could not connect/)).toBeVisible();
    expect(app.attaches()).toEqual(['file-1']);
    expect(app.marker()).toMatchObject({ attempts: before, running: [] });
    expect(screen.getByText(UNSURE)).toBeVisible();
  });
});

describe('checking which CV is saved', () => {
  it('settles it only when a new read shows that exact file', async () => {
    const app = await loseAttach();
    for (const other of [null, 'saved-before']) {
      app.state.read = () => ok(details(other));
      const reads = app.count('experts.myDetails');
      await app.user.click(await check());
      await waitFor(() => expect(app.count('experts.myDetails')).toBeGreaterThan(reads));
      await waitFor(async () => expect(await check()).toBeEnabled());
      expect(app.marker()?.fileId).toBe('file-1');
    }
    await expectBlocked(app);
    app.state.read = () => ok(details('file-1'));
    await app.user.click(await check());
    await waitFor(() => expect(app.marker()).toBeUndefined());
    await waitFor(() => expect(screen.queryByText(UNSURE)).toBeNull());
    expect(await picker()).toBeEnabled();
    expect(app.attaches()).toEqual(['file-1']);
  });

  it('is not settled by a cached read, or by the page refreshing its details', async () => {
    const app = await loseAttach('/profile');
    app.state.read = () => ok(details('file-1'));
    await act(() => app.cache().invalidateQueries({ queryKey: ['experts', 'my-details'] }));
    // The page now holds a read that shows this file, but the person has not asked for a check.
    expect(app.cache().getQueryData(['experts', 'my-details'])).toMatchObject({
      cv: { fileId: 'file-1' },
    });
    expect(app.marker()?.fileId).toBe('file-1');
    expect(screen.getByText(UNSURE)).toBeVisible();
  });

  it('does not count a read if a retry starts before it ends', async () => {
    const app = await loseAttach();
    const read = deferred<Response>();
    const second = deferred<Response>();
    app.state.read = () => read.promise;
    const reads = app.count('experts.myDetails');
    await app.user.click(await check());
    await waitFor(() => expect(app.count('experts.myDetails')).toBeGreaterThan(reads));
    // The same controls on the page are off, so nothing here can start a retry during a check.
    expect(await retry()).toBeDisabled();
    await act(async () => read.resolve(lost()));
    await waitFor(async () => expect(await check()).toBeEnabled());
    expect(app.marker()?.fileId).toBe('file-1');

    app.state.attach = [() => second.promise];
    await app.user.click(await retry());
    await waitFor(() => expect(app.attaches()).toHaveLength(2));
    expect(await check()).toBeDisabled();
    await act(async () => second.resolve(lost()));
    await waitFor(async () => expect(await check()).toBeEnabled());
    expect(app.marker()?.attempts).toHaveLength(2);
  });
});

describe('an uncertain CV attach and the rest of the app', () => {
  it('keeps the retry off while any Submit is not settled, but still allows a check', async () => {
    const app = await loseAttach('/profile');
    act(() =>
      setSubmitMarker(app.cache(), account.id, otherId, { phase: 'uncertain', attempt: 'one' }),
    );
    expect(await retry()).toBeDisabled();
    expect(await check()).toBeEnabled();
    app.state.read = () => ok(details('file-1'));
    await app.user.click(await check());
    await waitFor(() => expect(app.marker()).toBeUndefined());
    // Settling the CV does not settle Submit.
    expect(await picker()).toBeDisabled();
    expect(screen.getAllByText(/while a Submit is waiting/).length).toBeGreaterThan(0);
  });

  it('stays after the same sign-in hides and shows the page, and still blocks Submit', async () => {
    const events = new EventTarget();
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        addEventListener = events.addEventListener.bind(events);
        close() {}
      },
    );
    const app = open();
    const answer = deferred<Response>();
    app.state.attach = [() => answer.promise];
    await upload();
    await waitFor(() => expect(app.attaches()).toEqual(['file-1']));
    const session = deferred<Reply>();
    app.state.me = () => session.promise;
    const cache = app.cache();
    const before = await picker();
    act(() => void events.dispatchEvent(new MessageEvent('message', { data: 'x' })));
    await waitFor(() => expect(before).not.toBeVisible());
    await act(async () => session.resolve({ data: { user: account } }));
    expect(await screen.findByText(UNSURE)).toBeVisible();
    // It is the same sign-in, so the marker is the same one.
    expect(app.cache()).toBe(cache);
    expect(app.marker()).toMatchObject({ fileId: 'file-1', running: [] });
    await act(async () => answer.resolve(attached('file-1')));
    expect(app.marker()?.fileId).toBe('file-1');
    await expectBlocked(app);
  });

  it('is uncertain if the person leaves while the attach is running', async () => {
    const app = open();
    const answer = deferred<Response>();
    app.state.attach = [() => answer.promise];
    await upload();
    await waitFor(() => expect(app.attaches()).toEqual(['file-1']));
    await act(() => app.router.navigate({ to: '/profile', ignoreBlocker: true }));
    expect(await screen.findByText(UNSURE)).toBeVisible();
    expect(await picker()).toBeDisabled();
    expect(app.marker()).toMatchObject({ fileId: 'file-1', running: [] });
    // The late answer reaches nobody, so it cannot settle anything.
    await act(async () => answer.resolve(attached('file-1')));
    expect(app.marker()?.fileId).toBe('file-1');
    expect(screen.getByText(UNSURE)).toBeVisible();
  });

  it.each([
    ['signing in again', account],
    ['another account', { ...account, id: '4f5c2b9a-1d2e-4a3b-8c7d-0e1f2a3b4c5d' }],
  ])('is forgotten after %s, and its check cannot touch the new sign-in', async (_name, next) => {
    const app = await loseAttach();
    const old = app.cache();
    app.state.me = () => ({ data: { user: next } });
    const key = 'aptura:expert:session-change';
    localStorage.setItem(key, `${crypto.randomUUID()}:settled`);
    act(() => void window.dispatchEvent(new StorageEvent('storage', { key })));
    await waitFor(() => expect(app.cache()).not.toBe(old));
    expect(await picker()).toBeEnabled();
    expect(screen.queryByText(UNSURE)).toBeNull();
    expect(getCvAttach(app.cache(), next.id)).toBeUndefined();
  });
});
