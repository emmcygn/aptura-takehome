// @vitest-environment jsdom
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { createMemoryHistory } from '@tanstack/react-router';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { App, createAppRouter } from './router';
import { safeReturnPath } from './return-path';
import { collectPages, definePage, strandPages } from './pages';
import { account, network, type Reply } from './test/network';

function open(path: string) {
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  return router;
}

function submitSignIn() {
  fireEvent.change(screen.getByLabelText(/^Email\*$/), { target: { value: account.email } });
  fireEvent.change(screen.getByLabelText(/^Password\*$/), { target: { value: 'demo password' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
}

const home = '/jobs';
const homeTitle = 'Jobs';

describe('session and navigation', () => {
  it.each([null, { ...account, role: 'expert' }])(
    'guards private pages with session %o',
    async (user) => {
      network(() => ({ data: { user } }));
      const router = open('/projects');
      await screen.findByRole('heading', { name: 'Sign in' });
      expect(router.state.location.pathname).toBe('/sign-in');
      expect(screen.queryByRole('navigation')).toBeNull();
    },
  );

  it('waits for the session and retries a connection failure without signing out', async () => {
    let connected = false;
    network(() => {
      if (!connected) throw new TypeError('Network unreachable');
      return { data: { user: account } };
    });
    const router = open('/projects');
    expect(
      await screen.findByText('We could not connect. Check your connection and try again.'),
    ).toBeVisible();
    expect(router.state.location.pathname).toBe('/projects');
    connected = true;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Projects', level: 1 })).toBeVisible();
  });

  it('returns to the requested page after signing in', async () => {
    let signedIn = false;
    network((path, input) => {
      if (path === 'auth.signIn') {
        expect(input).toEqual({ email: account.email, password: 'demo password' });
        signedIn = true;
      }
      return { data: { user: signedIn ? account : null } };
    });
    const router = open('/projects?view=current');
    await screen.findByLabelText(/^Email\*$/);
    expect(new URLSearchParams(router.state.location.searchStr).get('returnTo')).toBe(
      '/projects?view=current',
    );
    submitSignIn();
    await screen.findByRole('heading', { name: 'Projects', level: 1 });
    expect(router.state.location.href).toBe('/projects?view=current');
    expect(
      router.options.context.session.getSnapshot().scope.queryClient.getMutationCache().getAll(),
    ).toEqual([]);
  });

  it('uses the home page for an unsafe return', async () => {
    let signedIn = false;
    network((path) => {
      if (path === 'auth.signIn') signedIn = true;
      return { data: { user: signedIn ? account : null } };
    });
    open('/sign-in?returnTo=%2F%2Fevil.test');
    await screen.findByLabelText(/^Email\*$/);
    submitSignIn();
    await screen.findByRole('heading', { name: homeTitle, level: 1 });
  });

  it('loads every menu page, updates the title and focuses only on a page change', async () => {
    network(() => ({ data: { user: account } }));
    const router = open(home);
    const initial = await screen.findByRole('heading', { name: homeTitle, level: 1 });
    expect(initial).not.toHaveFocus();
    expect(screen.getByRole('link', { name: 'Skip to main content' })).toBeInTheDocument();
    for (const [path, title] of [
      ['/applicants', 'Applicants'],
      ['/assessments', 'Assessments'],
      ['/onboarding', 'Onboarding'],
      ['/experts', 'Experts'],
      ['/search', 'Search'],
      ['/jobs', 'Jobs'],
      ['/projects', 'Projects'],
    ] as const) {
      await act(() => router.navigate({ to: path }));
      const heading = await screen.findByRole('heading', { name: title, level: 1 });
      expect(document.title).toContain(title);
      expect(screen.getByRole('link', { name: title })).toHaveAttribute('aria-current', 'page');
      expect(heading).toHaveFocus();
    }
    screen.getByRole('link', { name: 'Skip to main content' }).focus();
    await act(() => router.navigate({ to: '/projects?view=current#details' }));
    expect(screen.getByRole('link', { name: 'Skip to main content' })).toHaveFocus();
    await act(() => router.navigate({ to: '/missing-page' }));
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeVisible();
  });

  it.each([false, true])('handles sign-out (failure: %s)', async (failed) => {
    let signedOut = false;
    network((path) => {
      if (path === 'auth.signOut') {
        if (failed) return { status: 500, reason: 'internal_error' };
        signedOut = true;
        return { data: { ok: true } };
      }
      return { data: { user: signedOut ? null : account } };
    });
    const router = open(home);
    await screen.findByRole('heading', { name: homeTitle, level: 1 });
    const oldCache = router.options.context.session.getSnapshot().scope.queryClient;
    oldCache.setQueryData(['private'], { secret: 'previous result' });
    fireEvent.keyDown(screen.getByRole('button', { name: account.fullName }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    if (failed) {
      await screen.findByText(/could not confirm you signed out/i);
      expect(router.state.location.pathname).toBe(home);
    } else {
      await screen.findByRole('heading', { name: 'Sign in' });
      expect(oldCache.getQueryData(['private'])).toBeUndefined();
    }
  });

  it('invalidates private data when a session expires during a request', async () => {
    network((path) =>
      path === 'auth.me'
        ? { data: { user: account } }
        : { status: 401, reason: 'signed_out', code: 'UNAUTHORIZED' },
    );
    const router = open('/projects');
    await screen.findByRole('heading', { name: 'Projects', level: 1 });
    await act(async () => {
      const { rpc } = router.options.context.session.getSnapshot().scope;
      await expect(rpc.files.confirmUpload.mutate({ fileId: 'demo' })).rejects.toThrow();
    });
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(router.state.location.pathname).toBe('/sign-in');
  });

  it.each(['notification', 'early reply'] as const)(
    'discards an old private reply after a tab changes account (%s)',
    async (timing) => {
      let answer: ((reply: Reply) => void) | undefined;
      let user = account as { id: string; role: string; fullName: string; email: string };
      network((path) =>
        path === 'auth.me'
          ? { data: { user } }
          : new Promise<Reply>((resolve) => {
              answer = resolve;
            }),
      );
      const router = open(home);
      await screen.findByRole('button', { name: 'Alex Example' });
      const session = router.options.context.session;
      const old = session.getSnapshot().scope;
      const request = old.queryClient.fetchQuery({
        queryKey: ['private'],
        queryFn: ({ signal }) => old.rpc.auth.me.query(undefined, { signal }),
      });
      const outcome = request.catch(() => undefined);
      // Use a protected procedure for the delayed reply.
      const pending = old.rpc.files.confirmUpload.mutate({ fileId: 'demo' }).then(
        () => 'accepted',
        () => 'discarded',
      );
      await waitFor(() => expect(answer).toBeDefined());
      user = { ...user, id: 'different', fullName: 'Taylor Example' };
      await act(async () => {
        const key = 'aptura:ops:session-change';
        localStorage.setItem(key, crypto.randomUUID());
        if (timing === 'notification') window.dispatchEvent(new StorageEvent('storage', { key }));
        answer?.({ data: { private: 'old result' } });
        expect(await pending).toBe('discarded');
        await outcome;
      });
      await screen.findByRole('button', { name: 'Taylor Example' });
      expect(old.queryClient.getQueryCache().getAll()).toEqual([]);
      expect(session.getSnapshot().scope.queryClient.getQueryData(['private'])).toBeUndefined();
    },
  );
});

describe('sign-in', () => {
  it.each([
    ['invalid_credentials', 401, 'The email or password is incorrect.'],
    ['wrong_site', 403, 'This sign-in page is for operations accounts.'],
    [
      'origin_not_allowed',
      403,
      'This request was blocked. Open the app at its usual address and try again.',
    ],
    ['rate_limited', 429, 'Too many attempts. Try again in 30 seconds.'],
    ['invalid_input', 400, 'Check the highlighted fields and try again.'],
    ['try_again', 409, 'Someone else made a change at the same time. Please try again.'],
    ['internal_error', 500, 'Something went wrong. Please try again.'],
  ] as const)('shows a safe message for %s', async (reason, status, message) => {
    network((path) =>
      path === 'auth.me'
        ? { data: { user: null } }
        : {
            reason,
            status,
            plainError: reason === 'origin_not_allowed',
            retryAfter: '30',
            fields: { email: ['Raw server input'] },
          },
    );
    open('/sign-in');
    await screen.findByLabelText(/^Email\*$/);
    submitSignIn();
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.getByText('Request ID: request-123')).toBeVisible();
    expect(screen.queryByText(/Private diagnostics|Raw server input/)).toBeNull();
  });

  it('reports offline sign-in and focuses invalid email on local validation', async () => {
    network((path) => {
      if (path === 'auth.me') return { data: { user: null } };
      throw new TypeError('offline');
    });
    open('/sign-in');
    const email = await screen.findByLabelText(/^Email\*$/);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(email).toHaveFocus());
    submitSignIn();
    expect(
      await screen.findByText('We could not connect. Check your connection and try again.'),
    ).toBeVisible();
  });
});

it.each([
  'https://example.test',
  '//example.test',
  '/\\evil',
  '/%2Fexample.test',
  '/%252e',
  '/sign-in?next=/projects',
  '/sign-up',
  '/jobs/../sign-in',
  '/jobs//a',
  '/job\ns',
])('rejects unsafe return %s', (path) => {
  expect(safeReturnPath(path)).toBeUndefined();
});

it('keeps an app path and its simple query and fragment', () => {
  expect(safeReturnPath('/projects/123?view=current#details')).toBe(
    '/projects/123?view=current#details',
  );
});

it('adds a protected detail page, retries a render failure', async () => {
  let attempts = 0;
  const definition = definePage({ path: '/projects/$id', title: 'Project details' });
  const modules = {
    './strands/pipeline/detail.page.tsx': async () => ({
      default: ({ params }: { params: Readonly<Record<string, string | undefined>> }) => {
        if (attempts === 0) throw new Error('private failure');
        return <p>Project {params.id}</p>;
      },
    }),
  };
  const pages = collectPages({ './strands/pipeline/detail.route.ts': definition }, modules);
  network(() => ({ data: { user: account } }));
  function ProjectCount({ report }: { report: (count: number | undefined) => void }) {
    useEffect(() => report(3), [report]);
    return null;
  }
  const menu = strandPages.map((page) =>
    page.path === '/projects'
      ? { ...page, loadBadge: async () => ({ default: ProjectCount }) }
      : page,
  );
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/projects/123'] }), [
    ...menu,
    ...pages,
  ]);
  render(<App router={router} />, { onCaughtError: () => undefined });
  expect(await screen.findByRole('alert')).toHaveTextContent('We could not load this page.');
  expect(screen.queryByText('private failure')).toBeNull();
  expect(await screen.findByRole('link', { name: 'Projects 3' })).toBeVisible();
  attempts++;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Project 123')).toBeVisible();
});

it('identifies missing files and duplicate paths, including equivalent parameter names', () => {
  const first = './strands/pipeline/detail.route.ts';
  const second = './strands/pipeline/other.route.ts';
  const load = async () => ({ default: () => null });
  const route = definePage({ path: '/projects/$id', title: 'Detail' });
  const other = definePage({ path: '/projects/$slug', title: 'Another detail' });
  expect(() => collectPages({ [first]: route }, {})).toThrow(
    /Missing page file.*detail\.page\.tsx/,
  );
  expect(() =>
    collectPages(
      { [first]: route, [second]: other },
      {
        './strands/pipeline/detail.page.tsx': load,
        './strands/pipeline/other.page.tsx': load,
      },
    ),
  ).toThrow(/Duplicate page path/);
});

it('opens the mobile menu and follows a link by keyboard', async () => {
  network(() => ({ data: { user: account } }));
  const user = userEvent.setup();
  open(home);
  await screen.findByRole('heading', { name: homeTitle, level: 1 });
  const trigger = screen.getByRole('button', { name: 'Open menu' });
  trigger.focus();
  await user.keyboard('{Enter}');
  const dialog = await screen.findByRole('dialog');
  const link = Array.from(dialog.querySelectorAll('a')).find(
    (node) => node.pathname === '/projects',
  );
  expect(link).toBeDefined();
  link?.focus();
  await user.keyboard('{Enter}');
  const heading = await screen.findByRole('heading', { name: 'Projects', level: 1 });
  await waitFor(() => expect(heading).toHaveFocus());
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each([false, true])(
  'has no axe violations on the initial screen (signed in: %s)',
  async (signedIn) => {
    // Axe is already pinned by the UI package. Resolve that install in this test only.
    const requireFromUi = createRequire(resolve('../../packages/ui/package.json'));
    const axe = requireFromUi('axe-core') as {
      run: (
        target: Document,
        options: {
          rules: Record<string, { enabled: boolean }>;
        },
      ) => Promise<{ violations: { id: string }[] }>;
    };
    document.documentElement.lang = 'en';
    network(() => ({ data: { user: signedIn ? account : null } }));
    open(signedIn ? home : '/sign-in');
    if (signedIn) await screen.findByRole('navigation');
    else await screen.findByLabelText(/^Email\*$/);
    const results = await axe.run(document, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations.map(({ id }) => id)).toEqual([]);
  },
);

it('has no operations sign-up page', async () => {
  network(() => ({ data: { user: account } }));
  open('/sign-up');
  expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Create account' })).toBeNull();
});

it('keeps the menu and offers manual reload when a page chunk is unavailable', async () => {
  const definition = definePage({ path: '/projects/$id', title: 'Project details' });
  const pages = collectPages(
    { './strands/pipeline/detail.route.ts': definition },
    { './strands/pipeline/detail.page.tsx': () => Promise.reject(new Error('stale chunk')) },
  );
  network(() => ({ data: { user: account } }));
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/projects/updated'] }), [
    ...strandPages,
    ...pages,
  ]);
  render(<App router={router} />, { onCaughtError: () => undefined });
  expect(await screen.findByText(/could not download this page/i)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Reload app' })).toBeVisible();
  expect(router.state.location.pathname).toBe('/projects/updated');
  fireEvent.click(screen.getByRole('link', { name: homeTitle }));
  expect(await screen.findByRole('heading', { name: homeTitle, level: 1 })).toBeVisible();
});

it('detects an expired session while a protected page sits open', async () => {
  const timer = vi.spyOn(window, 'setInterval');
  try {
    let expired = false;
    network(() => ({ data: { user: expired ? null : account } }));
    const router = open('/projects');
    await screen.findByRole('heading', { name: 'Projects', level: 1 });
    const poll = timer.mock.calls.find(([, delay]) => delay === 60_000)?.[0];
    expect(typeof poll).toBe('function');
    expired = true;
    await act(async () => {
      if (typeof poll === 'function') poll();
    });
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeVisible();
    expect(router.state.location.pathname).toBe('/sign-in');
  } finally {
    timer.mockRestore();
  }
});

it('keeps the sign-out failure visible while it cannot verify the session', async () => {
  let connected = true;
  network((path) => {
    if (path === 'auth.signOut') connected = false;
    if (!connected) throw new TypeError('offline');
    return { data: { user: account } };
  });
  const router = open(home);
  await screen.findByRole('heading', { name: homeTitle, level: 1 });
  fireEvent.keyDown(screen.getByRole('button', { name: account.fullName }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
  expect(await screen.findByText(/could not confirm you signed out/i)).toBeVisible();
  expect(router.state.location.pathname).toBe(home);
  expect(screen.queryByRole('navigation')).toBeNull();
  connected = true;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('heading', { name: homeTitle, level: 1 })).toBeVisible();
});
