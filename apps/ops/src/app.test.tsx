// @vitest-environment jsdom
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createMemoryHistory } from '@tanstack/react-router';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { Dialog, useToast } from '@aptura/ui';
import { describe, expect, it, vi } from 'vitest';
import { App, createAppRouter } from './router';
import { describeProblem } from './problems';
import { SITE } from './site';
import { safeReturnPath } from './return-path';
import { collectPages, definePage, strandPages } from './pages';
import { account, installLocks, network, requestId, wireReply, type Reply } from './test/network';

// The header's extra-time alert reads on every signed-in page. These tests count each request the
// session makes, so the alert stays out of them (it is tested where it is used).
vi.mock('./strands/assessments/notifications.slot.tsx', () => ({ default: () => null }));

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

function deferred<T = Reply>() {
  let resolve: (reply: T) => void = () => {
    throw new Error('Test response has no resolver');
  };
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const home = '/onboarding';
const homeTitle = 'Who is stuck';

describe('session and navigation', () => {
  it.each([null, { ...account, role: 'expert' }])(
    'guards private pages with session %o',
    async (user) => {
      network(() => ({ data: { user } }));
      const router = open('/projects');
      await screen.findByRole('heading', { name: 'Sign in' });
      expect(router.state.location.pathname).toBe('/sign-in');
      expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull();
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
    const target = '/projects?filter=a%20b&filter=current#details';
    const router = open(target);
    await screen.findByLabelText(/^Email\*$/);
    expect(new URLSearchParams(router.state.location.searchStr).get('returnTo')).toBe(target);
    submitSignIn();
    await screen.findByRole('heading', { name: 'Projects', level: 1 });
    expect(router.state.location.pathname).toBe('/projects');
    expect(new URLSearchParams(router.state.location.searchStr).getAll('filter')).toEqual([
      'a b',
      'current',
    ]);
    expect(router.state.location.hash).toBe('details');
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
    for (const [path, title, label] of [
      ['/applicants', 'Experts in review', 'Experts in review'],
      ['/search', 'Search', 'Expert search'],
      ['/jobs', 'Jobs', 'Jobs'],
      ['/projects', 'Projects', 'Projects'],
    ] as const) {
      await act(() => router.navigate({ to: path }));
      const heading = await screen.findByRole('heading', { name: title, level: 1 });
      expect(document.title).toContain(title);
      // The group holding the page opens by itself, so its link is there to mark.
      expect(screen.getByRole('link', { name: label })).toHaveAttribute('aria-current', 'page');
      expect(heading).toHaveFocus();
    }
    // These aren't finished, so they aren't in the menu.
    for (const name of ['Onboarding', 'Experts']) {
      expect(screen.queryByRole('link', { name })).toBeNull();
    }
    screen.getByRole('link', { name: 'Skip to main content' }).focus();
    await act(() => router.navigate({ to: '/projects?view=current#details' }));
    expect(screen.getByRole('link', { name: 'Skip to main content' })).toHaveFocus();
    await act(() => router.navigate({ to: '/missing-page' }));
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeVisible();
  });

  it('groups the menu by theme, and keeps every route', async () => {
    network(() => ({ data: { user: account } }));
    open(home);
    await screen.findByRole('heading', { name: homeTitle, level: 1 });
    const nav = screen.getByRole('navigation', { name: 'Main' });
    const top = within(nav).getAllByRole('list')[0]!;
    // One-page sections are plain links; the rest are headings that open a list.
    expect(
      within(top)
        .getAllByRole('listitem')
        .filter((item) => item.parentElement === top)
        .map((item) => item.firstElementChild?.textContent),
    ).toEqual([
      'Who is stuck',
      'Sourcing',
      'Pipeline',
      'Projects',
      'Expert search',
      'Quality',
      'Payouts',
      'About this demo',
    ]);
    for (const name of ['Sourcing', 'Pipeline', 'Projects', 'Quality']) {
      await userEvent.click(within(nav).getByRole('button', { name }));
    }
    const group = (name: string) =>
      within(within(nav).getByRole('list', { name }))
        .getAllByRole('link')
        .map((link) => [link.textContent, link.getAttribute('href')]);
    expect(group('Sourcing')).toEqual([
      ['Overview', '/sourcing'],
      ['Prospects', '/prospects'],
      ['Duplicates', '/sourcing?tab=duplicates'],
      ['Sources and keys', '/sources'],
      ['Outreach', '/outreach'],
    ]);
    expect(group('Pipeline')).toEqual([
      ['Jobs', '/jobs'],
      ['Experts in review', '/applicants'],
      ['Assessments', '/assessments'],
    ]);
    expect(group('Projects')).toEqual([
      ['Projects', '/projects'],
      ['Bring back', '/bring-back'],
    ]);
    expect(group('Quality')).toEqual([
      ['Reviews', '/quality'],
      ['Rubrics', '/quality/rubrics'],
      ['Eval', '/quality/eval'],
    ]);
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
      path === 'auth.me' ? { data: { user: account } } : { status: 401, reason: 'signed_out' },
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
              // The page's own reads stay waiting. Only this request is answered.
              if (path === 'files.confirmUpload') answer = resolve;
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
        localStorage.setItem(key, `${crypto.randomUUID()}:settled`);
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
    ['request_too_large', 413, 'This request is too large.'],
    ['wrong_site', 403, 'This sign-in page is for operations accounts.'],
    [
      'origin_not_allowed',
      403,
      'This request was blocked. Open the app at its usual address and try again.',
    ],
    ['rate_limited', 429, 'Too many attempts. Please wait a few minutes and try again.'],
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
            fields: ['email'],
          },
    );
    open('/sign-in');
    await screen.findByLabelText(/^Email\*$/);
    submitSignIn();
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.getByText(`Request ID: ${requestId}`)).toBeVisible();
    expect(screen.queryByText(/Private diagnostics|Raw server input/)).toBeNull();
  });

  it('sends an expert account with the right password to the expert app', async () => {
    network((path) =>
      path === 'auth.me'
        ? { data: { user: null } }
        : { reason: 'other_app_account', status: 403, link: 'https://experts.aptura.test/' },
    );
    open('/sign-in');
    await screen.findByLabelText(/^Email\*$/);
    submitSignIn();
    expect(
      await screen.findByText('This is an expert account. Sign in at the expert app.'),
    ).toBeVisible();
    expect(screen.getByRole('link', { name: 'Go to the expert app' })).toHaveAttribute(
      'href',
      'https://experts.aptura.test',
    );
  });

  it.each(['javascript:alert(1)', 'http://evil.example', 'https://user:pw@ops.aptura.test'])(
    'shows no link for an unsafe address %s',
    async (link) => {
      network((path) =>
        path === 'auth.me'
          ? { data: { user: null } }
          : { reason: 'other_app_account', status: 403, link },
      );
      open('/sign-in');
      await screen.findByLabelText(/^Email\*$/);
      submitSignIn();
      expect(
        await screen.findByText('This is an expert account. Sign in at the expert app.'),
      ).toBeVisible();
      expect(screen.queryByRole('link', { name: 'Go to the expert app' })).toBeNull();
    },
  );

  it('shows no app link for a wrong password', async () => {
    network((path) =>
      path === 'auth.me'
        ? { data: { user: null } }
        : { reason: 'invalid_credentials', status: 401, link: 'https://experts.aptura.test' },
    );
    open('/sign-in');
    await screen.findByLabelText(/^Email\*$/);
    submitSignIn();
    expect(await screen.findByText('The email or password is incorrect.')).toBeVisible();
    expect(screen.queryByRole('link', { name: /Go to the/ })).toBeNull();
  });

  it('waits to reconcile an offline sign-in and focuses invalid email on local validation', async () => {
    const fetch = network((path) => {
      if (path === 'auth.me') return { data: { user: null } };
      throw new TypeError('offline');
    });
    open('/sign-in');
    const email = await screen.findByLabelText(/^Email\*$/);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(email).toHaveFocus());
    submitSignIn();
    expect(
      await screen.findByText(/we.ll check your session again automatically in about 3 minutes/i),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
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
  const definition = definePage({ path: '/reports/$id', title: 'Project details' });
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
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/reports/123'] }), [
    ...menu,
    ...pages,
  ]);
  render(<App router={router} />, { onCaughtError: () => undefined });
  expect(await screen.findByRole('alert')).toHaveTextContent('We could not load this page.');
  expect(screen.queryByText('private failure')).toBeNull();
  // Projects is a closed group here, so its heading carries the count.
  expect(await screen.findByRole('button', { name: 'Projects 3' })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Projects 3' }));
  expect(await screen.findByRole('link', { name: 'Projects 3' })).toBeVisible();
  attempts++;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Project 123')).toBeVisible();
});

it('identifies missing files and duplicate paths, including equivalent parameter names', () => {
  const first = './strands/pipeline/detail.route.ts';
  const second = './strands/pipeline/other.route.ts';
  const load = async () => ({ default: () => null });
  const route = definePage({ path: '/reports/$id', title: 'Detail' });
  const other = definePage({ path: '/reports/$slug', title: 'Another detail' });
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
  // Projects is a closed group on Home, so open it from the keyboard first.
  within(dialog).getByRole('button', { name: 'Projects' }).focus();
  await user.keyboard('{Enter}');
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
    if (signedIn) await screen.findByRole('navigation', { name: 'Main' });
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
  const definition = definePage({ path: '/reports/$id', title: 'Project details' });
  const pages = collectPages(
    { './strands/pipeline/detail.route.ts': definition },
    { './strands/pipeline/detail.page.tsx': () => Promise.reject(new Error('stale chunk')) },
  );
  network(() => ({ data: { user: account } }));
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/reports/updated'] }), [
    ...strandPages,
    ...pages,
  ]);
  render(<App router={router} />, { onCaughtError: () => undefined });
  expect(await screen.findByText(/could not download this page/i)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Reload app' })).toBeVisible();
  expect(router.state.location.pathname).toBe('/reports/updated');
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

it.each(['site storage', 'Web Locks'])(
  'shows recovery instructions when %s is blocked',
  async (feature) => {
    if (feature === 'site storage') {
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new DOMException('Denied', 'SecurityError');
      });
    } else {
      installLocks(false);
    }
    const fetch = network(() => ({ data: { user: account } }));
    open(home);
    expect(
      await screen.findByText(/allow site storage and try again in a supported browser/i),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
    expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  },
);

it('covers a private page during recovery and offers retry when verification fails', async () => {
  const key = `aptura:${SITE}:session-change`;
  const stamp = `${crypto.randomUUID()}:dispatched:${Date.now()}`;
  localStorage.setItem(key, stamp);
  const fetch = network(() => {
    if (fetch.mock.calls.length === 1) throw new TypeError('offline');
    return { data: { user: account } };
  });
  open(home);
  expect(
    await screen.findByText(/we.ll check your session again automatically in about 3 minutes/i),
  ).toBeVisible();
  expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  const expired = stamp.replace(/:\d+$/, `:${Date.now() - 150_000}`);
  localStorage.setItem(key, expired);
  fireEvent(window, new StorageEvent('storage', { key, oldValue: stamp, newValue: expired }));
  expect(await screen.findByText('Could not check your session')).toBeVisible();
  expect(localStorage.getItem(key)).toBe(expired);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('heading', { name: homeTitle, level: 1 })).toBeVisible();
});

it('keeps the sign-out failure visible while it cannot verify the session', async () => {
  let connected = true;
  network((path) => {
    if (path === 'auth.signOut') {
      connected = false;
      return { status: 500, reason: 'internal_error' };
    }
    if (!connected) throw new TypeError('offline');
    return { data: { user: account } };
  });
  const router = open(home);
  await screen.findByRole('heading', { name: homeTitle, level: 1 });
  fireEvent.keyDown(screen.getByRole('button', { name: account.fullName }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
  expect(await screen.findByText(/could not confirm you signed out/i)).toBeVisible();
  expect(router.state.location.pathname).toBe(home);
  expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull();
  connected = true;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('heading', { name: homeTitle, level: 1 })).toBeVisible();
});

it.each(['/projects/project-1/staffing'])(
  'opens the discovered contracted page %s after signing in',
  async (target) => {
    let user: typeof account | null = null;
    const fetch = network((path) => {
      if (path === 'auth.signIn') user = account;
      return { data: { user } };
    });
    const router = open(target);
    await screen.findByLabelText(/^Email\*$/);
    submitSignIn();
    await screen.findByText(/this project does not exist/i);
    expect(router.state.location.href).toBe(target);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  },
);

it.each(['signed-out', 'same', 'different', 'offline'] as const)(
  'verifies a truncated sign-in reply with cookie outcome %s',
  async (outcome) => {
    const other = {
      ...account,
      id: 'd9c8115b-4fac-4d92-bdcf-e3004ff83cf5',
      fullName: 'Taylor Example',
      email: 'taylor@example.test',
    };
    let cookie: typeof account | typeof other | null = null;
    let offline = false;
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/auth.signIn')) {
        if (outcome === 'same' || outcome === 'offline') cookie = account;
        else if (outcome === 'different') cookie = other;
        offline = outcome === 'offline';
        return new Response('{"result":', {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-request-id': requestId },
        });
      }
      if (offline) throw new TypeError('offline');
      return Response.json({ result: { data: { user: cookie } } });
    });
    vi.stubGlobal('fetch', fetch);
    open('/sign-in');
    await screen.findByRole('button', { name: 'Sign in' });
    submitSignIn();
    if (outcome === 'signed-out') {
      await screen.findByText('Something went wrong. Please try again.');
      expect(screen.getByRole('button', { name: 'Sign in' })).toBeVisible();
    } else if (outcome === 'different') {
      expect(await screen.findByText(/a different account is signed in/i)).toBeVisible();
      expect(screen.getByRole('button', { name: other.fullName })).toBeVisible();
      expect(screen.queryByRole('button', { name: account.fullName })).toBeNull();
    } else {
      if (outcome === 'offline') {
        expect(await screen.findByText('Could not check your session')).toBeVisible();
        expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
        offline = false;
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      }
      expect(await screen.findByRole('button', { name: account.fullName })).toBeVisible();
    }
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/auth.signIn'))).toHaveLength(1);
  },
);

it('shows a 503 sign-in failure after checking the cookie and sends one write', async () => {
  const fetch = vi.fn(async (url: string) =>
    url.endsWith('/auth.signIn')
      ? new Response('Edge diagnostics', { status: 503, headers: { 'retry-after': '45' } })
      : Response.json({ result: { data: { user: null } } }),
  );
  vi.stubGlobal('fetch', fetch);
  open('/sign-in');
  await screen.findByRole('button', { name: 'Sign in' });
  submitSignIn();
  expect(await screen.findByText(/temporarily unavailable.*45 seconds/i)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled();
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/auth.signIn'))).toHaveLength(1);
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/auth.me'))).toHaveLength(2);
});

it('starts and cancels requests without AbortSignal.any', async () => {
  const { createApi } = await import('./trpc');
  const original = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
  Object.defineProperty(AbortSignal, 'any', { configurable: true, value: undefined });
  try {
    const fetch = network(() => ({ data: { user: account } }));
    open('/projects');
    expect(await screen.findByRole('button', { name: account.fullName })).toBeVisible();
    const controller = new AbortController();
    controller.abort();
    await expect(
      createApi().auth.me.query(undefined, { signal: controller.signal }),
    ).rejects.toThrow();
    // The page makes its own requests. The cancelled one is auth.me, so it must not be sent.
    const paths = fetch.mock.calls.map(
      ([resource]) => new URL(String(resource), location.origin).pathname,
    );
    expect(paths.filter((path) => path === '/api/trpc/auth.me')).toHaveLength(1);
  } finally {
    if (original) Object.defineProperty(AbortSignal, 'any', original);
    else Reflect.deleteProperty(AbortSignal, 'any');
  }
});

it.each(['edge', 'json'])('offers a session retry with safe 503 metadata (%s)', async (wire) => {
  const response = () =>
    wire === 'edge'
      ? new Response('Edge diagnostics', {
          status: 503,
          headers: { 'retry-after': '30', 'x-request-id': requestId },
        })
      : wireReply('auth.me', { status: 503, reason: 'database_unavailable' });
  vi.stubGlobal('fetch', async () => response());
  const router = open('/projects');
  expect(
    await screen.findByText(
      wire === 'edge'
        ? 'The service is temporarily unavailable. Try again in 30 seconds.'
        : 'The service is temporarily unavailable. Please try again.',
    ),
  ).toBeVisible();
  expect(screen.getByText(`Request ID: ${requestId}`)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
  expect(screen.queryByText(/Edge diagnostics|The database/)).toBeNull();
  const status = router.options.context.session.getSnapshot();
  expect(status.state).toBe('error');
  if (status.state === 'error') {
    expect(describeProblem(status.error).reason).toBe(
      wire === 'json' ? 'database_unavailable' : undefined,
    );
  }
});

it('covers a cached page synchronously and preserves a draft through offline and recovery', async () => {
  let offline = false;
  network(() => {
    if (offline) throw new TypeError('offline');
    return { data: { user: account } };
  });
  const draft = {
    path: '/draft' as const,
    title: 'Draft',
    load: async () => ({ default: () => <textarea aria-label="Draft text" /> }),
  };
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/draft'] }), [draft]);
  render(<App router={router} />);
  const input = await screen.findByRole('textbox', { name: 'Draft text' });
  fireEvent.change(input, { target: { value: 'Unsaved text' } });
  input.focus();
  window.dispatchEvent(new Event('pagehide'));
  input.blur();
  expect(input).not.toBeVisible();
  offline = true;
  act(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await screen.findByRole('button', { name: 'Try again' });
  expect(input).toBeInTheDocument();
  expect(input).not.toBeVisible();
  offline = false;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('textbox', { name: 'Draft text' })).toBe(input);
  expect(input).toHaveValue('Unsaved text');
  expect(input).toHaveFocus();
});

it.each(['different account', 'signed out'] as const)(
  'removes the previous user’s draft when a held check reports %s',
  async (outcome) => {
    const pending = deferred();
    let held = false;
    const fetch = network(() => (held ? pending.promise : { data: { user: account } }));
    const draft = {
      path: '/draft' as const,
      title: 'Draft',
      load: async () => ({ default: () => <textarea aria-label="Draft text" /> }),
    };
    const router = createAppRouter(createMemoryHistory({ initialEntries: ['/draft'] }), [draft]);
    render(<App router={router} />);
    const input = await screen.findByRole('textbox', { name: 'Draft text' });
    fireEvent.change(input, { target: { value: 'Previous account’s note' } });
    held = true;
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(input).toBeVisible();
    expect(input.closest('[inert]')).toBeNull();
    const other = {
      ...account,
      id: 'ee11a7ce-da18-4ccf-b1de-797e9a559dbd',
      fullName: 'Taylor Example',
    };
    await act(async () =>
      pending.resolve({ data: { user: outcome === 'signed out' ? null : other } }),
    );
    if (outcome === 'signed out') {
      expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible();
    } else {
      expect(await screen.findByRole('button', { name: other.fullName })).toBeVisible();
      expect(await screen.findByRole('textbox', { name: 'Draft text' })).toHaveValue('');
    }
    expect(input).not.toBeInTheDocument();
  },
);

it('keeps private inputs out of return links', () => {
  expect(
    safeReturnPath('/projects?password=private&view=current&email=a%40example.test#details'),
  ).toBe('/projects?view=current#details');
  expect(safeReturnPath('/projects?filter=hello%0aworld')).toBeUndefined();
  expect(safeReturnPath('/fake/sign/private-reference')).toBeUndefined();
});

it('uses safe headers only when a service error body is malformed', async () => {
  vi.stubGlobal('fetch', () =>
    Promise.resolve(
      Response.json(
        { error: { data: { reason: 'wrong_site', requestId: 'private-identifier' } } },
        { status: 503, headers: { 'x-request-id': 'edge-123', 'retry-after': '10' } },
      ),
    ),
  );
  open('/projects');
  expect(await screen.findByText(/temporarily unavailable.*10 seconds/i)).toBeVisible();
  expect(screen.getByText(/Request ID: edge-123/)).toBeVisible();
  expect(screen.queryByText(/private-identifier/)).toBeNull();
});

it('clears private notifications when a different account takes over', async () => {
  let current: { id: string; role: typeof account.role; fullName: string; email: string } = account;
  network(() => ({ data: { user: current } }));
  function Draft() {
    const show = useToast();
    return (
      <button onClick={() => show({ title: 'Private draft notice', tone: 'danger' })}>
        Show notice
      </button>
    );
  }
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/draft'] }), [
    { path: '/draft', title: 'Draft', load: async () => ({ default: Draft }) },
  ]);
  render(<App router={router} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Show notice' }));
  expect(await screen.findByText('Private draft notice')).toBeVisible();
  current = { ...current, id: 'another', fullName: 'Taylor Example' };
  act(() => window.dispatchEvent(new Event('focus')));
  expect(await screen.findByRole('button', { name: 'Taylor Example' })).toBeVisible();
  expect(screen.queryByText('Private draft notice')).toBeNull();
});

it('allows retry while a private modal draft is covered and restores its text', async () => {
  let connected = true;
  network(() => {
    if (!connected) throw new TypeError('offline');
    return { data: { user: account } };
  });
  function Draft() {
    return (
      <Dialog open onOpenChange={() => undefined} title="Private dialog">
        <textarea aria-label="Dialog draft" />
      </Dialog>
    );
  }
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/draft'] }), [
    { path: '/draft', title: 'Draft', load: async () => ({ default: Draft }) },
  ]);
  render(<App router={router} />);
  const field = await screen.findByRole('textbox', { name: 'Dialog draft' });
  fireEvent.change(field, { target: { value: 'Draft in a dialog' } });
  connected = false;
  act(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  const retry = await screen.findByRole('button', { name: 'Try again' });
  expect(screen.queryByRole('dialog')).toBeNull();
  connected = true;
  await userEvent.click(retry);
  expect(await screen.findByRole('textbox', { name: 'Dialog draft' })).toHaveValue(
    'Draft in a dialog',
  );
});

it('synchronously covers portals until the private page is verified again', async () => {
  const root = document.createElement('div');
  root.id = 'root';
  const portal = document.createElement('div');
  portal.textContent = 'Private dialog contents';
  const style = document.createElement('style');
  style.textContent = readFileSync(resolve('src/session.css'), 'utf8');
  document.body.append(root, portal);
  document.head.append(style);
  network(() => ({ data: { user: account } }));
  const router = createAppRouter(createMemoryHistory({ initialEntries: [home] }));
  const app = render(<App router={router} />, { container: root });
  try {
    await screen.findByRole('heading', { name: homeTitle, level: 1 });
    window.dispatchEvent(new Event('pagehide'));
    expect(document.body).toHaveAttribute('data-private-covered');
    expect(style.textContent).not.toContain(':has(');
    expect(portal).not.toBeVisible();
    act(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await waitFor(() => expect(portal).toBeVisible());
  } finally {
    app.unmount();
    root.remove();
    portal.remove();
    style.remove();
  }
});

it.each([
  ['session_changed', 'Your session changed. Check your session before continuing.', true],
  [
    'expert_erased',
    'This expert’s personal data has been erased. This action is unavailable.',
    false,
  ],
] as const)(
  'shows safe copy and checks the affected session for %s',
  async (reason, message, recheck) => {
    let reads = 0;
    let settled = false;
    network((path) => {
      if (path === 'auth.me') {
        reads++;
        return { data: { user: account } };
      }
      // The page's own reads stay waiting, so only this request is refused.
      if (path !== 'files.confirmUpload') return new Promise<Reply>(() => undefined);
      settled = true;
      return { status: 409, reason };
    });
    const router = open(home);
    await screen.findByRole('heading', { name: homeTitle, level: 1 });
    const session = router.options.context.session;
    const rpc = session.getSnapshot().scope.rpc;
    const problem = await rpc.files.confirmUpload
      .mutate({
        fileId: 'ba8a4ae0-ab77-45ae-81a0-c238c5fb11af',
      })
      .catch((error: unknown) => describeProblem(error));
    expect(settled).toBe(true);
    expect(problem).toMatchObject({ message, reason });
    await waitFor(() => expect(reads).toBe(recheck ? 2 : 1));
    if (recheck) expect(await screen.findByText(message)).toBeVisible();
  },
);

it('keeps the sign-in form focused and submits it during a passive check', async () => {
  const user = userEvent.setup();
  let signedIn = false;
  let started = false;
  const verification = deferred();
  const secondCheck = deferred();
  let checks = 0;
  const fetch = network((path, input) => {
    if (path !== 'auth.me') {
      expect(path).toBe('auth.signIn');
      expect(input).toEqual({
        email: account.email,
        password: 'demo password',
      });
      signedIn = true;
      return { data: { user: account } };
    }
    checks++;
    if (checks === 2) {
      started = true;
      return verification.promise;
    }
    if (checks === 3) return secondCheck.promise;
    return { data: { user: signedIn ? account : null } };
  });
  open('/sign-in');
  const email = await screen.findByLabelText<HTMLInputElement>(/^Email\*$/);
  const password = screen.getByLabelText<HTMLInputElement>(/^Password\*$/);
  await user.type(password, 'demo passord');
  await user.type(email, account.email.slice(0, -3));
  const form = email.closest('form');
  expect(form).not.toBeNull();
  const mutations: MutationRecord[] = [];
  const attributes = new MutationObserver((records) => mutations.push(...records));
  if (form?.parentElement?.parentElement) {
    attributes.observe(form.parentElement.parentElement, {
      attributes: true,
      subtree: true,
      attributeFilter: ['hidden', 'inert'],
    });
  }
  act(() => window.dispatchEvent(new Event('focus')));
  await waitFor(() => expect(started).toBe(true));
  expect(email).toHaveFocus();
  expect(form?.closest('[hidden], [inert]')).toBeNull();
  await user.keyboard(account.email.slice(-3));
  await act(async () => verification.resolve({ data: { user: null } }));
  expect(email).toHaveFocus();
  expect(email).toHaveValue(account.email);

  password.focus();
  password.setSelectionRange(9, 9);
  act(() => window.dispatchEvent(new PopStateEvent('popstate')));
  await waitFor(() => expect(checks).toBe(3));
  expect(password).toHaveFocus();
  expect(password.selectionStart).toBe(9);
  expect(password.selectionEnd).toBe(9);
  expect(form?.closest('[hidden], [inert]')).toBeNull();
  expect([...mutations, ...attributes.takeRecords()]).toHaveLength(0);
  attributes.disconnect();
  await user.keyboard('w');
  expect(password).toHaveValue('demo password');
  await user.keyboard('{Enter}');
  await act(async () => secondCheck.resolve({ data: { user: null } }));
  expect(await screen.findByRole('heading', { name: homeTitle, level: 1 })).toBeVisible();
  expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

it('offers to finish an interrupted sign-out and retries until auth.me confirms it', async () => {
  const key = `aptura:${SITE}:session-change`;
  const stamp = `${crypto.randomUUID()}:signing-out`;
  localStorage.setItem(key, stamp);
  const confirmation = deferred();
  let writes = 0;
  let confirming = false;
  network((path) => {
    if (path === 'auth.signOut') {
      writes++;
      expect(localStorage.getItem(key)).toBe(stamp);
      return writes === 1
        ? { status: 503, reason: 'database_unavailable' }
        : { data: { ok: true } };
    }
    if (writes === 2) {
      confirming = true;
      return confirmation.promise;
    }
    return { data: { user: account } };
  });
  open(home);
  fireEvent.click(await screen.findByRole('button', { name: 'Finish signing out' }));
  const retry = await screen.findByRole('button', { name: 'Finish signing out' });
  expect(writes).toBe(1);
  expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  fireEvent.click(retry);
  await waitFor(() => expect(confirming).toBe(true));
  expect(localStorage.getItem(key)).toBe(stamp);
  expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  await act(async () => confirmation.resolve({ data: { user: null } }));
  expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible();
  expect(localStorage.getItem(key)).toMatch(/:settled$/);
});

it.each(['visible', 'hidden', 'success', 'second failure'] as const)(
  'handles online during a held check (%s)',
  async (scenario) => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const held = deferred();
    let checks = 0;
    const failure = { status: 503, reason: 'database_unavailable' } as const;
    network(() => {
      checks++;
      if (checks === 3) return held.promise;
      if (checks === 2 || (checks === 4 && scenario === 'second failure')) return failure;
      return { data: { user: account } };
    });
    const session = open(home).options.context.session;
    const navigation = await screen.findByRole('navigation', { name: 'Main' });
    const button = screen.getByRole('button', { name: account.fullName });
    button.focus();
    await act(() => session.check());
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(checks).toBe(3));
    fireEvent(window, new Event('online'));
    fireEvent(window, new Event('online'));
    if (scenario === 'hidden') visibility.mockReturnValue('hidden');
    await act(async () =>
      held.resolve(scenario === 'success' ? { data: { user: account } } : failure),
    );
    const followsUp = scenario === 'visible' || scenario === 'second failure';
    await waitFor(() => expect(checks).toBe(followsUp ? 4 : 3));
    expect(screen.getByRole('navigation', { name: 'Main' })).toBe(navigation);
    expect(button).toHaveFocus();
    if (scenario === 'hidden' || scenario === 'second failure')
      expect(screen.getByText('Connection problem')).toBeVisible();
    else expect(screen.queryByText('Connection problem')).toBeNull();
  },
);

it.each(['same', 'changed'] as const)(
  'covers rendered private content synchronously when the other tab’s message arrives (%s marker)',
  async (marker) => {
    const events = new EventTarget();
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        addEventListener = events.addEventListener.bind(events);
        close() {}
      },
    );
    const next = deferred();
    let held = false;
    network(() => (held ? next.promise : { data: { user: account } }));
    open(home);
    const navigation = await screen.findByRole('navigation', { name: 'Main' });
    held = true;
    if (marker === 'changed') {
      localStorage.setItem(`aptura:${SITE}:session-change`, `${crypto.randomUUID()}:settled`);
    }
    expect(navigation).toBeVisible();
    act(() => {
      events.dispatchEvent(new MessageEvent('message', { data: 'changed' }));
      expect(navigation.closest('[hidden][inert]')).not.toBeNull();
      expect(navigation).not.toBeVisible();
    });
    await act(async () => next.resolve({ data: { user: null } }));
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible();
  },
);

it.each(['focus', 'visibility', 'poll', 'online'] as const)(
  'keeps signed-in controls usable during a held %s check',
  async (trigger) => {
    const timer = vi.spyOn(window, 'setInterval');
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const pending = deferred();
    const fetch = network(() =>
      fetch.mock.calls.length === 1 ? { data: { user: account } } : pending.promise,
    );
    const click = vi.fn();
    const router = createAppRouter(createMemoryHistory({ initialEntries: ['/draft'] }), [
      {
        path: '/draft',
        title: 'Draft',
        load: async () => ({
          default: () => (
            <>
              <textarea aria-label="Draft text" defaultValue="Some text" />
              <button onClick={click}>Use draft</button>
            </>
          ),
        }),
      },
    ]);
    render(<App router={router} />);
    const input = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Draft text' });
    const control = screen.getByRole('button', { name: 'Use draft' });
    const navigation = screen.getByRole('navigation', { name: 'Main' });
    input.focus();
    input.setSelectionRange(4, 4);
    const gate = input.closest('[data-private-page]');
    if (!gate) throw new Error('Missing private page');
    const mutations: MutationRecord[] = [];
    const observer = new MutationObserver((records) => mutations.push(...records));
    observer.observe(gate, { attributes: true, attributeFilter: ['hidden', 'inert'] });
    try {
      if (trigger === 'focus' || trigger === 'online') fireEvent(window, new Event(trigger));
      if (trigger === 'visibility') {
        visibility.mockReturnValue('hidden');
        fireEvent(document, new Event('visibilitychange'));
        visibility.mockReturnValue('visible');
        fireEvent(document, new Event('visibilitychange'));
      }
      if (trigger === 'poll') {
        const poll = timer.mock.calls.find(([, delay]) => delay === 60_000)?.[0];
        if (typeof poll !== 'function') throw new Error('Missing poll');
        act(() => poll());
      }
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      expect(screen.getByRole('navigation', { name: 'Main' })).toBe(navigation);
      expect(screen.getByRole('textbox', { name: 'Draft text' })).toBe(input);
      expect(screen.getByRole('button', { name: 'Use draft' })).toBe(control);
      expect(input).toBeVisible();
      expect(input).toHaveFocus();
      expect(input.selectionStart).toBe(4);
      expect(input).toHaveValue('Some text');
      expect(control).toBeEnabled();
      expect(control.closest('[hidden], [inert]')).toBeNull();
      expect(screen.queryByText(/loading your session|connection problem/i)).toBeNull();
      await userEvent.keyboard(' more');
      expect(input).toHaveValue('Some more text');
      fireEvent.click(control);
      expect(click).toHaveBeenCalledOnce();
      await act(async () => pending.resolve({ data: { user: account } }));
      expect(input).toHaveFocus();
      expect(input).toHaveValue('Some more text');
      expect([...mutations, ...observer.takeRecords()]).toHaveLength(0);
    } finally {
      observer.disconnect();
      pending.resolve({ data: { user: account } });
    }
  },
);

it.each(['changed marker', 'unsettled marker', 'unreadable marker', 'Back cache'] as const)(
  'synchronously covers signed-in content on %s during a held passive check',
  async (cause) => {
    const pending = deferred();
    const fetch = network(() =>
      fetch.mock.calls.length === 1 ? { data: { user: account } } : pending.promise,
    );
    open(home);
    const navigation = await screen.findByRole('navigation', { name: 'Main' });
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    const key = `aptura:${SITE}:session-change`;
    if (cause === 'changed marker') localStorage.setItem(key, `${crypto.randomUUID()}:settled`);
    if (cause === 'unsettled marker') localStorage.setItem(`${key}:pending`, 'pending');
    if (cause === 'unreadable marker') {
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new DOMException('Storage denied', 'SecurityError');
      });
    }
    try {
      act(() => {
        window.dispatchEvent(
          cause === 'Back cache'
            ? new PageTransitionEvent('pageshow', { persisted: true })
            : new Event('focus'),
        );
        expect(navigation.closest('[hidden][inert]')).not.toBeNull();
        expect(navigation).not.toBeVisible();
      });
    } finally {
      pending.resolve({ data: { user: null } });
    }
  },
);

it.each(['offline', '503', 'timeout'] as const)(
  'keeps the page on repeated %s checks and clears the connection message on success',
  async (failure) => {
    const timeout = vi.spyOn(window, 'setTimeout');
    let hung = deferred();
    let failing = false;
    const fetch = network(() => {
      if (!failing) return { data: { user: account } };
      if (failure === 'offline') throw new TypeError('offline');
      return failure === '503' ? { status: 503, reason: 'database_unavailable' } : hung.promise;
    });
    const session = open(home).options.context.session;
    const navigation = await screen.findByRole('navigation', { name: 'Main' });
    const control = screen.getByRole('button', { name: account.fullName });
    control.focus();
    failing = true;
    for (let attempt = 1; attempt <= 2; attempt++) {
      await act(async () => {
        const check = session.check();
        await waitFor(() => expect(fetch).toHaveBeenCalledTimes(attempt + 1));
        if (failure === 'timeout') {
          const signal = fetch.mock.calls[attempt]?.[1]?.signal;
          if (!signal) throw new Error('Missing verification signal');
          signal.addEventListener('abort', () => hung.resolve({ data: { user: account } }), {
            once: true,
          });
          const expire = timeout.mock.calls.findLast(([, delay]) => delay === 30_000)?.[0];
          if (typeof expire !== 'function') throw new Error('Missing verification timeout');
          expire();
        }
        await check;
        hung = deferred();
      });
      expect(navigation).toBeVisible();
      expect(control).toHaveFocus();
      if (attempt === 1) expect(screen.queryByText('Connection problem')).toBeNull();
    }
    const message = screen.getByText('Connection problem');
    expect(message).toBeVisible();
    expect(message.closest('[role="status"]')).not.toBeNull();
    failing = false;
    fireEvent(window, new Event('online'));
    await waitFor(() => expect(screen.queryByText('Connection problem')).toBeNull());
    expect(screen.getByRole('navigation', { name: 'Main' })).toBe(navigation);
    expect(control).toHaveFocus();
    hung.resolve({ data: { user: account } });
  },
);

it.each(['same', 'changed'] as const)(
  'holds a submitted sign-in until the tab is visible again (%s marker)',
  async (marker) => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    let signedIn = false;
    let checks = 0;
    const first = deferred();
    const foreground = deferred();
    const fetch = network((path) => {
      if (path === 'auth.signIn') {
        signedIn = true;
        return { data: { user: account } };
      }
      if (++checks === 2) return first.promise;
      if (checks === 3) return foreground.promise;
      return { data: { user: signedIn ? account : null } };
    });
    open('/sign-in');
    await screen.findByRole('button', { name: 'Sign in' });
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(checks).toBe(2));
    submitSignIn();
    visibility.mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => first.resolve({ data: { user: null } }));
    const posts = () => fetch.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts()).toHaveLength(0);
    expect(screen.queryByText(/session changed in another tab/i)).toBeNull();
    if (marker === 'changed') {
      localStorage.setItem(`aptura:${SITE}:session-change`, `${crypto.randomUUID()}:settled`);
    }
    visibility.mockReturnValue('visible');
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(checks).toBe(3));
    expect(posts()).toHaveLength(0);
    await act(async () => foreground.resolve({ data: { user: null } }));
    if (marker === 'same') {
      expect(await screen.findByRole('heading', { name: homeTitle, level: 1 })).toBeVisible();
      expect(posts()).toHaveLength(1);
    } else {
      expect(await screen.findByText(/session changed in another tab/i)).toBeVisible();
      expect(posts()).toHaveLength(0);
    }
  },
);

it('keeps the focused sign-out recovery button mounted during verification', async () => {
  localStorage.setItem(`aptura:${SITE}:session-change`, `${crypto.randomUUID()}:signing-out`);
  const pending = deferred();
  const fetch = network(() =>
    fetch.mock.calls.length === 1 ? { data: { user: account } } : pending.promise,
  );
  open(home);
  const button = await screen.findByRole('button', { name: 'Finish signing out' });
  button.focus();
  fireEvent(window, new Event('focus'));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('button', { name: 'Finish signing out' })).toBe(button);
  expect(button).toHaveFocus();
  expect(
    screen.getByText('Checking whether you’re signed out…').closest('[role="status"]'),
  ).not.toBeNull();
  expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull();
  await act(async () => pending.resolve({ data: { user: account } }));
  expect(screen.getByRole('button', { name: 'Finish signing out' })).toBe(button);
  expect(button).toHaveFocus();
  expect(screen.queryByText('Checking whether you’re signed out…')).toBeNull();
});

it.each(['healthy', '503', 'timeout', 'lock error', 'changed marker'] as const)(
  'covers the page and coordinates sign-out during a passive check (%s)',
  async (result) => {
    const timeout = vi.spyOn(window, 'setTimeout');
    const verification = deferred();
    const signOutReply = deferred();
    let checks = 0;
    let signedOut = false;
    const fetch = network((path) => {
      if (path === 'auth.signOut') {
        return signOutReply.promise.then((reply) => {
          signedOut = true;
          return reply;
        });
      }
      if (++checks === 2 && result !== 'lock error') return verification.promise;
      return { data: { user: signedOut ? null : account } };
    });
    const session = open(home).options.context.session;
    const navigation = await screen.findByRole('navigation', { name: 'Main' });
    const lockFailure = deferred<void>();
    if (result === 'lock error') {
      vi.spyOn(navigator.locks, 'request').mockImplementationOnce(() =>
        lockFailure.promise.then(() => {
          throw new DOMException('Lock temporarily unavailable', 'AbortError');
        }),
      );
    }
    fireEvent(window, new Event('focus'));
    if (result !== 'lock error') await waitFor(() => expect(checks).toBe(2));
    expect(navigation).toBeVisible();
    const uncovered = vi.fn();
    const unsubscribe = session.subscribe(() => {
      if (session.getSnapshot().state === 'ready') uncovered();
    });
    let completion: ReturnType<typeof startSignOut> | undefined;
    function startSignOut() {
      return session.signOut().then(
        () => undefined,
        (error: unknown) => describeProblem(error).message,
      );
    }
    act(() => {
      completion = startSignOut();
      expect(navigation.closest('[hidden][inert]')).not.toBeNull();
    });
    const posts = () => fetch.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts()).toHaveLength(0);
    if (result === 'changed marker') {
      localStorage.setItem(`aptura:${SITE}:session-change`, `${crypto.randomUUID()}:settled`);
    }
    await act(async () => {
      lockFailure.resolve();
      if (result === 'timeout') {
        const expire = timeout.mock.calls.findLast(([, delay]) => delay === 30_000)?.[0];
        if (typeof expire !== 'function') throw new Error('Missing verification timeout');
        expire();
      }
      verification.resolve(
        result === 'healthy'
          ? { data: { user: account } }
          : { status: 503, reason: 'database_unavailable' },
      );
    });
    if (result === 'changed marker') {
      expect(await completion).toMatch(/session changed in another tab/i);
      expect(posts()).toHaveLength(0);
      unsubscribe();
      return;
    }
    // A refusal here would leave the covered tab signed in and send no revocation.
    await expect(
      Promise.race([
        completion,
        waitFor(() => expect(posts()).toHaveLength(1)).then(() => undefined),
      ]),
    ).resolves.toBeUndefined();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull();
    expect(uncovered).not.toHaveBeenCalled();
    unsubscribe();
    await act(async () => {
      signOutReply.resolve({ data: { ok: true } });
      expect(await completion).toBeUndefined();
    });
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible();
  },
);

it('covers and clears the current page when the marker changes before auth.me replies', async () => {
  const pending = deferred();
  const fetch = network(() =>
    fetch.mock.calls.length === 1 ? { data: { user: account } } : pending.promise,
  );
  const session = open(home).options.context.session;
  const navigation = await screen.findByRole('navigation', { name: 'Main' });
  const cache = session.getSnapshot().scope.queryClient;
  cache.setQueryData(['private-draft'], 'Only the previous session can see this');
  fireEvent(window, new Event('focus'));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(navigation).toBeVisible();
  // Simulate a storage notification that has yet to be delivered.
  localStorage.setItem(`aptura:${SITE}:session-change`, `${crypto.randomUUID()}:settled`);
  await act(async () => pending.resolve({ data: { user: account } }));
  expect(navigation).not.toBeInTheDocument();
  expect(cache.getQueryData(['private-draft'])).toBeUndefined();
  expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull();
});

describe('legal surface', () => {
  function expectFooter() {
    const footer = screen.getByRole('contentinfo');
    for (const [name, href] of [
      ['Privacy notice', '/legal/privacy'],
      ['Terms', '/legal/terms'],
      ['Cookies', '/legal/cookies'],
      ['Accessibility', '/legal/accessibility'],
      ['Company and contact', '/legal/company'],
      ['Your data', '/legal/your-data'],
    ] as const) {
      expect(within(footer).getByRole('link', { name })).toHaveAttribute('href', href);
    }
    expect(within(footer).getByText(/Aptura Ltd \(placeholder\), company no\. TBC/)).toBeVisible();
  }

  it('shows the footer on sign-in', async () => {
    network(() => ({ data: { user: null } }));
    open('/sign-in');
    await screen.findByRole('heading', { name: 'Sign in' });
    expectFooter();
  });

  it('shows the footer inside the signed-in app shell', async () => {
    network(() => ({ data: { user: account } }));
    open(home);
    await screen.findByRole('heading', { name: homeTitle, level: 1 });
    expectFooter();
  });

  it('renders a legal page as a draft', async () => {
    network(() => ({ data: { user: null } }));
    open('/legal/privacy');
    expect(await screen.findByRole('heading', { name: 'Privacy notice', level: 1 })).toBeVisible();
    expect(screen.getByText('Draft: solicitor to review')).toBeVisible();
  });
});
