// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App, createAppRouter } from '../../router';
import { account, network, requestId, type Reply } from '../../test/network';
import { hasUncertain } from './details-form';
import { getCvAttach, getSubmitMarker, getWithdraw } from './submit-locks';

/**
 * One refusal can mean that the whole account has lost access, even if the page that asked has
 * gone. Everything private must leave the screen and the cache before anything is read again.
 * These use the real app, router, session and query client, with raw replies. Every read after
 * a refusal checks the screen and the cache as it is sent, not after.
 */

const ids = {
  A: '5d1a8f49-76b6-4ac5-9d59-3f3d4f8a1b01',
  B: '9a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d',
};
const jobIds = {
  A: '0c64fd0b-2d5e-4a16-8d2e-9b6a4d0f2c11',
  B: '1c64fd0b-2d5e-4a16-8d2e-9b6a4d0f2c12',
};
type Name = keyof typeof ids;
const nameOf = (id: string | undefined): Name => (id === ids.B || id === jobIds.B ? 'B' : 'A');

const job = (name: Name) => ({
  id: jobIds[name],
  title: `Reviewer ${name}`,
  description: `Private listing ${name}.`,
  requirements: [],
  skills: [],
  domains: [],
  pay: { currency: 'GBP', rateUnit: 'hour', minMinor: 9500, maxMinor: 12000 },
  revision: 3,
  steps: [{ id: 's1', kind: 'cv', title: null, minutes: 5 }],
  totalMinutes: 5,
  accountPaused: false,
  apply: { mode: 'continue', applicationId: ids[name] },
});
const draft = (name: Name) => ({
  id: ids[name],
  jobId: jobIds[name],
  jobTitle: `Reviewer ${name}`,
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
});
const testing = (name: Name) => ({
  ...draft(name),
  status: 'in_assessment',
  next: { owner: 'expert', code: 'take_test', stepId: 's3' },
  canWithdraw: false,
});
const details = (legalName: string) => ({
  details: {
    legalName,
    phone: '+44 20 7946 0958',
    countryCode: 'GB',
    timezone: 'Europe/London',
    linkedinUrl: null,
    weeklyHoursAvailable: 12,
    hourlyRate: null,
  },
  complete: true,
  cv: { state: 'ready', fileId: 'saved-before', uploadedAt: null },
});

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const ok = (data: unknown) => Response.json({ result: { data } });
const trpc = (path: string, reason: string, status: number) =>
  Response.json(
    {
      error: {
        code: -32003,
        message: 'failed',
        data: { code: 'FORBIDDEN', httpStatus: status, path, reason, requestId },
      },
    },
    { status },
  );
const down = (path: string) => trpc(path, 'database_unavailable', 503);

const READS = ['applications.get', 'applications.mine', 'experts.myDetails', 'jobs.get'];
const privateText =
  /Reviewer|Private listing|Private history|Ada Lovelace|Grace Hopper|7946|cv\.pdf|Personal details: Complete|CV: Saved/;
const privateMessages =
  /Your details are saved|These details came from your profile|Your CV is saved|Submit will use/;

type Answer = (id: string | undefined) => Response | Promise<Response>;

function open(path: string) {
  const answers: Record<string, Answer> = {
    'applications.get': (id) => ok(draft(nameOf(id))),
    'applications.mine': () => ok({ applications: [draft('A'), draft('B')], nextCursor: null }),
    'jobs.get': (id) => ok(job(nameOf(id))),
    'jobs.list': () => ok({ jobs: [], nextCursor: null }),
    'experts.myDetails': () => ok(details('Ada Lovelace')),
    'files.requestUpload': () =>
      ok({ fileId: 'file-1', url: 'https://storage.test/put', headers: {} }),
    'files.confirmUpload': () => ok({ fileId: 'file-1' }),
    'experts.attachCv': () => ok({ status: 'attached', fileId: 'file-1', parseId: null }),
    'profiles.cvReview': () =>
      ok({
        state: 'off',
        reason: null,
        isDemo: false,
        isPartial: false,
        revision: 0,
        suggestions: [],
      }),
    'profiles.getMine': () =>
      ok({
        profile: { revision: 1, values: { skills: [], domains: [] } },
        removed: { skills: [], domains: [] },
      }),
    'profiles.listTerms': () => ok({ skills: [], domains: [] }),
  };
  const state = { me: (): Reply | Promise<Reply> => ({ data: { user: account } }) };
  const events = new EventTarget();
  vi.stubGlobal(
    'BroadcastChannel',
    class {
      addEventListener = events.addEventListener.bind(events);
      close() {}
    },
  );
  const calls: string[] = [];
  const leaks: string[] = [];
  let watching: 'none' | 'first' | 'all' = 'none';
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  const cache = () => router.options.context.session.getSnapshot().scope.queryClient;
  /** What private data is on the screen or in the cache now. Markers are not private. */
  const found = () => {
    // Text in a field is not in `textContent`, and that is where the details are.
    const fields = [...document.querySelectorAll('input, select, textarea')].map((field) =>
      'value' in field ? String(field.value) : '',
    );
    const shown = [document.body.textContent, ...fields].join('|');
    const cached = cache()
      .getQueryCache()
      .getAll()
      .filter(({ state: { data } }) => data !== undefined)
      .map(({ queryKey }) => queryKey)
      .filter(
        ([group, kind]) =>
          (group === 'pipeline' &&
            ['application', 'applications', 'job', 'jobs'].includes(String(kind))) ||
          (group === 'experts' && kind === 'my-details'),
      );
    return [
      ...(privateText.test(shown) || privateMessages.test(shown) ? [`shown: ${shown}`] : []),
      ...cached.map((key) => `cached: ${JSON.stringify(key)}`),
    ];
  };

  const base = network(() => state.me());
  vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(resource), location.origin);
    if (url.origin !== location.origin) return new Response(null, { status: 200 });
    const procedure = url.pathname.slice('/api/trpc/'.length);
    if (procedure === 'auth.me') return base(resource, init);
    if (watching !== 'none' && READS.includes(procedure)) {
      leaks.push(...found().map((leak) => `${procedure}: ${leak}`));
      if (watching === 'first') watching = 'none';
    }
    calls.push(procedure);
    const raw = url.searchParams.get('input') ?? (init?.body as string | undefined) ?? '{}';
    const input = JSON.parse(raw) as { applicationId?: string; jobId?: string };
    const answer = answers[procedure];
    return answer === undefined ? ok(null) : answer(input.applicationId ?? input.jobId);
  });
  render(<App router={router} />, { onCaughtError: () => undefined });
  return {
    router,
    answers,
    state,
    cache,
    found,
    count: (procedure: string) => calls.filter((call) => call === procedure).length,
    reads: () => calls.filter((call) => READS.includes(call)).length,
    /** From now on, every private read records what is still on the screen or in the cache. */
    watch: (which: 'first' | 'all' = 'all') => {
      watching = which;
    },
    unwatch: () => {
      watching = 'none';
      const result = [...leaks];
      leaks.length = 0;
      return result;
    },
    goTo: (to: string) => act(() => router.navigate({ to, ignoreBlocker: true })),
    recheck: () => act(() => void events.dispatchEvent(new MessageEvent('message', { data: 'x' }))),
  };
}
type Opened = ReturnType<typeof open>;

const turn = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const legalName = () => screen.findByLabelText(/Legal name/);

async function chooseCv() {
  const user = userEvent.setup();
  await user.upload(
    await screen.findByLabelText('Your CV'),
    new File(['%PDF'], 'cv.pdf', { type: 'application/pdf' }),
  );
  await user.click(screen.getByRole('button', { name: 'Upload CV' }));
}

const nothing = () => undefined;
/** Each action, how to start it on A, and the marker it leaves once it may have been sent. */
const actions = {
  'applications.submit': {
    page: draft,
    start: async () => {
      await legalName();
      await userEvent.click(await screen.findByRole('button', { name: 'Submit application' }));
    },
    marker: (app: Opened) => getSubmitMarker(app.cache(), account.id, ids.A)?.attempt,
  },
  'applications.withdraw': {
    page: draft,
    start: async () => {
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: 'Withdraw application' }));
      const dialog = within(await screen.findByRole('alertdialog'));
      await user.click(dialog.getByRole('button', { name: 'Withdraw application' }));
    },
    marker: (app: Opened) => getWithdraw(app.cache(), account.id, ids.A)?.attempts,
  },
  'applications.stepLink': {
    page: testing,
    start: async () => {
      await userEvent.click(await screen.findByRole('button', { name: 'Open assessment' }));
    },
    marker: nothing,
  },
  'experts.saveMyDetails': {
    page: draft,
    start: async () => {
      const user = userEvent.setup();
      await user.type(await legalName(), ' X');
      await user.click(screen.getByRole('button', { name: 'Save details' }));
    },
    marker: (app: Opened) => hasUncertain(app.cache(), account.id),
  },
  'files.requestUpload': { page: draft, start: chooseCv, marker: nothing },
  'files.confirmUpload': { page: draft, start: chooseCv, marker: nothing },
  'experts.attachCv': {
    page: draft,
    start: chooseCv,
    marker: (app: Opened) => getCvAttach(app.cache(), account.id)?.attempts,
  },
  /** The check of which CV is saved, after an attach whose reply was lost. */
  'experts.myDetails': {
    page: draft,
    start: async () => {
      await chooseCv();
      await screen.findByText(/could not confirm that your CV was saved/);
    },
    marker: (app: Opened) => getCvAttach(app.cache(), account.id)?.attempts,
  },
} satisfies Record<
  string,
  {
    page: (name: Name) => unknown;
    start: () => Promise<void>;
    marker: (app: Opened) => unknown;
  }
>;
type Action = keyof typeof actions;
const names = Object.keys(actions) as Action[];

/** Starts an action on A, and gives a way to answer it later. */
async function startOnA(action: Action) {
  const app = open(`/applications/${ids.A}`);
  const { page, start, marker } = actions[action];
  app.answers['applications.get'] = (id) => ok(nameOf(id) === 'A' ? page('A') : draft('B'));
  const reply = deferred<Response>();
  if (action === 'experts.myDetails') {
    app.answers['experts.attachCv'] = () => down('experts.attachCv');
    await start();
    const usual = app.answers[action];
    const before = app.count(action);
    app.answers[action] = () => reply.promise;
    await userEvent.click(screen.getByRole('button', { name: 'Check which CV is saved' }));
    await waitFor(() => expect(app.count(action)).toBe(before + 1));
    if (usual !== undefined) app.answers[action] = usual;
  } else {
    app.answers[action] = () => reply.promise;
    await start();
    await waitFor(() => expect(app.count(action)).toBe(1));
  }
  return { app, reply, marker: () => marker(app) };
}

const pages = {
  'draft B': { path: `/applications/${ids.B}`, shows: legalName },
  Profile: { path: '/profile', shows: legalName },
};
type Page = keyof typeof pages;

/** Makes every private read fail without saying that access is lost. */
function failReads(app: Opened) {
  for (const read of READS) app.answers[read] = () => down(read);
}

function fixReads(app: Opened) {
  app.answers['applications.get'] = (id) => ok(draft(nameOf(id)));
  app.answers['applications.mine'] = () => ok({ applications: [draft('B')], nextCursor: null });
  app.answers['jobs.get'] = (id) => ok(job(nameOf(id)));
  app.answers['experts.myDetails'] = () => ok(details('Grace Hopper'));
}

/** If its one read fails, Profile offers Retry beside both things that need it. Use either. */
async function findRetry() {
  const [retry] = await screen.findAllByRole('button', { name: 'Try again' });
  if (retry === undefined) throw new Error('Missing Retry');
  return retry;
}

/**
 * Nothing leaked before this Retry, or when its first read was sent. Once that read works, the
 * page may show what it gave and read more.
 */
async function retryWorks(app: Opened, retry: HTMLElement) {
  expect(app.unwatch()).toEqual([]);
  fixReads(app);
  app.watch('first');
  const reads = app.reads();
  await userEvent.click(retry);
  await waitFor(() => expect(app.reads()).toBeGreaterThan(reads));
  expect(app.unwatch()).toEqual([]);
}

/** Everything is hidden until Retry gets new access, and Retry settles nothing. */
async function expectOnlyRetryShows(app: Opened, marker: () => unknown) {
  const before = marker();
  await findRetry();
  await turn();
  expect(app.found()).toEqual([]);
  // A failed Retry keeps everything hidden too.
  await userEvent.click(await findRetry());
  await turn();
  const again = await findRetry();
  expect(app.found()).toEqual([]);
  await retryWorks(app, again);
  expect(await legalName()).toHaveValue('Grace Hopper');
  expect(document.body).not.toHaveTextContent('Ada Lovelace');
  expect(marker()).toEqual(before);
}

const refusals = {
  'a plain 401': (path: string) => [path, new Response('no', { status: 401 })] as const,
  'a plain 404': (path: string) => [path, new Response('no', { status: 404 })] as const,
  'a plain 410': (path: string) => [path, new Response('no', { status: 410 })] as const,
  wrong_role: (path: string) => [path, trpc(path, 'wrong_role', 403)] as const,
  account_blocked: (path: string) => [path, trpc(path, 'account_blocked', 403)] as const,
};
type Refusal = keyof typeof refusals;
const refusalNames = Object.keys(refusals) as Refusal[];

/** Every late case: each action, page and state, then each refusal on each page. */
const lateCases: { action: Action; page: Page; loaded: boolean; refusal: Refusal }[] = [];
for (const action of names) {
  for (const page of Object.keys(pages) as Page[]) {
    lateCases.push({ action, page, loaded: false, refusal: 'wrong_role' });
    for (const refusal of refusalNames) lateCases.push({ action, page, loaded: true, refusal });
  }
}

describe('a refusal that arrives after its page has gone', () => {
  it.each(lateCases)(
    '$action, $refusal, with $page loaded: $loaded',
    async ({ action, page, loaded, refusal }) => {
      const { app, reply, marker } = await startOnA(action);
      const held = deferred<Response>();
      if (!loaded) {
        // The newer page's own reads have started, and have not been answered.
        app.cache().removeQueries({ queryKey: ['experts', 'my-details'] });
        app.answers['experts.myDetails'] = () => held.promise;
      }
      const reads = app.count('experts.myDetails');
      await app.goTo(pages[page].path);
      if (loaded) await pages[page].shows();
      else await waitFor(() => expect(app.count('experts.myDetails')).toBeGreaterThan(reads));
      // A definite refusal of this Submit settles its own marker, as before. Losing access
      // settles nothing, so every other marker stays.
      const definite =
        action === 'applications.submit' &&
        (refusal === 'wrong_role' || refusal === 'account_blocked');
      const before = definite ? undefined : marker();

      failReads(app);
      app.watch();
      await act(async () => reply.resolve(refusals[refusal](action)[1]));
      await waitFor(() => expect(app.found()).toEqual([]));
      // The read from before the refusal now works, but it cannot show or keep anything.
      await act(async () => held.resolve(ok(details('Ada Lovelace'))));
      await turn();
      expect(app.found()).toEqual([]);
      expect(marker()).toEqual(before);
      await expectOnlyRetryShows(app, marker);
    },
  );

  it.each(['account_blocked', 'not_found'])(
    'an attach that returns %s hides Profile too',
    async (reason) => {
      const { app, reply, marker } = await startOnA('experts.attachCv');
      await app.goTo('/profile');
      await legalName();
      failReads(app);
      app.watch();
      await act(async () => reply.resolve(ok({ status: 'refused', reason })));
      await waitFor(() => expect(app.found()).toEqual([]));
      await expectOnlyRetryShows(app, marker);
    },
  );

  it.each(['/applications', `/opportunities/${jobIds.A}`])(
    'hides %s, which can then load again',
    async (path) => {
      const { app, reply } = await startOnA('applications.submit');
      await app.goTo(path);
      expect((await screen.findAllByText('Reviewer A')).length).toBeGreaterThan(0);
      failReads(app);
      app.watch();
      await act(async () => reply.resolve(trpc('applications.submit', 'wrong_role', 403)));
      await waitFor(() => expect(app.found()).toEqual([]));
      const retry = await screen.findByRole('button', { name: 'Try again' });
      expect(app.unwatch()).toEqual([]);
      app.answers['applications.mine'] = () => ok({ applications: [draft('B')], nextCursor: null });
      app.answers['jobs.get'] = () => ok(job('B'));
      await userEvent.click(retry);
      expect((await screen.findAllByText('Reviewer B')).length).toBeGreaterThan(0);
      expect(document.body).not.toHaveTextContent('Reviewer A');
    },
  );

  it('changes nothing for a later account, whose pages load normally', async () => {
    const { app, reply } = await startOnA('applications.submit');
    const other = {
      ...account,
      id: '7f000000-0000-4000-8000-000000000099',
      email: 'b@example.test',
    };
    const old = app.cache();
    app.state.me = () => ({ data: { user: other } });
    app.answers['experts.myDetails'] = () => ok(details('Grace Hopper'));
    app.recheck();
    await waitFor(() => expect(app.cache()).not.toBe(old));
    expect(await legalName()).toHaveValue('Grace Hopper');
    const reads = app.reads();
    await act(async () => reply.resolve(trpc('applications.submit', 'wrong_role', 403)));
    await turn();
    expect(screen.getByLabelText(/Legal name/)).toHaveValue('Grace Hopper');
    expect(app.reads()).toBe(reads);
  });

  it('a page that lost access does not stop the next account from loading', async () => {
    const app = open('/profile');
    await legalName();
    app.answers['experts.myDetails'] = () => trpc('experts.myDetails', 'wrong_role', 403);
    act(() => void app.cache().invalidateQueries({ queryKey: ['experts', 'my-details'] }));
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeVisible();
    const old = app.cache();
    app.state.me = () => ({
      data: { user: { ...account, id: '7f000000-0000-4000-8000-000000000099' } },
    });
    app.answers['experts.myDetails'] = () => ok(details('Grace Hopper'));
    app.recheck();
    await waitFor(() => expect(app.cache()).not.toBe(old));
    expect(await legalName()).toHaveValue('Grace Hopper');
  });
});

describe('another application that is still cached', () => {
  const declined = {
    ...draft('B'),
    status: 'declined',
    next: { owner: 'none', code: 'declined', stepId: null },
    declineReason: 'Private history of B.',
    canWithdraw: false,
  };

  async function cacheThenRefuse(refusal: Response, from: 'action' | 'read') {
    const app = open(`/applications/${ids.B}`);
    app.answers['applications.get'] = (id) => ok(nameOf(id) === 'B' ? declined : draft('A'));
    expect(await screen.findByText('Private history of B.')).toBeVisible();
    await app.goTo(`/applications/${ids.A}`);
    await legalName();
    const next = deferred<Response>();
    app.answers['applications.get'] = (id) => {
      if (nameOf(id) === 'B') return next.promise;
      return from === 'read' ? refusal : down('applications.get');
    };
    app.watch();
    if (from === 'action') {
      app.answers['applications.submit'] = () => refusal;
      await userEvent.click(await screen.findByRole('button', { name: 'Submit application' }));
    } else {
      // This read was allowed to start with A on the screen, so only check what comes after it.
      app.unwatch();
      fireEvent(window, new Event('focus'));
    }
    await waitFor(() => expect(app.found()).toEqual([]));
    app.watch();
    return { app, next };
  }

  it.each(
    (['action', 'read'] as const).flatMap((from) =>
      (['wrong_role', 'a plain 404', 'a plain 410'] as const).map((name) => ({ from, name })),
    ),
  )('never shows B before its new read, after $name from an $from', async ({ from, name }) => {
    const { app, next } = await cacheThenRefuse(refusals[name]('applications.submit')[1], from);
    const reads = app.count('applications.get');
    act(() => app.router.history.back());
    await waitFor(() => expect(app.count('applications.get')).toBeGreaterThan(reads));
    expect(app.found()).toEqual([]);
    await act(async () => next.resolve(down('applications.get')));
    await turn();
    expect(app.found()).toEqual([]);
    expect(app.unwatch()).toEqual([]);
    app.answers['applications.get'] = () => ok(declined);
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Private history of B.')).toBeVisible();
  });
});

describe('while a blocked Save checks access again', () => {
  async function blockSave(path: string) {
    const app = open(path);
    const user = userEvent.setup();
    await user.type(await legalName(), ' X');
    await user.upload(
      screen.getByLabelText('Your CV'),
      new File(['%PDF'], 'cv.pdf', { type: 'application/pdf' }),
    );
    const read = deferred<Response>();
    app.answers['experts.saveMyDetails'] = () =>
      trpc('experts.saveMyDetails', 'account_blocked', 403);
    app.answers['experts.myDetails'] = () => read.promise;
    const reads = app.count('experts.myDetails');
    app.watch();
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(app.count('experts.myDetails')).toBe(reads + 1));
    return { app, read, reads };
  }
  const places = [`/applications/${ids.A}`, '/profile'];

  it.each(places)('hides all of %s, then shows only new data', async (path) => {
    const { app, read, reads } = await blockSave(path);
    expect(app.found()).toEqual([]);
    expect(screen.queryByText('Draft')).toBeNull();
    expect(screen.queryByText('Your progress')).toBeNull();
    expect(screen.queryByRole('button', { name: /Submit|Withdraw/ })).toBeNull();
    fireEvent(window, new Event('focus'));
    await turn();
    expect(app.found()).toEqual([]);
    // Nothing else reads until this one is answered.
    expect(app.count('experts.myDetails')).toBe(reads + 1);
    expect(app.unwatch()).toEqual([]);
    fixReads(app);
    await act(async () => read.resolve(ok(details('Grace Hopper'))));
    expect(await legalName()).toHaveValue('Grace Hopper');
    expect(screen.getByText(/Your account cannot be changed right now/)).toBeVisible();
    expect(document.body).not.toHaveTextContent('Ada Lovelace');
    expect(document.body).not.toHaveTextContent('cv.pdf');
  });

  it.each(
    places.flatMap((path) =>
      (
        [
          ['refused', () => trpc('experts.myDetails', 'wrong_role', 403)],
          ['down', () => down('experts.myDetails')],
        ] as const
      ).map(([result, answer]) => ({ path, result, answer })),
    ),
  )('keeps all of $path hidden until Retry if that read is $result', async ({ path, answer }) => {
    const { app, read } = await blockSave(path);
    failReads(app);
    await act(async () => read.resolve(answer()));
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeVisible();
    expect(app.found()).toEqual([]);
    expect(screen.queryByText('Your progress')).toBeNull();
    await expectOnlyRetryShows(app, () => hasUncertain(app.cache(), account.id));
  });

  it('can be left, and its old answer cannot change the next page', async () => {
    const { app, read } = await blockSave(`/applications/${ids.A}`);
    await app.goTo('/profile');
    await turn();
    expect(app.found()).toEqual([]);
    fixReads(app);
    await act(async () => read.resolve(down('experts.myDetails')));
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await legalName()).toHaveValue('Grace Hopper');
    expect(app.unwatch()).toEqual([]);
  });
});

describe('reads from before a refusal, and more refusals', () => {
  /** Profile has lost access. One read from before that has still not been answered. */
  async function loseProfile() {
    const app = open('/profile');
    const late = deferred<Response>();
    app.answers['experts.attachCv'] = () => down('experts.attachCv');
    await chooseCv();
    await screen.findByText(/could not confirm that your CV was saved/);
    app.answers['experts.myDetails'] = () => late.promise;
    const reads = app.count('experts.myDetails');
    act(() => void app.cache().invalidateQueries({ queryKey: ['experts', 'my-details'] }));
    await waitFor(() => expect(app.count('experts.myDetails')).toBe(reads + 1));
    app.answers['experts.myDetails'] = () => trpc('experts.myDetails', 'wrong_role', 403);
    await userEvent.click(screen.getByRole('button', { name: 'Check which CV is saved' }));
    await waitFor(() => expect(app.found()).toEqual([]));
    app.watch();
    return { app, late };
  }

  it('an old success after Retry starts does not count as new access', async () => {
    const { app, late } = await loseProfile();
    const next = deferred<Response>();
    app.answers['experts.myDetails'] = () => next.promise;
    const reads = app.count('experts.myDetails');
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(app.count('experts.myDetails')).toBe(reads + 1));
    await act(async () => late.resolve(ok(details('Ada Lovelace'))));
    await turn();
    expect(app.found()).toEqual([]);
    expect(getCvAttach(app.cache(), account.id)?.fileId).toBe('file-1');
    app.answers['experts.myDetails'] = () => ok(details('Grace Hopper'));
    await act(async () => next.resolve(ok(details('Grace Hopper'))));
    expect(await legalName()).toHaveValue('Grace Hopper');
    expect(app.unwatch()).toEqual([]);
  });

  it.each(['during', 'after'] as const)(
    'a refusal %s Retry hides everything again',
    async (when) => {
      const { app } = await loseProfile();
      if (when === 'after') {
        app.unwatch();
        fixReads(app);
        await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
        expect(await legalName()).toHaveValue('Grace Hopper');
        app.answers['experts.myDetails'] = () => new Response('no', { status: 410 });
        await userEvent.click(screen.getByRole('button', { name: 'Check which CV is saved' }));
      } else {
        const reads = app.count('experts.myDetails');
        await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
        await waitFor(() => expect(app.count('experts.myDetails')).toBeGreaterThan(reads));
      }
      await waitFor(() => expect(app.found()).toEqual([]));
      expect(document.body).not.toHaveTextContent('Grace Hopper');
      const reads = app.reads();
      fireEvent(window, new Event('focus'));
      await turn();
      expect(app.reads()).toBe(reads);
      fixReads(app);
      await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
      expect(await legalName()).toHaveValue('Grace Hopper');
      expect(getCvAttach(app.cache(), account.id)?.fileId).toBe('file-1');
    },
  );

  it('a lost reply is not a refusal, so the page stays', async () => {
    const { app, reply } = await startOnA('applications.submit');
    await app.goTo('/profile');
    await legalName();
    await act(async () => reply.resolve(down('applications.submit')));
    await turn();
    expect(screen.getByLabelText(/Legal name/)).toHaveValue('Ada Lovelace');
  });
});
