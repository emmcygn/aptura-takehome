// @vitest-environment jsdom
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createMemoryHistory } from '@tanstack/react-router';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { CURRENT_PRIVACY_VERSION, CURRENT_TERMS_VERSION, Dialog, useToast } from '@aptura/ui';
import { describe, expect, it, vi } from 'vitest';
import { App, createAppRouter } from './router';
import { describeProblem } from './problems';
import { SITE } from './site';
import type { ApiScope } from './trpc';
import { safeReturnPath } from './return-path';
import { collectPages, definePage, strandPages } from './pages';
import { account, installLocks, network, requestId, wireReply, type Reply } from './test/network';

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

const home = '/home';
const homeTitle = 'Home';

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
      ['/applications', 'My applications', 'Applications'],
      ['/onboarding', 'Onboarding', 'Onboarding'],
      ['/profile', 'Profile', 'Profile'],
      ['/opportunities', 'Opportunities', 'Opportunities'],
      ['/assessments', 'My assessments', 'Assessments'],
      ['/home', 'Home', 'Home'],
      ['/projects', 'Projects', 'Projects and invites'],
    ] as const) {
      await act(() => router.navigate({ to: path }));
      const heading = await screen.findByRole('heading', { name: title, level: 1 });
      expect(document.title).toContain(title);
      const menu = screen.getByRole('navigation', { name: 'Main' });
      expect(within(menu).getByRole('link', { name: label })).toHaveAttribute(
        'aria-current',
        'page',
      );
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
              // The page makes its own requests, so only keep this one's reply.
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
        const key = 'aptura:expert:session-change';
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
    ['wrong_site', 403, 'This sign-in page is for expert accounts.'],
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

  it('sends an ops account with the right password to the ops app', async () => {
    network((path) =>
      path === 'auth.me'
        ? { data: { user: null } }
        : { reason: 'other_app_account', status: 403, link: 'https://ops.aptura.test/' },
    );
    open('/sign-in');
    await screen.findByLabelText(/^Email\*$/);
    submitSignIn();
    expect(
      await screen.findByText('This is an ops account. Sign in at the ops app.'),
    ).toBeVisible();
    expect(screen.getByRole('link', { name: 'Go to the ops app' })).toHaveAttribute(
      'href',
      'https://ops.aptura.test',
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
        await screen.findByText('This is an ops account. Sign in at the ops app.'),
      ).toBeVisible();
      expect(screen.queryByRole('link', { name: 'Go to the ops app' })).toBeNull();
    },
  );

  it('shows no app link for a wrong password', async () => {
    network((path) =>
      path === 'auth.me'
        ? { data: { user: null } }
        : { reason: 'invalid_credentials', status: 401, link: 'https://ops.aptura.test' },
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
  // More is a closed group here, so its heading carries the count.
  expect(await screen.findByRole('button', { name: 'More 3' })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'More 3' }));
  expect(await screen.findByRole('link', { name: 'Projects and invites 3' })).toBeVisible();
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
    const agree = screen.getByRole('checkbox', { name: /I agree to the Terms/ });
    if (!(agree as HTMLInputElement).checked) fireEvent.click(agree);
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
  }

  it('will not send the sign-up until the terms box is ticked, and links the notices', async () => {
    const fetch = network(() => ({ data: { user: null } }));
    open('/sign-up');
    await screen.findByLabelText(/^Full name\*$/);
    expect(screen.getAllByRole('link', { name: 'Terms' })[0]).toHaveAttribute(
      'href',
      '/legal/terms',
    );
    expect(screen.getAllByRole('link', { name: 'Privacy notice' })[0]).toHaveAttribute(
      'href',
      '/legal/privacy',
    );
    fireEvent.change(screen.getByLabelText(/^Full name\*$/), { target: { value: 'Alex' } });
    fireEvent.change(screen.getByLabelText(/^Email\*$/), {
      target: { value: 'alex@example.test' },
    });
    fireEvent.change(screen.getByLabelText(/^Password\*$/), {
      target: { value: 'long test password' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText(/Tick the box to agree to the Terms/)).toBeVisible();
    expect(screen.getByRole('checkbox', { name: /I agree to the Terms/ })).toBeInvalid();
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it('verifies a truncated sign-up reply without creating the account again', async () => {
    let signedIn = false;
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/auth.signUp')) {
        signedIn = true;
        return new Response('{"result":', {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-request-id': requestId },
        });
      }
      return Response.json({ result: { data: { user: signedIn ? account : null } } });
    });
    vi.stubGlobal('fetch', fetch);
    open('/sign-up');
    await screen.findByRole('button', { name: 'Create account' });
    submitSignUp();
    expect(await screen.findByRole('button', { name: account.fullName })).toBeVisible();
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/auth.signUp'))).toHaveLength(1);
  });

  it('checks password length, trims email and name, and opens the portal', async () => {
    let signedIn = false;
    const fetch = network((path, input) => {
      if (path === 'auth.signUp') {
        expect(input).toEqual({
          fullName: 'Alex Example',
          email: account.email,
          password: 'long test password',
          termsVersion: CURRENT_TERMS_VERSION,
          privacyVersion: CURRENT_PRIVACY_VERSION,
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
    expect(await screen.findByRole('heading', { name: homeTitle, level: 1 })).toBeVisible();
  });

  it.each([
    ['email_taken', 409, 'An account with this email already exists.'],
    ['request_too_large', 413, 'This request is too large.'],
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
    ['offline', 0, /we.ll check your session again automatically in about 3 minutes/i],
  ] as const)('shows a safe message for %s', async (reason, status, message) => {
    network((path) => {
      if (path === 'auth.me') return { data: { user: null } };
      if (status === 0) throw new TypeError('offline');
      return { reason, status, fields: ['email'] };
    });
    open('/sign-up');
    await screen.findByLabelText(/^Full name\*$/);
    submitSignUp();
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByText(/Private diagnostics/)).toBeNull();
  });
});

type FakeProviders = ApiScope['rpc']['fakeProviders'];
type IdentityView = Awaited<ReturnType<FakeProviders['identity']['get']['query']>>;
type SignView = Awaited<ReturnType<FakeProviders['esign']['get']['query']>>;
type IdentityInput = Parameters<FakeProviders['identity']['resolve']['mutate']>[0];
type SignInput = Parameters<FakeProviders['esign']['sign']['mutate']>[0];
const identityRef = 'fake-idv-3aadfb1c-cd2e-424d-9848-02db046c8de0';

/** Failing the identity check asks first. This answers that warning. */
async function confirmFail() {
  const warning = await screen.findByRole('alertdialog');
  fireEvent.click(within(warning).getByRole('button', { name: 'Fail check' }));
}
const contractRef = 'fake-env-597027fb-1a18-463e-af15-76bfda53137d';
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type SignAnswer = Awaited<ReturnType<FakeProviders['esign']['sign']['mutate']>>;

describe('fake providers', () => {
  const safe = '/onboarding';
  const returnUrl = location.origin + safe;
  it.each(['approved', 'rejected'] as const)('loads and saves identity %s', async (result) => {
    let status: 'pending' | 'approved' | 'rejected' = 'pending';
    network((path, input) => {
      if (path === 'auth.me') return { data: { user: account } };
      if (path === 'fakeProviders.identity.resolve') {
        expect(input).toEqual({
          ref: identityRef,
          outcome: result,
          answerId: expect.stringMatching(uuidV4),
        });
        expect(
          Object.values(localStorage).some((marker) =>
            marker.includes((input as IdentityInput).answerId),
          ),
        ).toBe(true);
        status = result;
      }
      return { data: { status, returnUrl } satisfies IdentityView };
    });
    const router = open(`/fake/identity/${identityRef}`);
    fireEvent.click(
      await screen.findByRole('button', {
        name: result === 'approved' ? 'Approve identity check' : 'Fail identity check',
      }),
    );
    if (result === 'rejected') await confirmFail();
    const resultMessage =
      result === 'approved' ? 'Identity check approved (demo).' : 'Identity check failed (demo).';
    expect(await screen.findByText(resultMessage)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Back to onboarding' })).toHaveAttribute('href', safe);
    await act(() => router.navigate({ to: safe }));
    await act(() => router.navigate({ to: `/fake/identity/${identityRef}` }));
    expect(await screen.findByText(resultMessage)).toBeVisible();
  });

  it.each(['signed', 'declined'] as const)(
    'displays the contract as text and saves %s',
    async (status) => {
      const fetch = network((path, input) => {
        if (path === 'auth.me') return { data: { user: account } };
        if (path === 'fakeProviders.esign.get')
          return {
            data: {
              status: 'sent',
              html: '<p>Demo terms</p><script>bad()</script><img src="https://example.test/leak">',
              signerName: 'Alex Example',
              returnUrl,
            } satisfies SignView,
          };
        if (path === 'fakeProviders.esign.status') return { data: { status: 'sent', returnUrl } };
        expect(path).toBe(
          status === 'signed' ? 'fakeProviders.esign.sign' : 'fakeProviders.esign.decline',
        );
        expect(input).toEqual({
          ref: contractRef,
          answerId: expect.stringMatching(uuidV4),
          ...(status === 'signed' ? { signature: 'alex example' } : {}),
        });
        return { data: { status, returnUrl } satisfies SignAnswer };
      });
      open(`/fake/sign/${contractRef}`);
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
      if (status === 'signed') fireEvent.click(button);
      else {
        // Decline asks first. Both clicks on its Confirm still send one answer.
        const confirm = await screen.findByRole('button', { name: 'Decline' });
        fireEvent.click(confirm);
        fireEvent.click(confirm);
      }
      expect(
        await screen.findByText(
          status === 'signed'
            ? 'Demo contract signed (demo only, not a real agreement).'
            : 'Demo contract declined (demo). To reopen it, contact us.',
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
        path === 'auth.me' ? { data: { user: account } } : { status: 404, reason: 'not_found' },
      );
      open('/fake/identity/unavailable');
      expect(await screen.findByText('This link is unavailable or has expired.')).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Approve identity check' })).toBeNull();
    },
  );

  it('uses the first saved answer after two people respond', async () => {
    network((path) => {
      if (path === 'auth.me') return { data: { user: account } };
      return {
        data: { status: path === 'fakeProviders.identity.get' ? 'pending' : 'rejected', returnUrl },
      };
    });
    open(`/fake/identity/${identityRef}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve identity check' }));
    expect(await screen.findByText('Identity check failed (demo).')).toBeVisible();
    expect(screen.getByText('A different answer was already saved.')).toBeVisible();
  });

  it('checks the saved result after a lost reply, blocking writes until it can check', async () => {
    let checked = true;
    let saved = false;
    const fetch = network((path) => {
      if (path === 'auth.me') return { data: { user: account } };
      if (path === 'fakeProviders.identity.resolve') {
        saved = true;
        checked = false;
        throw new TypeError('lost reply');
      }
      if (!checked || saved) expect(path).toBe('fakeProviders.identity.status');
      if (!checked) throw new TypeError('offline');
      return { data: { status: saved ? 'approved' : 'pending', returnUrl } };
    });
    open(`/fake/identity/${identityRef}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve identity check' }));
    await screen.findByRole('button', { name: 'Check status again' });
    expect(screen.queryByRole('button', { name: 'Approve identity check' })).toBeNull();
    checked = true;
    fireEvent.click(screen.getByRole('button', { name: 'Check status again' }));
    expect(await screen.findByText('Identity check approved (demo).')).toBeVisible();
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
  // Projects sits in More, a closed group while Home is open, so open it from the keyboard.
  within(dialog).getByRole('button', { name: 'More' }).focus();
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
  open(`/fake/sign/${contractRef}`);
  expect(
    await screen.findByText('Demo contract signed (demo only, not a real agreement).'),
  ).toBeVisible();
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
    if (path === 'fakeProviders.esign.get')
      return {
        data: {
          status: 'sent',
          returnUrl: `${location.origin}/onboarding`,
          html: '<p>Terms</p>',
          signerName: 'Alex Example',
        },
      };
    return { reason: 'signature_mismatch', status: 400 };
  });
  open(`/fake/sign/${contractRef}`);
  const signature = await screen.findByLabelText(/^Your name\*$/);
  fireEvent.change(signature, { target: { value: 'Alex Example' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign demo contract' }));
  await waitFor(() => expect(signature).toHaveAttribute('aria-invalid', 'true'));
  expect(signature).toHaveFocus();
  expect(screen.getByText(`Request ID: ${requestId}`)).toBeVisible();
});

it.each(['never', 'before retry', 'after retry'] as const)(
  'recovers after reload while status is held and the first identity request arrives %s',
  async (arrival) => {
    const ref = 'fake-idv-0f6c5c31-763f-422e-b57a-b1d605641e26';
    const url = `/fake/identity/${ref}`;
    const returnUrl = `${location.origin}/onboarding`;
    const writes: IdentityInput[] = [];
    let saved: IdentityView['status'] = 'pending';
    const late = deferred<void>();
    const heldStatus = deferred();
    let reads = 0;
    const apply = ({ outcome }: IdentityInput) => {
      if (saved === 'pending') saved = outcome;
      return { data: { status: saved, returnUrl } satisfies IdentityView };
    };
    network((path, input) => {
      if (path === 'auth.me') return { data: { user: account } };
      if (path === 'fakeProviders.identity.status' && ++reads === 2) return heldStatus.promise;
      if (path === 'fakeProviders.identity.get' || path === 'fakeProviders.identity.status')
        return { data: { status: saved, returnUrl } satisfies IdentityView };
      expect(path).toBe('fakeProviders.identity.resolve');
      const choice = input as IdentityInput;
      writes.push(choice);
      if (writes.length === 1) {
        if (arrival !== 'never') void late.promise.then(() => apply(choice));
        throw new TypeError('request delayed past the lost reply');
      }
      return apply(choice);
    });
    const tab = () =>
      render(<App router={createAppRouter(createMemoryHistory({ initialEntries: [url] }))} />);
    const first = tab();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve identity check' }));
    await waitFor(() => expect(reads).toBe(2));
    first.unmount();
    tab();
    const retry = await screen.findByRole('button', { name: 'Try again' });
    if (arrival === 'before retry') await act(async () => late.resolve());
    fireEvent.click(retry);
    expect(await screen.findByText('Identity check approved (demo).')).toBeVisible();
    await act(async () => {
      heldStatus.resolve({ data: { status: 'pending', returnUrl } satisfies IdentityView });
      late.resolve();
    });
    expect(writes).toEqual([
      { ref, answerId: expect.stringMatching(uuidV4), outcome: 'approved' },
      writes[0],
    ]);
    expect(saved).toBe('approved');
    expect(Object.keys(localStorage).filter((key) => key.includes(':fake-answer:'))).toHaveLength(
      0,
    );
  },
);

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
    returnUrl: `${location.origin}/onboarding`,
    html: '<p>Demo agreement</p>',
    signerName: 'Alex Example',
  };
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'fakeProviders.esign.get')
      return { data: { ...contract, status: 'sent' } satisfies SignView };
    if (path === 'fakeProviders.esign.status')
      return {
        data: {
          status: writes ? 'signed' : 'sent',
          returnUrl: contract.returnUrl,
        } satisfies SignAnswer,
      };
    expect(path).toBe('fakeProviders.esign.sign');
    writes++;
    throw new TypeError('lost sign reply');
  });
  open(`/fake/sign/${contractRef}`);
  fireEvent.change(await screen.findByLabelText(/^Your name\*$/), {
    target: { value: account.fullName },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Sign demo contract' }));
  expect(
    await screen.findByText('Demo contract signed (demo only, not a real agreement).'),
  ).toBeVisible();
  expect(screen.getByText('Demo agreement')).toBeVisible();
  expect(writes).toBe(1);
});

it('hides details when the contract link becomes unavailable', async () => {
  network((path) =>
    path === 'auth.me' ? { data: { user: account } } : { status: 404, reason: 'not_found' },
  );
  open('/fake/sign/unavailable');
  expect(await screen.findByText('This link is unavailable or has expired.')).toBeVisible();
  expect(screen.queryByText('Placeholder agreement (demo)')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Sign demo contract' })).toBeNull();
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
    expect(screen.queryByRole('navigation')).toBeNull();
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
  expect(screen.queryByRole('navigation')).toBeNull();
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
  expect(screen.queryByRole('navigation')).toBeNull();
  connected = true;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('heading', { name: homeTitle, level: 1 })).toBeVisible();
});

it.each([
  '/assessments/start/step/step-1',
  '/assessments/start/project/project-1/test-1?consentKind=offer&consentId=ba8a4ae0-ab77-45ae-81a0-c238c5fb11af',
])('opens the discovered contracted page %s after signing in', async (target) => {
  let user: typeof account | null = null;
  const fetch = network((path) => {
    if (path === 'auth.signIn') user = account;
    return { data: { user } };
  });
  const router = open(target);
  await screen.findByLabelText(/^Email\*$/);
  submitSignIn();
  await screen.findByText(/assessments? (is|are) unavailable/i);
  expect(router.state.location.href).toBe(target);
  expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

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
  expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/auth.me'))).toHaveLength(2);
});

it('starts and cancels requests without AbortSignal.any', async () => {
  const { createApi } = await import('./trpc');
  const original = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
  Object.defineProperty(AbortSignal, 'any', { configurable: true, value: undefined });
  try {
    const fetch = network(() => ({ data: { user: account } }));
    open('/projects');
    expect(await screen.findByRole('button', { name: account.fullName })).toBeVisible();
    // The page may load more than the account (the to-do list), so count only auth.me.
    const meCalls = () => fetch.mock.calls.filter(([url]) => String(url).includes('auth.me'));
    expect(meCalls()).toHaveLength(1);
    const controller = new AbortController();
    controller.abort();
    await expect(
      createApi().auth.me.query(undefined, { signal: controller.signal }),
    ).rejects.toThrow();
    expect(meCalls()).toHaveLength(1);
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

it.each([
  [
    '?consentKind=invitation&consentId=ba8a4ae0-ab77-45ae-81a0-c238c5fb11af&debug=private',
    '?consentKind=invitation&consentId=ba8a4ae0-ab77-45ae-81a0-c238c5fb11af',
  ],
  ['?consentKind=offer&consentKind=offer&consentId=ba8a4ae0-ab77-45ae-81a0-c238c5fb11af', ''],
  ['?consentKind=invalid&consentId=bad', ''],
])('keeps only valid project assessment consent (%s)', async (search, expected) => {
  const fetch = network(() => ({ data: { user: account } }));
  const router = open('/assessments/start/project/project-1/test-1' + search);
  await screen.findByText(
    expected ? /assessment is unavailable/i : /assessment link is incomplete/i,
  );
  expect(router.state.location.searchStr).toBe(expected);
  expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
});

it('keeps the typed signature while status is unresolved and refreshes without resending', async () => {
  let status: SignView['status'] = 'sent';
  let writes = 0;
  let reads = 0;
  const refresh = deferred();
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'fakeProviders.esign.get') {
      reads++;
      if (reads === 4) return refresh.promise;
      return {
        data: {
          status,
          returnUrl: `${location.origin}/onboarding`,
          html: '<p>Demo agreement</p>',
          signerName: account.fullName,
        },
      };
    }
    if (path === 'fakeProviders.esign.status') {
      reads++;
      if (reads === 4) return refresh.promise;
      return { data: { status, returnUrl: `${location.origin}/onboarding` } satisfies SignAnswer };
    }
    expect(path).toBe('fakeProviders.esign.sign');
    writes++;
    throw new TypeError('lost reply');
  });
  open(`/fake/sign/${contractRef}`);
  fireEvent.change(await screen.findByLabelText(/^Your name\*$/), {
    target: { value: account.fullName },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Sign demo contract' }));
  const check = await screen.findByRole('button', { name: 'Check status again' });
  const field = screen.getByLabelText<HTMLInputElement>(/^Your name\*$/);
  expect(field).toHaveValue(account.fullName);
  const form = field.form;
  if (!form) throw new Error('Missing contract form');
  const sign = screen.getByRole('button', { name: 'Sign demo contract' });
  expect(reads).toBe(3);
  status = 'signed';
  fireEvent.click(check);
  await screen.findByText('Checking whether your answer was saved…');
  expect(screen.getByRole('button', { name: 'Sign demo contract' })).toBe(sign);
  expect(sign).toHaveAttribute('aria-disabled', 'true');
  fireEvent.submit(form);
  expect(writes).toBe(1);
  await act(async () =>
    refresh.resolve({ data: { status, returnUrl: location.origin + '/onboarding' } }),
  );
  expect(
    await screen.findByText('Demo contract signed (demo only, not a real agreement).'),
  ).toBeVisible();
  expect(writes).toBe(1);
});

it.each([
  'reload before save',
  'reload after save',
  'first request arrives before retry',
  'first request arrives after retry',
  'another tab',
  'another account',
] as const)('recovers a signing choice for %s', async (scenario) => {
  const ref = 'fake-env-0f6c5c31-763f-422e-b57a-b1d605641e26';
  const url = `/fake/sign/${ref}`;
  const returnUrl = `${location.origin}/onboarding`;
  const details: SignView = {
    status: 'sent',
    returnUrl,
    html: '<p>Demo agreement</p>',
    signerName: account.fullName,
  };
  const writes: SignInput[] = [];
  let saved: SignView['status'] = 'sent';
  let user = account;
  let refuse = false;
  const heldStatus = deferred();
  let statusReads = 0;
  const late = deferred<void>();
  const firstArrival = late.promise.then(() => {
    if (saved === 'sent') saved = 'signed';
  });
  network((path, input) => {
    if (path === 'auth.me') return { data: { user } };
    if (user !== account) return { status: 404, reason: 'not_found' };
    if (path === 'fakeProviders.esign.get') return { data: { ...details, status: saved } };
    if (path === 'fakeProviders.esign.status') {
      if (++statusReads === 2 && scenario === 'reload after save') return heldStatus.promise;
      return { data: { status: saved, returnUrl } };
    }
    expect(path).toBe('fakeProviders.esign.sign');
    const sign = input as SignInput;
    writes.push(sign);
    if (writes.length === 1) {
      if (scenario === 'reload after save') saved = 'signed';
      throw new TypeError('lost sign reply');
    }
    if (
      saved === 'sent' &&
      sign.signature.trim().toLowerCase() !== details.signerName.toLowerCase()
    )
      return { status: 400, reason: 'signature_mismatch' };
    if (refuse) return { status: 429, reason: 'rate_limited' };
    saved = 'signed';
    return { data: { status: saved, returnUrl } };
  });
  const tab = () =>
    render(<App router={createAppRouter(createMemoryHistory({ initialEntries: [url] }))} />);
  const original = tab();
  const first = within(original.container);
  const signature = account.fullName.toUpperCase();
  fireEvent.change(await first.findByLabelText(/^Your name\*$/), { target: { value: signature } });
  fireEvent.click(first.getByRole('button', { name: 'Sign demo contract' }));
  if (scenario === 'reload after save') {
    await waitFor(() => expect(statusReads).toBe(2));
    expect(saved).toBe('signed');
  } else {
    await first.findByRole('button', { name: 'Check status again' });
  }
  const marker = Object.entries(localStorage).find(([key]) => key.includes(':fake-answer:'));
  if (scenario !== 'another tab') original.unmount();
  if (scenario === 'another account') {
    user = { ...account, id: '22000000-0000-4000-8000-000000000003' };
  }
  const reloaded = within(tab().container);
  if (!marker) throw new Error('Missing signing attempt');
  if (scenario === 'reload after save') {
    expect(
      await reloaded.findByText('Demo contract signed (demo only, not a real agreement).'),
    ).toBeVisible();
    expect(reloaded.queryByRole('button', { name: 'Sign demo contract' })).toBeNull();
    expect(writes).toHaveLength(1);
    expect(localStorage.getItem(marker[0])).toBeNull();
    heldStatus.resolve({ data: { status: 'signed', returnUrl } });
    return;
  }
  if (scenario === 'another account') {
    expect(await reloaded.findByText('This link is unavailable or has expired.')).toBeVisible();
    expect(reloaded.queryByRole('button', { name: 'Sign demo contract' })).toBeNull();
    expect(localStorage.getItem(marker[0])).toBe(marker[1]);
    expect(writes).toHaveLength(1);
    return;
  }

  const field = await reloaded.findByLabelText(/^Your name\*$/);
  expect(field).toHaveValue('');
  expect(field).toHaveAccessibleDescription(`Type your name as shown: ${details.signerName}`);
  expect(reloaded.queryByRole('button', { name: 'Decline demo contract' })).toBeNull();
  expect(reloaded.getByText(/you can’t switch to a different answer now/i)).toBeVisible();
  // Review comment: 'what is this "No answer was saved when we checked"?' (/fake/sign/:ref).
  expect(reloaded.getByText('We haven’t received your answer yet.')).toBeVisible();
  expect(reloaded.queryByText(/No answer was saved when we checked/)).toBeNull();
  expect(Object.values(localStorage).join()).not.toContain(signature);
  expect(Object.values(sessionStorage).join()).not.toContain(signature);

  if (scenario === 'reload before save') {
    fireEvent.change(field, { target: { value: 'Wrong Name' } });
    fireEvent.click(reloaded.getByRole('button', { name: 'Sign demo contract' }));
    await waitFor(() => expect(field).toHaveAttribute('aria-invalid', 'true'));
    expect(writes).toHaveLength(2);
    expect(reloaded.queryByRole('button', { name: 'Decline demo contract' })).toBeNull();
    refuse = true;
    fireEvent.change(field, { target: { value: signature } });
    fireEvent.click(reloaded.getByRole('button', { name: 'Sign demo contract' }));
    expect(await reloaded.findByText(/too many attempts/i)).toBeVisible();
    refuse = false;
  }
  if (scenario === 'first request arrives before retry') {
    late.resolve();
    await firstArrival;
  }
  fireEvent.change(field, { target: { value: `  ${signature}  ` } });
  fireEvent.click(reloaded.getByRole('button', { name: 'Sign demo contract' }));
  expect(
    await reloaded.findByText('Demo contract signed (demo only, not a real agreement).'),
  ).toBeVisible();
  expect(reloaded.queryByLabelText(/^Your name\*$/)).toBeNull();
  expect(writes).toHaveLength(scenario === 'reload before save' ? 4 : 2);
  expect(writes[0]).toEqual({ ref, answerId: expect.stringMatching(uuidV4), signature });
  expect(writes.map(({ answerId }) => answerId)).toEqual(writes.map(() => writes[0]?.answerId));
  expect(writes.at(-1)?.signature).toBe(signature);
  if (scenario === 'first request arrives after retry') {
    late.resolve();
    await firstArrival;
    expect(saved).toBe('signed');
    expect(localStorage.getItem(marker[0])).toBeNull();
  }
});

it('never offers a previous account’s retry and preserves that account’s marker', async () => {
  let user = account;
  const other = {
    ...account,
    id: '22000000-0000-4000-8000-000000000003',
    fullName: 'Other Expert',
  };
  const url = '/fake/identity/fake-idv-da72c5ab-8da3-445c-b31a-3ab60a58aea0';
  const pending = {
    status: 'pending',
    returnUrl: location.origin + '/onboarding',
  } satisfies IdentityView;
  const writes = vi.fn(() => {
    throw new TypeError('lost identity reply');
  });
  const fetch = network((path) => {
    if (path === 'auth.me') return { data: { user } };
    if (user === other) return { status: 404, reason: 'not_found' };
    if (path === 'fakeProviders.identity.resolve') return writes();
    return { data: pending };
  });
  open(url);
  fireEvent.click(await screen.findByRole('button', { name: 'Fail identity check' }));
  await confirmFail();
  await screen.findByRole('button', { name: 'Try again' });
  const marker = Object.entries(localStorage).find(([key]) => key.includes(':fake-answer:'));
  if (!marker) throw new Error('Expected a pending answer marker');
  user = other;
  fireEvent(window, new Event('focus'));
  expect(await screen.findByText('This link is unavailable or has expired.')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(localStorage.getItem(marker[0])).toBe(marker[1]);
  expect(writes).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls.filter(([request]) => String(request).endsWith('/auth.me'))).toHaveLength(
    2,
  );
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
  ['expert_erased', 'Your personal data has been erased. This action is unavailable.', true],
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
      if (path !== 'files.confirmUpload') return new Promise<Reply>(() => undefined);
      // Only the request the user makes fails. An automatic request that keeps
      // failing would reload the page without limit (a known limit).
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

it('withholds answers in a second app instance while an earlier answer may still save', async () => {
  let writes = 0;
  let saved = false;
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'fakeProviders.identity.get' || path === 'fakeProviders.identity.status') {
      return {
        data: {
          status: saved ? 'approved' : 'pending',
          returnUrl: location.origin + '/onboarding',
        },
      };
    }
    writes++;
    throw new TypeError('lost reply');
  });
  open(`/fake/identity/${identityRef}`);
  fireEvent.click(await screen.findByRole('button', { name: 'Approve identity check' }));
  await screen.findByRole('button', { name: 'Check status again' });
  const second = render(
    <App
      router={createAppRouter(
        createMemoryHistory({
          initialEntries: [`/fake/identity/${identityRef}`],
        }),
      )}
    />,
  );
  await waitFor(() =>
    expect(
      within(second.container).getByRole('button', { name: 'Check status again' }),
    ).toBeVisible(),
  );
  expect(screen.queryByRole('button', { name: 'Approve identity check' })).toBeNull();
  saved = true;
  fireEvent.click(within(second.container).getByRole('button', { name: 'Check status again' }));
  await screen.findByText('Identity check approved (demo).');
  expect(writes).toBe(1);
});

it('hides the signature and preserves an uncertain marker when recovery confirms a 404', async () => {
  let missing = false;
  let attemptedMarker: [string, string] | undefined;
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'fakeProviders.esign.status') {
      if (!missing) return { data: { status: 'sent', returnUrl: location.origin + '/onboarding' } };
      return { status: 404, reason: 'not_found' };
    }
    if (path === 'fakeProviders.esign.get') {
      return missing
        ? { status: 404, reason: 'not_found' }
        : {
            data: {
              status: 'sent',
              html: '<p>Terms</p>',
              signerName: account.fullName,
              returnUrl: location.origin + '/onboarding',
            },
          };
    }
    expect(path).toBe('fakeProviders.esign.sign');
    attemptedMarker = Object.entries(localStorage).find(([key]) => key.includes(':fake-answer:'));
    missing = true;
    throw new TypeError('lost reply');
  });
  open(`/fake/sign/${contractRef}`);
  fireEvent.change(await screen.findByLabelText(/^Your name\*$/), {
    target: { value: account.fullName },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Sign demo contract' }));
  await screen.findByText('This link is unavailable or has expired.');
  expect(screen.queryByLabelText('Name you entered')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Check status again' })).toBeNull();
  if (!attemptedMarker) throw new Error('Missing signing attempt');
  expect(localStorage.getItem(attemptedMarker[0])).toBe(attemptedMarker[1]);
});

it('keeps the signing choice after an unconfirmed 404 from the edge', async () => {
  const returnUrl = location.origin + '/onboarding';
  const writes: SignInput[] = [];
  const fetch = network((path, input) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'fakeProviders.esign.get')
      return {
        data: { status: 'sent', returnUrl, html: '<p>Terms</p>', signerName: account.fullName },
      };
    if (path === 'fakeProviders.esign.status') return { data: { status: 'sent', returnUrl } };
    expect(path).toBe('fakeProviders.esign.sign');
    writes.push(input as SignInput);
    return { data: { status: 'signed', returnUrl } };
  });
  const request = fetch.getMockImplementation();
  if (!request) throw new Error('Missing test transport');
  fetch.mockImplementation(async (url, init) => {
    if (String(url).endsWith('esign.sign') && writes.length === 0) {
      writes.push(JSON.parse(String(init?.body)) as SignInput);
      return new Response('Unavailable', { status: 404 });
    }
    return request(url, init);
  });
  open(`/fake/sign/${contractRef}`);
  fireEvent.change(await screen.findByLabelText(/^Your name\*$/), {
    target: { value: account.fullName },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Sign demo contract' }));
  await screen.findByRole('button', { name: 'Check status again' });
  expect(screen.queryByRole('button', { name: 'Decline demo contract' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Sign demo contract' }));
  expect(
    await screen.findByText('Demo contract signed (demo only, not a real agreement).'),
  ).toBeVisible();
  expect(writes).toEqual([writes[0], writes[0]]);
});

it('clears the marker and draft on a confirmed mutation 404 even if status is offline', async () => {
  const ref = 'fake-env-4ff65e77-860c-4744-b3e3-b613f9959306';
  const details: SignView = {
    status: 'sent',
    html: '<p>Terms</p>',
    signerName: account.fullName,
    returnUrl: location.origin + '/onboarding',
  };
  let missing = false;
  const fetch = network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'fakeProviders.esign.get') return { data: details };
    if (path === 'fakeProviders.esign.status') {
      if (missing) throw new TypeError('offline');
      return { data: { status: 'sent', returnUrl: details.returnUrl } };
    }
    expect(path).toBe('fakeProviders.esign.sign');
    missing = true;
    return { status: 404, reason: 'not_found' };
  });
  open(`/fake/sign/${ref}`);
  fireEvent.change(await screen.findByLabelText(/^Your name\*$/), {
    target: { value: account.fullName },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Sign demo contract' }));
  await screen.findByText('This link is unavailable or has expired.');
  expect(screen.queryByLabelText('Name you entered')).toBeNull();
  expect(screen.queryByRole('button', { name: /again/i })).toBeNull();
  expect(Object.keys(localStorage).filter((key) => key.includes(':fake-answer:'))).toHaveLength(0);
  expect(
    fetch.mock.calls.filter(([url]) =>
      new URL(String(url), location.origin).pathname.endsWith('esign.status'),
    ),
  ).toHaveLength(1);
});

it('blocks a second tab that still shows an answer when the first tab starts saving', async () => {
  const pending: IdentityView = { status: 'pending', returnUrl: location.origin + '/onboarding' };
  let status = pending;
  const write = vi.fn(() => {
    throw new TypeError('lost reply');
  });
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'fakeProviders.identity.get' || path === 'fakeProviders.identity.status')
      return { data: status };
    expect(path).toBe('fakeProviders.identity.resolve');
    return write();
  });
  const tab = () =>
    render(
      <App
        router={createAppRouter(
          createMemoryHistory({
            initialEntries: [`/fake/identity/${identityRef}`],
          }),
        )}
      />,
    );
  const first = within(tab().container);
  const second = within(tab().container);
  const firstAnswer = await first.findByRole('button', { name: 'Approve identity check' });
  const secondAnswer = await second.findByRole('button', { name: 'Fail identity check' });
  fireEvent.click(firstAnswer);
  await first.findByRole('button', { name: 'Check status again' });
  // JSDOM shares storage here and does not dispatch a cross-window storage event.
  fireEvent.click(secondAnswer);
  await confirmFail();
  await second.findByRole('button', { name: 'Check status again' });
  expect(second.getByText('Answer to retry: Approve identity check')).toBeVisible();
  expect(second.queryByRole('button', { name: 'Fail identity check' })).toBeNull();
  status = { ...pending, status: 'approved' };
  fireEvent.click(second.getByRole('button', { name: 'Check status again' }));
  expect(await second.findByText('Identity check approved (demo).')).toBeVisible();
  expect(second.getByText('A different answer was already saved.')).toBeVisible();
  expect(write).toHaveBeenCalledTimes(1);
});

it.each(['sign-in', 'sign-up'] as const)(
  'keeps the %s form focused and submits it during a passive check',
  async (mode) => {
    const user = userEvent.setup();
    let signedIn = false;
    let started = false;
    const verification = deferred();
    const secondCheck = deferred();
    let checks = 0;
    const fetch = network((path, input) => {
      if (path !== 'auth.me') {
        expect(path).toBe(mode === 'sign-in' ? 'auth.signIn' : 'auth.signUp');
        expect(input).toEqual({
          email: account.email,
          password: 'demo password',
          ...(mode === 'sign-up'
            ? {
                fullName: account.fullName,
                termsVersion: CURRENT_TERMS_VERSION,
                privacyVersion: CURRENT_PRIVACY_VERSION,
              }
            : {}),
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
    open('/' + mode);
    const email = await screen.findByLabelText<HTMLInputElement>(/^Email\*$/);
    const password = screen.getByLabelText<HTMLInputElement>(/^Password\*$/);
    if (mode === 'sign-up') {
      await user.type(screen.getByLabelText(/^Full name\*$/), account.fullName);
    }
    if (mode === 'sign-up') await user.click(screen.getByRole('checkbox', { name: /I agree/ }));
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
  },
);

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
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  fireEvent.click(retry);
  await waitFor(() => expect(confirming).toBe(true));
  expect(localStorage.getItem(key)).toBe(stamp);
  expect(screen.queryByRole('navigation')).toBeNull();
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
    network((path) => {
      // The page makes its own requests. Only session checks count here.
      if (path !== 'auth.me') return new Promise<Reply>(() => undefined);
      checks++;
      if (checks === 3) return held.promise;
      if (checks === 2 || (checks === 4 && scenario === 'second failure')) return failure;
      return { data: { user: account } };
    });
    const session = open(home).options.context.session;
    const navigation = await screen.findByRole('navigation');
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
    expect(screen.getByRole('navigation')).toBe(navigation);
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
    const navigation = await screen.findByRole('navigation');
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

it.each([
  { saving: false, contended: false, beforePost: false },
  { saving: true, contended: false, beforePost: false },
  { saving: true, contended: true, beforePost: false },
  { saving: true, contended: false, beforePost: true },
])(
  'preserves the contract through a same-account check (saving: $saving, contention: $contended, before POST: $beforePost)',
  async ({ saving, contended, beforePost }) => {
    const verification = deferred();
    const answer = deferred();
    let reads = 0;
    const details = {
      status: 'sent',
      returnUrl: location.origin + '/onboarding',
      html: '<p>Terms</p>',
      signerName: 'Alex Example',
    };
    let checking = false;
    let signed = false;
    const fetch = network((path) => {
      if (path === 'auth.me') return checking ? verification.promise : { data: { user: account } };
      if (path === 'fakeProviders.esign.sign') {
        return answer.promise.then((reply) => {
          signed = true;
          return reply;
        });
      }
      reads++;
      return { data: { ...details, status: signed ? 'signed' : 'sent' } };
    });
    open(`/fake/sign/${contractRef}`);
    const signature = await screen.findByLabelText<HTMLInputElement>(/^Your name\*$/);
    fireEvent.change(signature, { target: { value: details.signerName } });
    signature.focus();
    signature.setSelectionRange(3, 3);
    let signal: AbortSignal | null | undefined;
    if (saving) fireEvent.click(screen.getByRole('button', { name: 'Sign demo contract' }));
    if (saving && !beforePost) {
      const posted = () =>
        fetch.mock.calls.find(([url]) => String(url).endsWith('/fakeProviders.esign.sign'));
      await waitFor(() => expect(posted()).toBeDefined());
      signal = posted()?.[1]?.signal;
      expect(signal?.aborted).toBe(false);
    }
    const held = deferred<void>();
    const acquired = deferred<void>();
    const lock = contended
      ? navigator.locks.request(`aptura:${SITE}:session-change`, async () => {
          acquired.resolve();
          await held.promise;
        })
      : undefined;
    if (lock) await acquired.promise;
    try {
      checking = true;
      await act(async () => window.dispatchEvent(new Event('focus')));
      expect(signature).toBeVisible();
      expect(signature).toHaveFocus();
      if (saving) {
        if (beforePost)
          expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
        else expect(signal?.aborted).toBe(false);
        await act(async () =>
          answer.resolve({
            data: { status: 'signed', returnUrl: location.origin + '/onboarding' },
          }),
        );
        expect(screen.getByRole('navigation')).toBeVisible();
        expect(
          screen.queryByText('Demo contract signed (demo only, not a real agreement).'),
        ).toBeNull();
      }
    } finally {
      held.resolve();
      await lock;
    }
    await act(async () => verification.resolve({ data: { user: account } }));
    if (saving) {
      expect(
        await screen.findByText('Demo contract signed (demo only, not a real agreement).'),
      ).toBeVisible();
    } else {
      expect(reads).toBe(1);
      expect(screen.getByLabelText(/^Your name\*$/)).toBe(signature);
      expect(signature).toHaveValue(details.signerName);
      expect(signature).toHaveFocus();
      expect(signature.selectionStart).toBe(3);
    }
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(
      saving ? 1 : 0,
    );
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
    const navigation = screen.getByRole('navigation');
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
      expect(screen.getByRole('navigation')).toBe(navigation);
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
    const navigation = await screen.findByRole('navigation');
    fireEvent(window, new Event('focus'));
    const meCalls = () =>
      fetch.mock.calls.filter(([request]) => String(request).includes('auth.me'));
    await waitFor(() => expect(meCalls()).toHaveLength(2));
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
    const fetch = network((path) => {
      // The page sends its own requests, in any order. Only fail the session checks.
      if (!failing || path !== 'auth.me') return { data: { user: account } };
      if (failure === 'offline') throw new TypeError('offline');
      return failure === '503' ? { status: 503, reason: 'database_unavailable' } : hung.promise;
    });
    const checks = () => fetch.mock.calls.filter(([url]) => String(url).includes('/auth.me'));
    const session = open(home).options.context.session;
    const navigation = await screen.findByRole('navigation');
    const control = screen.getByRole('button', { name: account.fullName });
    control.focus();
    failing = true;
    for (let attempt = 1; attempt <= 2; attempt++) {
      await act(async () => {
        const check = session.check();
        await waitFor(() => expect(checks()).toHaveLength(attempt + 1));
        if (failure === 'timeout') {
          const signal = checks()[attempt]?.[1]?.signal;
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
    expect(screen.getByRole('navigation')).toBe(navigation);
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
  expect(screen.queryByRole('navigation')).toBeNull();
  await act(async () => pending.resolve({ data: { user: account } }));
  expect(screen.getByRole('button', { name: 'Finish signing out' })).toBe(button);
  expect(button).toHaveFocus();
  expect(screen.queryByText('Checking whether you’re signed out…')).toBeNull();
});

function onAnswerReservation(notify: () => void) {
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    setItem.call(this, key, value);
    if (key.includes(':fake-answer:')) notify();
  });
}

it('releases an answer marker when session verification fails before dispatch', async () => {
  const verification = deferred();
  let checking = false;
  let writes = 0;
  const details = {
    status: 'sent',
    returnUrl: location.origin + '/onboarding',
    html: '<p>Terms</p>',
    signerName: account.fullName,
  };
  const fetch = network((path) => {
    if (path === 'auth.me') return checking ? verification.promise : { data: { user: account } };
    if (path === 'fakeProviders.esign.get') return { data: details };
    if (path === 'fakeProviders.esign.status')
      return { data: { status: 'sent', returnUrl: details.returnUrl } };
    expect(path).toBe('fakeProviders.esign.sign');
    writes++;
    return { data: { status: 'signed', returnUrl: location.origin + '/onboarding' } };
  });
  open(`/fake/sign/${contractRef}`);
  const signature = await screen.findByLabelText<HTMLInputElement>(/^Your name\*$/);
  fireEvent.change(signature, { target: { value: details.signerName } });
  onAnswerReservation(() => {
    if (checking) return;
    checking = true;
    fireEvent(window, new Event('focus'));
  });
  fireEvent.click(screen.getByRole('button', { name: 'Sign demo contract' }));
  await waitFor(() =>
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/auth.me'))).toHaveLength(2),
  );
  expect(Object.keys(localStorage).filter((key) => key.includes(':fake-answer:'))).toHaveLength(1);
  expect(writes).toBe(0);
  await act(async () => verification.resolve({ status: 503, reason: 'database_unavailable' }));
  await waitFor(() =>
    expect(Object.keys(localStorage).filter((key) => key.includes(':fake-answer:'))).toHaveLength(
      0,
    ),
  );
  expect(writes).toBe(0);
  expect(screen.getByLabelText(/^Your name\*$/)).toBe(signature);
  expect(signature).toHaveValue(details.signerName);
  vi.mocked(Storage.prototype.setItem).mockRestore();
  checking = false;
  fireEvent(window, new Event('focus'));
  await waitFor(() =>
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/auth.me'))).toHaveLength(3),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Sign demo contract' }));
  expect(
    await screen.findByText('Demo contract signed (demo only, not a real agreement).'),
  ).toBeVisible();
  expect(writes).toBe(1);
});

it.each(['lock', 'storage', 'post-save read', 'newer marker'] as const)(
  'recovers an undispatched reservation after %s',
  async (failure) => {
    const returnUrl = location.origin + '/onboarding';
    const details = {
      status: 'sent',
      returnUrl,
      html: '<p>Terms</p>',
      signerName: account.fullName,
    };
    const verification = deferred();
    let checking = false;
    let recovering = false;
    let writes = 0;
    const statusMarkers: (string | null)[] = [];
    const fetch = network((path) => {
      if (path === 'auth.me') return checking ? verification.promise : { data: { user: account } };
      if (path === 'fakeProviders.esign.get') return { data: details };
      if (path === 'fakeProviders.esign.status') {
        const slot = Object.keys(localStorage).find((key) => key.includes(':fake-answer:'));
        if (recovering) statusMarkers.push(slot ? localStorage.getItem(slot) : null);
        return { data: { status: 'sent', returnUrl } };
      }
      expect(path).toBe('fakeProviders.esign.decline');
      writes++;
      return { data: { status: 'declined', returnUrl } };
    });
    open(`/fake/sign/${contractRef}`);
    const field = await screen.findByLabelText(/^Your name\*$/);
    fireEvent.change(field, { target: { value: account.fullName } });
    if (failure === 'post-save read') {
      const get = Storage.prototype.getItem;
      let failed = false;
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
        const value = get.call(this, key);
        if (!failed && value !== null && key.includes(':fake-answer:')) {
          failed = true;
          throw new DOMException('Storage temporarily unavailable', 'SecurityError');
        }
        return value;
      });
    } else {
      onAnswerReservation(() => {
        checking = true;
        fireEvent(window, new Event('focus'));
      });
    }

    fireEvent.click(screen.getByRole('button', { name: 'Sign demo contract' }));
    if (failure !== 'post-save read') {
      await waitFor(() =>
        expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/auth.me'))).toHaveLength(
          2,
        ),
      );
    }
    const slot = Object.keys(localStorage).find((key) => key.includes(':fake-answer:'));
    if (checking && !slot) throw new Error('Missing reservation before dispatch');
    if (failure === 'lock' || failure === 'newer marker') {
      vi.spyOn(navigator.locks, 'request').mockRejectedValueOnce(new Error('Lock unavailable'));
    }
    if (failure === 'storage') {
      vi.spyOn(Storage.prototype, 'removeItem').mockImplementationOnce(() => {
        throw new DOMException('Storage temporarily unavailable', 'SecurityError');
      });
    }
    if (checking) {
      vi.mocked(Storage.prototype.setItem).mockRestore();
      checking = false;
      await act(async () => verification.resolve({ status: 503, reason: 'database_unavailable' }));
    }

    if (failure !== 'post-save read') {
      fireEvent(window, new Event('online'));
      await act(async () => {
        await waitFor(() =>
          expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/auth.me'))).toHaveLength(
            3,
          ),
        );
      });
    }

    if (failure === 'newer marker') {
      const check = await screen.findByRole('button', { name: 'Check status again' });
      if (!slot) throw new Error('Missing reservation');
      const current = localStorage.getItem(slot);
      if (!current) throw new Error('Missing reservation');
      const { owner } = JSON.parse(current) as { owner: string };
      const newer = JSON.stringify({
        owner,
        answerId: crypto.randomUUID(),
        outcome: 'declined',
        retried: false,
      });
      const key = slot;
      await navigator.locks.request(key, () => localStorage.setItem(key, newer));
      recovering = true;
      fireEvent.click(check);
      expect(await screen.findByRole('button', { name: 'Try again' })).toBeVisible();
      expect(localStorage.getItem(slot)).toBe(newer);
      expect(statusMarkers).toEqual([newer]);
      expect(writes).toBe(0);
      return;
    }

    if (failure === 'post-save read') {
      // Recovery may complete immediately if storage is readable again.
      await waitFor(() =>
        expect(Object.keys(localStorage).filter((key) => key.includes(':fake-answer:'))).toEqual(
          [],
        ),
      );
    } else {
      const check = await screen.findByRole('button', { name: 'Check status again' });
      expect(statusMarkers).toEqual([]);
      expect(writes).toBe(0);
      recovering = true;
      fireEvent.click(check);
    }
    const decline = await screen.findByRole('button', { name: 'Decline demo contract' });
    expect(Object.keys(localStorage).filter((key) => key.includes(':fake-answer:'))).toEqual([]);
    expect(statusMarkers.every((raw) => raw === null)).toBe(true);
    expect(writes).toBe(0);
    fireEvent.click(decline);
    fireEvent.click(await screen.findByRole('button', { name: 'Decline' }));
    expect(
      await screen.findByText('Demo contract declined (demo). To reopen it, contact us.'),
    ).toBeVisible();
    expect(writes).toBe(1);
  },
);

it('keeps the second contract field mounted but blocks answers while the saved result refreshes', async () => {
  const response = deferred();
  const refresh = deferred();
  const details = {
    status: 'sent',
    returnUrl: location.origin + '/onboarding',
    html: '<p>Terms</p>',
    signerName: account.fullName,
  };
  let refreshing = false;
  let reads = 0;
  let writes = 0;
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'fakeProviders.esign.get') return { data: details };
    if (path === 'fakeProviders.esign.status') {
      if (!refreshing) return { data: { status: 'sent', returnUrl: details.returnUrl } };
      reads++;
      return refresh.promise;
    }
    expect(path).toBe('fakeProviders.esign.sign');
    writes++;
    return response.promise;
  });
  function tab() {
    return render(
      <App
        router={createAppRouter(
          createMemoryHistory({ initialEntries: [`/fake/sign/${contractRef}`] }),
        )}
      />,
    );
  }
  const writer = tab();
  const first = within(writer.container);
  const second = within(tab().container);
  for (const view of [first, second]) {
    fireEvent.change(await view.findByLabelText(/^Your name\*$/), {
      target: { value: details.signerName },
    });
  }
  const field = second.getByLabelText<HTMLInputElement>(/^Your name\*$/);
  field.focus();
  field.setSelectionRange(3, 3);
  fireEvent.click(first.getByRole('button', { name: 'Sign demo contract' }));
  await waitFor(() => expect(writes).toBe(1));
  const key = Object.keys(localStorage).find((key) => key.includes(':fake-answer:'));
  if (!key) throw new Error('Missing answer marker');
  const oldValue = localStorage.getItem(key);
  await act(async () =>
    response.resolve({ data: { status: 'signed', returnUrl: details.returnUrl } }),
  );
  expect(
    await first.findByText('Demo contract signed (demo only, not a real agreement).'),
  ).toBeVisible();
  expect(localStorage.getItem(key)).toBeNull();
  writer.unmount();
  refreshing = true;
  fireEvent(window, new StorageEvent('storage', { key, oldValue }));
  await waitFor(() => expect(reads).toBe(1));
  expect(second.getByLabelText(/^Your name\*$/)).toBe(field);
  expect(field).toHaveFocus();
  expect(field.selectionStart).toBe(3);
  expect(field).toHaveValue(details.signerName);
  const sign = second.getByRole('button', { name: 'Sign demo contract' });
  const decline = second.getByRole('button', { name: 'Decline demo contract' });
  expect(sign).toHaveAttribute('aria-disabled', 'true');
  expect(decline).toHaveAttribute('aria-disabled', 'true');
  const form = field.form;
  if (!form) throw new Error('Missing contract form');
  fireEvent.change(field, { target: { value: '' } });
  await act(async () => {
    fireEvent.click(sign);
    fireEvent.click(decline);
    fireEvent.submit(form);
  });
  expect(writes).toBe(1);
  expect(field).not.toHaveAttribute('aria-invalid', 'true');
  await act(async () =>
    refresh.resolve({
      data: { returnUrl: details.returnUrl, status: 'signed' } satisfies SignAnswer,
    }),
  );
  expect(
    await second.findByText('Demo contract signed (demo only, not a real agreement).'),
  ).toBeVisible();
  expect(second.queryByRole('button', { name: 'Sign demo contract' })).toBeNull();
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
      // The page sends its own requests too, in any order. Only count the session checks.
      if (path === 'auth.me' && ++checks === 2 && result !== 'lock error')
        return verification.promise;
      return { data: { user: signedOut ? null : account } };
    });
    const session = open(home).options.context.session;
    const navigation = await screen.findByRole('navigation');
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
    expect(screen.queryByRole('navigation')).toBeNull();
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
  const authReads = vi.fn();
  network((path) => {
    if (path !== 'auth.me') return pending.promise;
    authReads();
    return authReads.mock.calls.length === 1 ? { data: { user: account } } : pending.promise;
  });
  const session = open(home).options.context.session;
  const navigation = await screen.findByRole('navigation');
  const cache = session.getSnapshot().scope.queryClient;
  cache.setQueryData(['private-draft'], 'Only the previous session can see this');
  fireEvent(window, new Event('focus'));
  await waitFor(() => expect(authReads).toHaveBeenCalledTimes(2));
  expect(navigation).toBeVisible();
  // Simulate a storage notification that has yet to be delivered.
  localStorage.setItem(`aptura:${SITE}:session-change`, `${crypto.randomUUID()}:settled`);
  await act(async () => pending.resolve({ data: { user: account } }));
  expect(navigation).not.toBeInTheDocument();
  expect(cache.getQueryData(['private-draft'])).toBeUndefined();
  expect(screen.queryByRole('navigation')).toBeNull();
});

it('blocks a stale second tab after the first tab has saved and removed its marker', async () => {
  const returnUrl = location.origin + '/onboarding';
  let status: IdentityView['status'] = 'pending';
  const writes: IdentityInput[] = [];
  const verify = deferred();
  let holdStatus = false;
  const statusRead = vi.fn(() => {
    if (holdStatus) return verify.promise;
    return { data: { status, returnUrl } };
  });
  network((path, input) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'fakeProviders.identity.get') return { data: { status, returnUrl } };
    if (path === 'fakeProviders.identity.status') return statusRead();
    expect(path).toBe('fakeProviders.identity.resolve');
    writes.push(input as IdentityInput);
    status = 'approved';
    return { data: { status, returnUrl } };
  });
  const tab = () =>
    within(
      render(
        <App
          router={createAppRouter(
            createMemoryHistory({
              initialEntries: [`/fake/identity/${identityRef}`],
            }),
          )}
        />,
      ).container,
    );
  const first = tab();
  const second = tab();
  const approve = await first.findByRole('button', { name: 'Approve identity check' });
  const fail = await second.findByRole('button', { name: 'Fail identity check' });
  fireEvent.click(approve);
  await first.findByText('Identity check approved (demo).');
  expect(Object.keys(localStorage).some((key) => key.includes(':fake-answer:'))).toBe(false);
  expect(fail).toBeVisible();

  const before = statusRead.mock.calls.length;
  fireEvent(window, new StorageEvent('storage', { key: 'other-app-key' }));
  await act(async () => {});
  expect(statusRead).toHaveBeenCalledTimes(before);
  expect(fail).not.toHaveAttribute('aria-disabled', 'true');
  holdStatus = true;
  fireEvent.click(fail);
  await confirmFail();
  await waitFor(() => expect(statusRead).toHaveBeenCalledTimes(before + 1));
  const slot = `aptura:expert:fake-answer:${Buffer.from(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`identity:${identityRef}`)),
  ).toString('hex')}`;
  const observer = vi.fn();
  const lock = navigator.locks.request(slot, observer);
  await act(async () => {});
  expect(observer).not.toHaveBeenCalled();
  expect(writes).toHaveLength(1);
  expect(localStorage.getItem(slot)).toBeNull();
  await act(async () => verify.resolve({ data: { status, returnUrl } }));
  await lock;
  expect(await second.findByText('Identity check approved (demo).')).toBeVisible();
  expect(second.getByText('A different answer was already saved.')).toBeVisible();
  fireEvent(window, new StorageEvent('storage', { key: slot }));
  await waitFor(() => expect(statusRead.mock.calls.length).toBeGreaterThan(before + 1));
  expect(second.getByText('Identity check approved (demo).')).toBeVisible();
  expect(writes).toHaveLength(1);
});

it.each([
  ['status unavailable', 'Sign demo contract'],
  ['storage full', 'Sign demo contract'],
  ['storage full', 'Decline demo contract'],
] as const)(
  'keeps the contract draft and sends nothing when %s choosing %s',
  async (failure, choice) => {
    const returnUrl = location.origin + '/onboarding';
    const details = {
      status: 'sent',
      returnUrl,
      html: '<p>Terms</p>',
      signerName: account.fullName,
    };
    const readStatus = vi.fn();
    const write = vi.fn(() => ({ data: { status: 'signed', returnUrl } }));
    network((path) => {
      if (path === 'auth.me') return { data: { user: account } };
      if (path === 'fakeProviders.esign.get') return { data: details };
      if (path === 'fakeProviders.esign.status') {
        readStatus();
        if (failure === 'status unavailable')
          return { status: 503, reason: 'database_unavailable' };
        return { data: { status: 'sent', returnUrl } };
      }
      return write();
    });
    open(`/fake/sign/${contractRef}`);
    const field = await screen.findByRole('textbox', { name: /your name/i });
    fireEvent.change(field, { target: { value: account.fullName } });
    let slot: string | undefined;
    const setItem = Storage.prototype.setItem;
    if (failure === 'storage full') {
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
        this: Storage,
        key,
        value,
      ) {
        if (key.includes(':fake-answer:')) {
          slot = key;
          throw new DOMException('Full', 'QuotaExceededError');
        }
        setItem.call(this, key, value);
      });
    }
    const sign = screen.getByRole('button', { name: 'Sign demo contract' });
    const decline = screen.getByRole('button', { name: 'Decline demo contract' });
    fireEvent.click(screen.getByRole('button', { name: choice }));
    if (choice === 'Decline demo contract') {
      fireEvent.click(await screen.findByRole('button', { name: 'Decline' }));
    }
    const message =
      failure === 'storage full'
        ? new RegExp(`could not save.*${choice}.*in this browser`, 'i')
        : /service is temporarily unavailable/i;
    expect(await screen.findByText(message)).toBeVisible();
    expect(sign).not.toHaveAttribute('aria-disabled', 'true');
    expect(decline).not.toHaveAttribute('aria-disabled', 'true');
    expect(field).toHaveValue(account.fullName);
    expect(write).not.toHaveBeenCalled();
    expect(Object.keys(localStorage).some((key) => key.includes(':fake-answer:'))).toBe(false);
    if (failure === 'storage full') {
      if (!slot) throw new Error('Missing answer marker write');
      fireEvent(window, new StorageEvent('storage', { key: slot }));
      await waitFor(() => expect(readStatus).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(sign).not.toHaveAttribute('aria-disabled', 'true'));
      expect(screen.getByText(message)).toBeVisible();
      expect(field).toHaveValue(account.fullName);
    }
  },
);

it.each(['Approve identity check', 'Fail identity check'])(
  'names %s and keeps both identity choices available when storage is full',
  async (choice) => {
    const pending = { status: 'pending', returnUrl: location.origin + '/onboarding' };
    const write = vi.fn();
    network((path) => {
      if (path === 'auth.me') return { data: { user: account } };
      if (path === 'fakeProviders.identity.resolve') write();
      return { data: pending };
    });
    open(`/fake/identity/${identityRef}`);
    const button = await screen.findByRole('button', { name: choice });
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key.includes(':fake-answer:')) throw new DOMException('Full', 'QuotaExceededError');
      setItem.call(this, key, value);
    });
    fireEvent.click(button);
    if (choice === 'Fail identity check') await confirmFail();
    expect(await screen.findByText(new RegExp(`could not save.*${choice}`, 'i'))).toBeVisible();
    for (const name of ['Approve identity check', 'Fail identity check']) {
      expect(screen.getByRole('button', { name })).not.toHaveAttribute('aria-disabled', 'true');
    }
    expect(write).not.toHaveBeenCalled();
  },
);

it.each([
  ['identity', 'approved', 'Identity check approved (demo).'],
  ['identity', 'rejected', 'Identity check failed (demo).'],
  ['sign', 'signed', 'Demo contract signed (demo only, not a real agreement).'],
  ['sign', 'declined', 'Demo contract declined (demo). To reopen it, contact us.'],
] as const)(
  'shows a saved %s %s with blocked cleanup, including on reload',
  async (provider, outcome, result) => {
    const ref = provider === 'identity' ? identityRef : contractRef;
    const path = `/fake/${provider}/${ref}`;
    const hash = async (value: string) =>
      Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))).toString(
        'hex',
      );
    const slot = `aptura:expert:fake-answer:${await hash(`${provider}:${ref}`)}`;
    localStorage.setItem(
      slot,
      JSON.stringify({
        owner: await hash(JSON.stringify([provider, ref, account.id])),
        answerId: crypto.randomUUID(),
        outcome,
        retried: false,
      }),
    );
    const releaseLock = deferred<void>();
    const lock = navigator.locks.request(slot, () => releaseLock.promise);
    const returnUrl = location.origin + '/onboarding';
    const details = deferred();
    const getDetails = vi.fn(() => details.promise);
    let status = deferred();
    const statusRead = vi.fn(() => status.promise);
    network((procedure) => {
      if (procedure === 'auth.me') return { data: { user: account } };
      return procedure.endsWith('.status') ? statusRead() : getDetails();
    });
    const tab = () =>
      render(<App router={createAppRouter(createMemoryHistory({ initialEntries: [path] }))} />);
    function expectResult() {
      expect(screen.getByText(result)).toBeVisible();
      expect(screen.getByRole('link', { name: 'Back to onboarding' })).toBeVisible();
      expect(screen.queryByRole('button', { name: /try again|check status again/i })).toBeNull();
    }
    const first = tab();
    try {
      await waitFor(() => expect(statusRead).toHaveBeenCalledTimes(1));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await act(async () => status.resolve({ data: { status: outcome, returnUrl } }));
      expectResult();
      expect(localStorage.getItem(slot)).not.toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expectResult();
      if (provider === 'sign') {
        expect(getDetails).toHaveBeenCalledTimes(1);
        expect(screen.getByText('Contract details are unavailable.')).toBeVisible();
      } else {
        expect(getDetails).not.toHaveBeenCalled();
      }
      first.unmount();
      vi.useRealTimers();
      status = deferred();
      tab();
      await waitFor(() => expect(statusRead).toHaveBeenCalledTimes(2));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await act(async () => status.resolve({ data: { status: outcome, returnUrl } }));
      expectResult();
      expect(statusRead).toHaveBeenCalledTimes(2);
      if (provider === 'sign') expect(getDetails).toHaveBeenCalledTimes(2);
      const remove = Storage.prototype.removeItem;
      const cleanup = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (
        this: Storage,
        key,
      ) {
        if (key === slot && cleanup.mock.calls.filter(([name]) => name === slot).length === 1)
          throw new DOMException('Storage temporarily unavailable', 'SecurityError');
        remove.call(this, key);
      });
      await act(async () => {
        releaseLock.resolve();
        await lock;
      });
      expectResult();
      expect(localStorage.getItem(slot)).not.toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expectResult();
      expect(localStorage.getItem(slot)).toBeNull();
      if (provider === 'sign') {
        expect(screen.getByText('Contract details are unavailable.')).toBeVisible();
        await act(async () =>
          details.resolve({
            data: {
              status: outcome === 'signed' ? 'declined' : 'signed',
              returnUrl,
              html: '<p>Late contract terms</p>',
              signerName: account.fullName,
            },
          }),
        );
        expect(screen.queryByText('Late contract terms')).toBeNull();
        expectResult();
      }
    } finally {
      releaseLock.resolve();
      await lock;
      vi.useRealTimers();
    }
  },
);

it('recovers the saved contract result on reload after the marker has cleared', async () => {
  const returnUrl = location.origin + '/onboarding';
  const statusRead = vi.fn(() => ({ data: { status: 'declined', returnUrl } }));
  const details = deferred();
  const readDetails = vi.fn(() => details.promise);
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    return path === 'fakeProviders.esign.status' ? statusRead() : readDetails();
  });
  const timers = vi.spyOn(window, 'setTimeout');
  open(`/fake/sign/${contractRef}`);
  await waitFor(() => expect(readDetails).toHaveBeenCalledTimes(1));
  const timeout = timers.mock.calls.find(([, delay]) => delay === 10_000)?.[0];
  if (typeof timeout !== 'function') throw new Error('Missing details deadline');
  await act(async () => timeout());
  expect(statusRead).toHaveBeenCalledTimes(1);
  expect(
    screen.getByText('Demo contract declined (demo). To reopen it, contact us.'),
  ).toBeVisible();
  expect(screen.getByText('Contract details are unavailable.')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

it.each(['status button', 'another control'] as const)(
  'announces a confirmed result once with focus on %s',
  async (focus) => {
    const returnUrl = location.origin + '/onboarding';
    const pending = { status: 'pending', returnUrl };
    const held = deferred();
    const started = deferred<void>();
    let checking = false;
    network((path) => {
      if (path === 'auth.me') return { data: { user: account } };
      if (path === 'fakeProviders.identity.resolve') throw new TypeError('Lost reply');
      if (!checking) return { data: pending };
      started.resolve();
      return held.promise;
    });
    open(`/fake/identity/${identityRef}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve identity check' }));
    const check = await screen.findByRole('button', { name: 'Check status again' });
    const skip = screen.getByRole('link', { name: 'Skip to main content' });
    check.focus();
    checking = true;
    await userEvent.setup().keyboard('{Enter}');
    await act(() => started.promise);
    if (focus === 'another control') skip.focus();
    const live = screen.getAllByRole('status').filter((region) => region.textContent === '');
    await act(async () => held.resolve({ data: { status: 'approved', returnUrl } }));
    const result = 'Identity check approved (demo).';
    const heading = screen.getByRole('heading', { name: result, level: 2 });
    const announcements = screen
      .getAllByRole('status')
      .filter((region) => region.textContent?.includes(result));
    if (focus === 'status button') {
      expect(heading).toHaveFocus();
      expect(announcements).toHaveLength(0);
    } else {
      expect(skip).toHaveFocus();
      expect(announcements).toHaveLength(1);
      expect(live).toContain(announcements[0]);
    }
  },
);

it('describes a different saved answer when the result heading receives focus', async () => {
  const returnUrl = location.origin + '/onboarding';
  let otherAnswerSaved = false;
  network((path) => {
    if (path === 'auth.me') return { data: { user: account } };
    if (path === 'fakeProviders.identity.resolve') throw new TypeError('Lost reply');
    return { data: { status: otherAnswerSaved ? 'rejected' : 'pending', returnUrl } };
  });
  open(`/fake/identity/${identityRef}`);
  fireEvent.click(await screen.findByRole('button', { name: 'Approve identity check' }));
  const check = await screen.findByRole('button', { name: 'Check status again' });
  check.focus();
  otherAnswerSaved = true;
  await userEvent.setup().keyboard('{Enter}');
  const heading = await screen.findByRole('heading', {
    name: 'Identity check failed (demo).',
    level: 2,
  });
  expect(heading).toHaveFocus();
  expect(heading).toHaveAccessibleDescription('A different answer was already saved.');
});

it.each(['never replies', 'replies late'] as const)(
  'recovers from an answer that %s with the same ID and choice',
  async (scenario) => {
    const returnUrl = location.origin + '/onboarding';
    const pending = { status: 'pending', returnUrl };
    const held = deferred();
    const writes: IdentityInput[] = [];
    network((path, input) => {
      if (path === 'auth.me') return { data: { user: account } };
      if (path !== 'fakeProviders.identity.resolve') return { data: pending };
      writes.push(input as IdentityInput);
      return writes.length === 1 ? held.promise : { data: { status: 'approved', returnUrl } };
    });
    open(`/fake/identity/${identityRef}`);
    const approve = await screen.findByRole('button', { name: 'Approve identity check' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => fireEvent.click(approve));
      expect(writes).toHaveLength(1);
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      const retry = screen.getByRole('button', { name: 'Try again' });
      expect(screen.getByRole('button', { name: 'Check status again' })).not.toHaveAttribute(
        'aria-disabled',
      );
      expect(screen.queryByRole('button', { name: 'Fail identity check' })).toBeNull();
      await act(async () => fireEvent.click(retry));
      expect(screen.getByText('Identity check approved (demo).')).toBeVisible();
      expect(writes).toEqual([writes[0], writes[0]]);
      if (scenario === 'replies late') {
        await act(async () => held.resolve({ data: { status: 'rejected', returnUrl } }));
        expect(screen.getByText('Identity check approved (demo).')).toBeVisible();
      }
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(['never replies', 'replies late', 'returns pending'] as const)(
  'keeps the status control focused when a check %s',
  async (scenario) => {
    const returnUrl = location.origin + '/onboarding';
    const pending = { status: 'pending', returnUrl };
    const held = deferred();
    const started = deferred<void>();
    const rechecked = deferred<void>();
    let statusReads = 0;
    let manual = false;
    const writes: IdentityInput[] = [];
    network((path, input) => {
      if (path === 'auth.me') return { data: { user: account } };
      if (path === 'fakeProviders.identity.get') return { data: pending };
      if (path === 'fakeProviders.identity.status') {
        if (!manual) return { data: pending };
        if (++statusReads === 1) {
          started.resolve();
          return held.promise;
        }
        rechecked.resolve();
        return { data: { status: 'approved', returnUrl } };
      }
      writes.push(input as IdentityInput);
      throw new TypeError('Lost reply');
    });
    open(`/fake/identity/${identityRef}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve identity check' }));
    const check = await screen.findByRole('button', { name: 'Check status again' });
    manual = true;
    check.focus();
    const keyboard = userEvent.setup();
    const pressCheck =
      scenario === 'returns pending'
        ? () => keyboard.keyboard('{Enter}')
        : () => act(async () => fireEvent.click(check));
    if (scenario !== 'returns pending')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await pressCheck();
      await act(() => started.promise);
      expect(statusReads).toBe(1);
      expect(screen.getByRole('button', { name: 'Check status again' })).toBe(check);
      expect(check).toHaveFocus();
      expect(check).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByText('Checking whether your answer was saved…')).toBeVisible();
      await pressCheck();
      expect(statusReads).toBe(1);
      if (scenario === 'returns pending') await act(async () => held.resolve({ data: pending }));
      else await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(screen.getByRole('button', { name: 'Check status again' })).toBe(check);
      expect(check).toHaveFocus();
      expect(check).not.toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByRole('button', { name: 'Try again' })).not.toHaveAttribute(
        'aria-disabled',
      );
      await act(async () => {
        fireEvent.click(check);
        await rechecked.promise;
      });
      expect(screen.getByText('Identity check approved (demo).')).toBeVisible();
      if (scenario === 'replies late') {
        await act(async () => held.resolve({ data: { status: 'rejected', returnUrl } }));
        expect(screen.getByText('Identity check approved (demo).')).toBeVisible();
      }
      expect(writes).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  },
);

it('clears a reservation when the answer deadline expires before dispatch', async () => {
  const heldSession = deferred();
  const returnUrl = location.origin + '/onboarding';
  const details = { status: 'sent', returnUrl, html: '<p>Terms</p>', signerName: account.fullName };
  let verifying = false;
  const writes = vi.fn((_path: string) => ({ data: { status: 'declined', returnUrl } }));
  const fetch = network((path) => {
    if (path === 'auth.me') return verifying ? heldSession.promise : { data: { user: account } };
    if (path === 'fakeProviders.esign.get') return { data: details };
    if (path === 'fakeProviders.esign.status') return { data: { status: 'sent', returnUrl } };
    return writes(path);
  });
  open(`/fake/sign/${contractRef}`);
  const field = await screen.findByRole('textbox', { name: /your name/i });
  fireEvent.change(field, { target: { value: details.signerName } });
  onAnswerReservation(() => {
    verifying = true;
    fireEvent(window, new Event('focus'));
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Sign demo contract' })),
    );
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/auth.me'))).toHaveLength(2);
    expect(Object.keys(localStorage).filter((key) => key.includes(':fake-answer:'))).toHaveLength(
      1,
    );
    expect(writes).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(Object.keys(localStorage).filter((key) => key.includes(':fake-answer:'))).toHaveLength(
      0,
    );
    expect(screen.getByText('The request took too long. Please try again.')).toBeVisible();
    expect(field).toHaveValue(details.signerName);
    expect(screen.getByRole('button', { name: 'Decline demo contract' })).not.toHaveAttribute(
      'aria-disabled',
    );
    vi.mocked(Storage.prototype.setItem).mockRestore();
    await act(async () => heldSession.resolve({ data: { user: account } }));
    expect(writes).not.toHaveBeenCalled();
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Decline demo contract' })),
    );
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Decline' })));
    expect(
      screen.getByText('Demo contract declined (demo). To reopen it, contact us.'),
    ).toBeVisible();
    expect(writes).toHaveBeenCalledExactlyOnceWith('fakeProviders.esign.decline');
  } finally {
    vi.useRealTimers();
  }
});

it.each(['another link', 'another account'] as const)(
  'discards a timed-out answer and status reply after switching to %s',
  async (scenario) => {
    const pending = { status: 'pending', returnUrl: location.origin + '/onboarding' };
    const heldAnswer = deferred();
    const heldStatus = deferred();
    const statusStarted = deferred<void>();
    const otherRef = 'fake-idv-1b9d0323-8e64-4eeb-9d75-14b1bf4c4551';
    const other = { ...account, id: crypto.randomUUID(), fullName: 'Other Expert' };
    let current = account;
    let statusReads = 0;
    const write = vi.fn(() => heldAnswer.promise);
    network((path, input) => {
      if (path === 'auth.me') return { data: { user: current } };
      if (path === 'fakeProviders.identity.resolve') return write();
      const { ref } = input as { ref: string };
      if (ref === identityRef && current === other) return { status: 404, reason: 'not_found' };
      if (path === 'fakeProviders.identity.status' && ++statusReads === 2) {
        statusStarted.resolve();
        return heldStatus.promise;
      }
      return { data: pending };
    });
    const router = open(`/fake/identity/${identityRef}`);
    const approve = await screen.findByRole('button', { name: 'Approve identity check' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => fireEvent.click(approve));
      expect(write).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Check status again' }));
        await statusStarted.promise;
      });
      expect(statusReads).toBe(2);
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(screen.getByRole('button', { name: 'Check status again' })).not.toHaveAttribute(
        'aria-disabled',
      );
    } finally {
      vi.useRealTimers();
    }
    if (scenario === 'another link') {
      await act(() => router.navigate({ to: '/fake/identity/$ref', params: { ref: otherRef } }));
      expect(await screen.findByRole('button', { name: 'Fail identity check' })).toBeVisible();
    } else {
      current = other;
      await act(() => router.options.context.session.check());
      expect(await screen.findByText('This link is unavailable or has expired.')).toBeVisible();
    }
    await act(async () => {
      heldStatus.resolve({ data: { ...pending, status: 'rejected' } });
      heldAnswer.resolve({ data: { ...pending, status: 'approved' } });
    });
    expect(screen.queryByText('Identity check approved (demo).')).toBeNull();
    expect(screen.queryByText('Identity check failed (demo).')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(write).toHaveBeenCalledTimes(1);
  },
);

describe('legal surface', () => {
  const links = [
    ['Privacy notice', '/legal/privacy'],
    ['Terms', '/legal/terms'],
    ['Cookies', '/legal/cookies'],
    ['Accessibility', '/legal/accessibility'],
    ['Company and contact', '/legal/company'],
    ['Your data', '/legal/your-data'],
  ] as const;

  function expectFooter() {
    const footer = screen.getByRole('contentinfo');
    for (const [name, href] of links) {
      expect(within(footer).getByRole('link', { name })).toHaveAttribute('href', href);
    }
    expect(within(footer).getByText(/Aptura Ltd \(placeholder\), company no\. TBC/)).toBeVisible();
  }

  it('shows the footer to a signed-out visitor', async () => {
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

  it('puts "Your data" in the user menu', async () => {
    network(() => ({ data: { user: account } }));
    open(home);
    await userEvent.setup().click(await screen.findByRole('button', { name: account.fullName }));
    expect(await screen.findByRole('menuitem', { name: 'Your data' })).toHaveAttribute(
      'href',
      '/legal/your-data',
    );
  });

  it.each([
    ['privacy', 'Privacy notice', /Anthropic/],
    ['terms', 'Terms of use', /18 or over/],
    ['cookies', 'Cookies', /sign-in cookie/],
    ['accessibility', 'Accessibility statement', /WCAG 2\.2/],
    ['company', 'Company and contact', /experts@aptura\.example/],
    ['your-data', 'Your data', /erasure/i],
  ] as const)('renders /legal/%s as a draft, signed out', async (name, title, text) => {
    network(() => ({ data: { user: null } }));
    open(`/legal/${name}`);
    expect(await screen.findByRole('heading', { name: title, level: 1 })).toBeVisible();
    expect(screen.getByText('Draft: solicitor to review')).toBeVisible();
    expect(screen.getAllByText(text).length).toBeGreaterThan(0);
    expectFooter();
  });
});
