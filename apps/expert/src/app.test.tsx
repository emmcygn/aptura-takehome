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

const home = '/opportunities';
const homeTitle = 'Opportunities';

describe('session and navigation', () => {
  it.each([null, { ...account, role: 'ops' }])(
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
      ['/applications', 'My applications'],
      ['/onboarding', 'Onboarding'],
      ['/profile', 'Profile'],
      ['/opportunities', 'Opportunities'],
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
        const key = 'aptura:expert:session-change';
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
    ['wrong_site', 403, 'This sign-in page is for expert accounts.'],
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

describe('sign-up', () => {
  function submitSignUp(password = 'long test password') {
    fireEvent.change(screen.getByLabelText(/^Full name\*$/), {
      target: { value: ' Alex Example ' },
    });
    fireEvent.change(screen.getByLabelText(/^Email\*$/), {
      target: { value: ' alex@example.test ' },
    });
    fireEvent.change(screen.getByLabelText(/^Password\*$/), { target: { value: password } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
  }

  it('checks password length, trims email and name, and opens the portal', async () => {
    let signedIn = false;
    const fetch = network((path, input) => {
      if (path === 'auth.signUp') {
        expect(input).toEqual({
          fullName: 'Alex Example',
          email: account.email,
          password: 'long test password',
        });
        signedIn = true;
      }
      return { data: { user: signedIn ? account : null } };
    });
    open('/sign-up');
    await screen.findByLabelText(/^Full name\*$/);
    submitSignUp('short');
    await waitFor(() => expect(screen.getByLabelText(/^Password\*$/)).toHaveFocus());
    expect(fetch).toHaveBeenCalledTimes(1);
    submitSignUp();
    expect(await screen.findByRole('heading', { name: 'Opportunities', level: 1 })).toBeVisible();
  });

  it.each([
    ['email_taken', 409, 'An account with this email already exists.'],
    ['wrong_site', 403, 'Account creation is available in the expert portal.'],
    [
      'origin_not_allowed',
      403,
      'This request was blocked. Open the app at its usual address and try again.',
    ],
    ['rate_limited', 429, 'Too many attempts. Please wait a few minutes and try again.'],
    ['try_again', 409, 'Someone else made a change at the same time. Please try again.'],
    ['invalid_input', 400, 'Check the highlighted fields and try again.'],
    ['internal_error', 500, 'Something went wrong. Please try again.'],
    ['offline', 0, 'We could not connect. Check your connection and try again.'],
  ] as const)('shows a safe message for %s', async (reason, status, message) => {
    network((path) => {
      if (path === 'auth.me') return { data: { user: null } };
      if (status === 0) throw new TypeError('offline');
      return { reason, status, fields: { email: ['Private diagnostics'] } };
    });
    open('/sign-up');
    await screen.findByLabelText(/^Full name\*$/);
    submitSignUp();
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByText(/Private diagnostics/)).toBeNull();
  });
});

describe('fake providers', () => {
  const safe = '/onboarding';
  it.each(['approved', 'rejected'] as const)('loads and saves identity %s', async (result) => {
    let status: string = 'pending';
    network((path, input) => {
      if (path === 'auth.me') return { data: { user: account } };
      if (path.endsWith('.resolve')) {
        expect(input).toEqual({ ref: 'id-1', outcome: result });
        status = result;
      }
      return { data: { status, returnUrl: safe } };
    });
    const router = open('/fake/identity/id-1');
    fireEvent.click(
      await screen.findByRole('button', {
        name: result === 'approved' ? 'Approve identity check' : 'Fail identity check',
      }),
    );
    const resultMessage =
      result === 'approved' ? 'Identity check approved.' : 'Identity check failed.';
    expect(await screen.findByText(resultMessage)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Back to onboarding' })).toHaveAttribute('href', safe);
    await act(() => router.navigate({ to: safe }));
    await act(() => router.navigate({ to: '/fake/identity/id-1' }));
    expect(await screen.findByText(resultMessage)).toBeVisible();
  });

  it.each(['signed', 'declined'] as const)(
    'displays the contract as text and saves %s',
    async (status) => {
      const fetch = network((path, input) => {
        if (path === 'auth.me') return { data: { user: account } };
        if (path.endsWith('.get'))
          return {
            data: {
              status: 'sent',
              html: '<p>Demo terms</p><script>bad()</script><img src="https://example.test/leak">',
              signerName: 'Alex Example',
              returnUrl: '//evil.test',
            },
          };
        expect(input).toEqual(
          status === 'signed' ? { ref: 'sign-1', signature: 'alex example' } : { ref: 'sign-1' },
        );
        return { data: { status, returnUrl: '//evil.test' } };
      });
      open('/fake/sign/sign-1');
      expect(await screen.findByText('Demo terms')).toBeVisible();
      expect(screen.queryByText(/bad\(\)/)).toBeNull();
      expect(document.querySelector('img[src*="evil"], img[src*="leak"]')).toBeNull();
      if (status === 'signed')
        fireEvent.change(screen.getByLabelText(/^Your name\*$/), {
          target: { value: ' alex example ' },
        });
      const button = screen.getByRole('button', {
        name: status === 'signed' ? 'Sign demo contract' : 'Decline demo contract',
      });
      fireEvent.click(button);
      fireEvent.click(button);
      expect(
        await screen.findByText(
          status === 'signed' ? 'Demo contract signed.' : 'Demo contract declined.',
        ),
      ).toBeVisible();
      expect(screen.getByRole('link', { name: 'Back to onboarding' })).toHaveAttribute(
        'href',
        safe,
      );
      expect(
        fetch.mock.calls.filter(([url]) => String(url).match(/esign\.(sign|decline)$/)),
      ).toHaveLength(1);
    },
  );

  it.each(['missing', 'wrong owner', 'disabled', 'expired'])(
    'shows an unavailable link for %s',
    async () => {
      network((path) =>
        path === 'auth.me'
          ? { data: { user: account } }
          : { status: 404, code: 'NOT_FOUND', reason: 'not_found' },
      );
      open('/fake/identity/unavailable');
      expect(await screen.findByText('This link is unavailable or has expired.')).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Approve identity check' })).toBeNull();
    },
  );

  it('uses the first saved answer after two people respond', async () => {
    network((path) => {
      if (path === 'auth.me') return { data: { user: account } };
      return { data: { status: path.endsWith('.get') ? 'pending' : 'rejected', returnUrl: safe } };
    });
    open('/fake/identity/first');
    fireEvent.click(await screen.findByRole('button', { name: 'Approve identity check' }));
    expect(await screen.findByText('Identity check failed.')).toBeVisible();
  });

  it('checks the saved result after a lost reply, blocking writes until it can check', async () => {
    let checked = true;
    let saved = false;
    const fetch = network((path) => {
      if (path === 'auth.me') return { data: { user: account } };
      if (path.endsWith('.resolve')) {
        saved = true;
        checked = false;
        throw new TypeError('lost reply');
      }
      if (!checked) throw new TypeError('offline');
      return { data: { status: saved ? 'approved' : 'pending', returnUrl: safe } };
    });
    open('/fake/identity/lost');
    fireEvent.click(await screen.findByRole('button', { name: 'Approve identity check' }));
    await screen.findByText(/could not check the saved result/i);
    expect(screen.queryByRole('button', { name: 'Approve identity check' })).toBeNull();
    checked = true;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Identity check approved.')).toBeVisible();
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('.resolve'))).toHaveLength(1);
  });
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

it('shows contract details and the saved result when a finished link is opened', async () => {
  const fetch = network((path) =>
    path === 'auth.me'
      ? { data: { user: account } }
      : {
          data: {
            status: 'signed',
            returnUrl: `${location.origin}/projects/project-1`,
            html: '<p>Previously signed contract</p>',
            signerName: 'Alex Example',
          },
        },
  );
  open('/fake/sign/finished');
  expect(await screen.findByText('Demo contract signed.')).toBeVisible();
  expect(screen.getByText('Previously signed contract')).toBeVisible();
  expect(screen.getByRole('link', { name: 'Back to projects' })).toHaveAttribute(
    'href',
    '/projects/project-1',
  );
  expect(fetch.mock.calls.every(([, request]) => request?.method === 'GET')).toBe(true);
});

it('handles the server’s signature mismatch on the field and leaves the contract open', async () => {
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path.endsWith('.get'))
      return {
        data: {
          status: 'sent',
          returnUrl: '/onboarding',
          html: '<p>Terms</p>',
          signerName: 'Alex Example',
        },
      };
    return { reason: 'signature_mismatch', code: 'BAD_REQUEST', status: 400 };
  });
  open('/fake/sign/mismatch');
  const signature = await screen.findByLabelText(/^Your name\*$/);
  fireEvent.change(signature, { target: { value: 'Alex Example' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign demo contract' }));
  await waitFor(() => expect(signature).toHaveAttribute('aria-invalid', 'true'));
  expect(signature).toHaveFocus();
  expect(screen.getByText('Request ID: request-123')).toBeVisible();
});

it('offers another submission only after verifying no answer was saved', async () => {
  let writes = 0;
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path.endsWith('.get')) return { data: { status: 'pending', returnUrl: '/onboarding' } };
    writes++;
    if (writes === 1) return { status: 500, reason: 'internal_error' };
    return { data: { status: 'approved', returnUrl: '/onboarding' } };
  });
  open('/fake/identity/try-again');
  fireEvent.click(await screen.findByRole('button', { name: 'Approve identity check' }));
  expect(await screen.findByText('No answer was saved. You can try again.')).toBeVisible();
  expect(writes).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'Approve identity check' }));
  expect(await screen.findByText('Identity check approved.')).toBeVisible();
  expect(writes).toBe(2);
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

it('reads back a signed contract after the reply is lost', async () => {
  let writes = 0;
  const contract = {
    returnUrl: '/onboarding',
    html: '<p>Demo agreement</p>',
    signerName: 'Alex Example',
  };
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path.endsWith('.get')) return { data: { ...contract, status: writes ? 'signed' : 'sent' } };
    writes++;
    throw new TypeError('lost sign reply');
  });
  open('/fake/sign/lost');
  fireEvent.change(await screen.findByLabelText(/^Your name\*$/), {
    target: { value: account.fullName },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Sign demo contract' }));
  expect(await screen.findByText('Demo contract signed.')).toBeVisible();
  expect(screen.getByText('Demo agreement')).toBeVisible();
  expect(writes).toBe(1);
});

it('hides details when the contract link becomes unavailable', async () => {
  network((path) =>
    path === 'auth.me'
      ? { data: { user: account } }
      : { status: 404, reason: 'not_found', code: 'NOT_FOUND' },
  );
  open('/fake/sign/unavailable');
  expect(await screen.findByText('This link is unavailable or has expired.')).toBeVisible();
  expect(screen.queryByText('Contract details')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Sign demo contract' })).toBeNull();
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
