import {
  AppShell,
  Button,
  ButtonLink,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LegalFooter,
  LegalPage,
  LEGAL_PAGE_NAMES,
  type LegalPageName,
  navEntries,
  navTabs,
  TabNav,
  UiProvider,
  type LinkComponent,
} from '@aptura/ui';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
  useLocation,
  useMatch,
  useParams,
  useNavigate,
  useRouter,
  useSearch,
  type RouterHistory,
} from '@tanstack/react-router';
import {
  Activity,
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useCallback,
  type ReactNode,
} from 'react';
import { AuthForm, ProblemText } from './auth';
import { PageFocus, PageFrame, PageLoading, RouteContent } from './page-view';
import { NAV, REDIRECTS } from './nav';
import { pageRegistry, strandPages, type Page } from './pages';
import { describeProblem } from './problems';
import { contractedSearch, safeReturnPath } from './return-path';
import { createSession, useSession, type Session } from './session';
import { DENSITY, HOME, PRODUCT, SITE } from './site';
import { hasInvite, rememberInvite, WELCOME } from './invite';
import { Unsubscribe } from './unsubscribe';
import { BadgeSource, NotificationsSlot } from './slots';
import type { ApiScope } from './trpc';
import { hasUnsavedWork } from './unsaved-work';
import { EarningsPill } from './strands/payouts/earnings-pill';

function parseSearch(search: string) {
  const params = new URLSearchParams(search);
  return Object.fromEntries(
    [...new Set(params.keys())].map((key) => {
      const values = params.getAll(key);
      return [key, values.length === 1 ? values[0] : values];
    }),
  );
}

function stringifySearch(search: Record<string, unknown>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
        params.append(key, String(item));
      }
    }
  }
  const query = params.toString().replaceAll('+', '%20');
  return query ? `?${query}` : '';
}

// The router marks a link `aria-current` when its path is a prefix of this one. Only an exact
// match may do that, so the menu (nav.ts) decides which of /outreach and /outreach/sequences is
// current, and /sourcing is not current on /sourcing?tab=duplicates.
const EXACT = { exact: true, includeSearch: true } as const;

const AppLink: LinkComponent = ({ href, ...props }) => {
  if (!href.startsWith('/') || href.startsWith('//')) {
    return <Link {...props} to={href} activeOptions={EXACT} />;
  }
  const url = new URL(href, location.origin);
  return (
    <Link
      {...props}
      to={url.pathname}
      search={parseSearch(url.search)}
      hash={url.hash.slice(1)}
      activeOptions={EXACT}
    />
  );
};
const PrivateApi = createContext<
  { scope: ApiScope; accountId: string; accountName: string } | undefined
>(undefined);

function usePrivateSession() {
  const session = useContext(PrivateApi);
  if (!session) throw new Error('Private API requires a verified session');
  return session;
}

export function usePrivateApi() {
  return usePrivateSession().scope;
}

export function usePrivateAccountId() {
  return usePrivateSession().accountId;
}

export function usePrivateAccountName() {
  return usePrivateSession().accountName;
}

type RouterContext = { session: Session; pages: readonly Page[] };

function useAppContext(): RouterContext {
  return useRouter<ReturnType<typeof createAppRouter>>().options.context;
}

function Replace({ to, returnTo }: { to: string; returnTo?: string }) {
  const navigate = useNavigate();
  useEffect(() => {
    const url = new URL(to, location.origin);
    const search = returnTo ? { returnTo } : parseSearch(url.search);
    void navigate({ to: url.pathname, search, hash: url.hash.slice(1), replace: true });
  }, [navigate, to, returnTo]);
  return null;
}

function loadingOrError(status: ReturnType<Session['getSnapshot']>, session: Session) {
  if (status.state === 'recovering') {
    const estimate = status.minutes === 1 ? '1 minute' : `${status.minutes} minutes`;
    return (
      <p role="status">
        An earlier attempt to sign in may have been interrupted. We’ll check your session again
        automatically in about {estimate}.
      </p>
    );
  }
  if (status.state === 'error') {
    const problem = describeProblem(status.error);
    const marker = status.signOutMarker;
    return (
      <>
        <ErrorState
          title={marker ? 'Sign-out is incomplete' : 'Could not check your session'}
          message={
            <>
              <span>{problem.message}</span>
              {problem.requestId && (
                <>
                  <br />
                  Request ID: {problem.requestId}
                </>
              )}
            </>
          }
          onRetry={marker ? undefined : session.check}
        />
        {marker && (
          <>
            <Button
              className="mt-4"
              variant="primary"
              onClick={() => session.finishSignOut(marker).catch(() => undefined)}
            >
              Finish signing out
            </Button>
            <p role="status">
              {status.verifyingSignOut ? 'Checking whether you’re signed out…' : ''}
            </p>
          </>
        )}
      </>
    );
  }
  return <PageLoading title="your session" />;
}

/** Where an old link now lives, from REDIRECTS in nav.ts. */
function movedTo(href: string) {
  const [path = ''] = href.split(/[?#]/, 1);
  const hash = href.includes('#') ? href.slice(href.indexOf('#')) : '';
  return REDIRECTS[path + hash] ?? REDIRECTS[path];
}

function Root() {
  const focus = useRef({});
  const { session } = useAppContext();
  useEffect(() => session.connect(), [session]);
  return (
    <PageFocus.Provider value={focus.current}>
      <Outlet />
    </PageFocus.Provider>
  );
}

function AuthPage({ mode }: { mode: 'sign-in' | 'sign-up' }) {
  const { session } = useAppContext();
  const status = useSession(session);
  const pathname = useMatch({ strict: false, select: (match) => match.pathname });
  const returnTo = safeReturnPath(
    useSearch({ strict: false, select: (search) => search.returnTo }),
  );
  // An outreach invite link: keep the token for /welcome, which links the new account.
  const invite: unknown = useSearch({ strict: false, select: (search) => search.invite });
  const invited = (mode === 'sign-up' && rememberInvite(invite)) || hasInvite();
  if (status.state === 'ready') return <Replace to={returnTo ?? (invited ? WELCOME : HOME)} />;
  return (
    <UiProvider density={DENSITY} linkComponent={AppLink}>
      <main className="mx-auto flex w-full max-w-md flex-col gap-stack px-4 pt-16 pb-10 sm:pt-24">
        {/* The same name is in the page title, so screen readers skip this copy. */}
        <p aria-hidden="true" className="flex items-baseline gap-2.5">
          <img
            src="/brand/aptura-mark.svg"
            alt=""
            width={28}
            height={28}
            className="size-7 self-center rounded-md"
          />
          <span className="font-heading text-[1.75rem] leading-none tracking-[-0.02em] text-logo">
            Aptura
          </span>
          <span className="border-l border-line pl-2.5 text-[0.8125rem] font-medium text-ink-muted">
            {PRODUCT.replace(/^Aptura /, '')}
          </span>
        </p>
        <PageFrame
          pathname={pathname}
          title={mode === 'sign-up' ? 'Create an expert account' : 'Sign in'}
        >
          <div hidden={status.state !== 'signed-out'} inert={status.state !== 'signed-out'}>
            <AuthForm key={mode} session={session} mode={mode} returnTo={returnTo} />
          </div>
          {status.state !== 'signed-out' && loadingOrError(status, session)}
        </PageFrame>
      </main>
      <LegalFooter />
    </UiProvider>
  );
}

function SignedInLayout() {
  const { session, pages } = useAppContext();
  const status = useSession(session);
  const { pathname } = useLocation();
  const { href } = useRouter().history.location;
  const gate = useRef<HTMLDivElement>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailure, setSignOutFailure] = useState<{
    accountId: string;
    revision: number;
    problem: ReturnType<typeof describeProblem>;
  }>();
  // Every scope has its own revision. Keep that, not the scope, which holds private data.
  const [signOutQuestion, setSignOutQuestion] = useState<{ revision: number; pathname: string }>();
  // `next` waits for the next account check to finish. Until then, there may be no account.
  const [signOutIgnored, setSignOutIgnored] = useState<number | 'next'>();
  if (
    signOutQuestion &&
    (signOutQuestion.revision !== status.revision || signOutQuestion.pathname !== pathname)
  ) {
    setSignOutQuestion(undefined);
  }
  if (
    signOutFailure &&
    (status.state === 'signed-out' ||
      (status.account && status.account.user.id !== signOutFailure.accountId))
  ) {
    setSignOutFailure(undefined);
  }
  useEffect(() => {
    // Adding the text after the empty status is on the page lets screen readers announce it.
    if (signOutIgnored !== 'next') return;
    if (status.state === 'ready') setSignOutIgnored(status.revision);
    else if (status.state === 'signed-out') setSignOutIgnored(undefined);
  }, [signOutIgnored, status]);
  const revealedRevision = useRef<number | undefined>(undefined);
  const lastFocus = useRef<{ element: HTMLElement; revision: number } | undefined>(undefined);
  useLayoutEffect(() => {
    return session.subscribe(() => {
      const next = session.getSnapshot();
      if (next.state === 'ready' && next.revision === revealedRevision.current) return;
      const element = document.activeElement;
      if (
        revealedRevision.current !== undefined &&
        element instanceof HTMLElement &&
        (gate.current?.contains(element) ||
          element.closest('[role="dialog"], [role="alertdialog"], [role="menu"]'))
      ) {
        lastFocus.current = { element, revision: revealedRevision.current };
      }
      revealedRevision.current = undefined;
      document.body.setAttribute('data-private-covered', '');
      if (gate.current) {
        gate.current.hidden = true;
        gate.current.setAttribute('inert', '');
      }
    });
  }, [session]);
  useLayoutEffect(() => () => document.body.removeAttribute('data-private-covered'), []);
  useLayoutEffect(() => {
    if (status.state === 'signed-out') {
      lastFocus.current = undefined;
      document.body.removeAttribute('data-private-covered');
    }
    if (status.state !== 'ready' || !session.canReveal(status.revision)) return;
    document.body.removeAttribute('data-private-covered');
    revealedRevision.current = status.revision;
    const previous = lastFocus.current;
    lastFocus.current = undefined;
    if (
      previous?.revision === status.revision &&
      previous.element.isConnected &&
      !previous.element.closest('[hidden], [inert]')
    ) {
      previous.element.focus({ preventScroll: true });
    }
  }, [session, status]);

  const canonical = contractedSearch(href);
  if (canonical !== href) return <Replace to={canonical} />;
  const moved = movedTo(href);
  if (moved !== undefined) return <Replace to={moved} />;
  if (status.state === 'signed-out') {
    if (pathname === '/sign-in' || pathname === '/sign-up') return null;
    const returnTo = safeReturnPath(href) ?? safeReturnPath(href.split(/[?#]/, 1)[0]);
    return <Replace to="/sign-in" returnTo={returnTo} />;
  }

  const { scope, revision, account } = status;
  const covered = status.state !== 'ready';

  /** An old menu or question can outlive its sign-in for a moment. Never let it end a newer one. */
  function isCurrentSignIn() {
    if (session.getSnapshot().scope === scope) return true;
    setSignOutIgnored('next');
    return false;
  }

  function signOut(accountId: string) {
    if (!isCurrentSignIn()) return;
    setSignOutQuestion(undefined);
    setSignOutIgnored(undefined);
    setSignOutFailure(undefined);
    setSigningOut(true);
    void session
      .signOut()
      .catch((error: unknown) => {
        const problem = describeProblem(error);
        setSignOutFailure({
          accountId,
          revision: session.getSnapshot().revision,
          problem: {
            ...problem,
            message: `We could not confirm you signed out. ${problem.message}`,
          },
        });
      })
      .finally(() => setSigningOut(false));
  }

  return (
    <>
      {covered && (
        <main className="mx-auto max-w-md px-4 py-10">
          {signOutFailure &&
            (account
              ? signOutFailure.accountId === account.user.id
              : signOutFailure.revision === revision) && (
              <ProblemText problem={signOutFailure.problem} />
            )}
          {signingOut ? <p role="status">Signing out…</p> : loadingOrError(status, session)}
        </main>
      )}
      {account && (
        <div
          ref={(element) => {
            gate.current = element;
            if (element) {
              const hidden = covered || !session.canReveal(revision);
              element.hidden = hidden;
              element.toggleAttribute('inert', hidden);
            }
          }}
          data-private-page
          hidden={covered}
          inert={covered}
        >
          <Activity key={revision} mode={covered ? 'hidden' : 'visible'}>
            <PrivateApi.Provider
              value={{ scope, accountId: account.user.id, accountName: account.user.fullName }}
            >
              <QueryClientProvider client={scope.queryClient}>
                <UiProvider density={DENSITY} linkComponent={AppLink}>
                  <PrivateShell
                    pathname={pathname}
                    pages={pages}
                    name={account.user.fullName}
                    email={account.user.email}
                    onSignOut={() => {
                      if (!isCurrentSignIn()) return;
                      setSignOutIgnored(undefined);
                      if (hasUnsavedWork(scope.gone)) setSignOutQuestion({ revision, pathname });
                      else signOut(account.user.id);
                    }}
                  >
                    {/* Never use `window.confirm` here. It stops this page from noticing that
                        the sign-in has ended, so private data could stay on screen. */}
                    <ConfirmDialog
                      open={
                        signOutQuestion?.revision === revision &&
                        signOutQuestion.pathname === pathname
                      }
                      onOpenChange={(next) => {
                        if (!next) setSignOutQuestion(undefined);
                      }}
                      title="Sign out without saving?"
                      description="You have unsaved changes. Signing out will lose them."
                      confirmLabel="Sign out"
                      cancelLabel="Stay signed in"
                      tone="danger"
                      onConfirm={() => signOut(account.user.id)}
                    />
                    <p role="status">
                      {signOutIgnored === revision &&
                        'Your session changed. Choose Sign out again if you still want to sign out.'}
                    </p>
                    <p role="status" className="pointer-events-none fixed right-4 bottom-4 z-40">
                      {status.connectionProblem && (
                        <span className="rounded-md border border-line bg-canvas px-3 py-2 text-sm">
                          Connection problem
                        </span>
                      )}
                    </p>
                    {status.notice && <p role="status">{status.notice}</p>}
                    {signOutFailure?.accountId === account.user.id && (
                      <ProblemText problem={signOutFailure.problem} />
                    )}
                    <Outlet />
                  </PrivateShell>
                </UiProvider>
              </QueryClientProvider>
            </PrivateApi.Provider>
          </Activity>
        </div>
      )}
    </>
  );
}

function PrivateShell({
  pathname,
  pages,
  name,
  email,
  onSignOut,
  children,
}: {
  pathname: string;
  pages: readonly Page[];
  name: string;
  email: string;
  onSignOut: () => void;
  children: ReactNode;
}) {
  const [counts, setCounts] = useState<Record<string, number | undefined>>({});
  const report = useCallback((path: string, count: number | undefined) => {
    const value =
      Number.isSafeInteger(count) && count !== undefined && count >= 0 ? count : undefined;
    setCounts((current) => (current[path] === value ? current : { ...current, [path]: value }));
  }, []);
  const { searchStr } = useLocation();
  const badges = pages.filter(({ loadBadge }) => loadBadge !== undefined);
  return (
    <AppShell
      productName={PRODUCT}
      logoSrc="/brand/aptura-mark.svg"
      homeHref={HOME}
      navItems={navEntries(NAV, { pathname, search: searchStr }, counts)}
      navStorageKey={`aptura:${SITE}:nav-open`}
      userMenu={{
        name,
        detail: email,
        items: [
          { label: 'Your data', href: '/legal/your-data' },
          { label: 'Sign out', onSelect: onSignOut },
        ],
      }}
      notifications={
        <>
          <EarningsPill />
          <NotificationsSlot />
        </>
      }
      footer={<LegalFooter />}
    >
      {badges.map(
        ({ path, loadBadge }) =>
          loadBadge && <NavBadgeLoader key={path} path={path} load={loadBadge} report={report} />,
      )}
      {children}
    </AppShell>
  );
}

function NavBadgeLoader({
  path,
  load,
  report,
}: {
  path: string;
  load: NonNullable<Page['loadBadge']>;
  report: (path: string, count: number | undefined) => void;
}) {
  const update = useCallback((count: number | undefined) => report(path, count), [path, report]);
  return <BadgeSource load={load} report={update} />;
}

function NotFound() {
  const { pathname } = useLocation();
  return (
    <PageFrame pathname={pathname} title="Page not found">
      <EmptyState
        title="We could not find that page."
        titleAs="p"
        action={<ButtonLink href={HOME}>Back to Home</ButtonLink>}
      />
    </PageFrame>
  );
}

function makeRoot() {
  return createRootRouteWithContext<RouterContext>()({
    component: Root,
    notFoundComponent: NotFound,
  });
}

function LegalRoute({ name }: { name: LegalPageName }) {
  return (
    <UiProvider density={DENSITY} linkComponent={AppLink}>
      <LegalPage name={name} homeHref={HOME} />
    </UiProvider>
  );
}

function legalRoutes(root: ReturnType<typeof makeRoot>) {
  return LEGAL_PAGE_NAMES.map((name) =>
    createRoute({
      getParentRoute: () => root,
      path: `/legal/${name}`,
      component: () => <LegalRoute name={name} />,
    }),
  );
}

function makePrivate(root: ReturnType<typeof makeRoot>) {
  return createRoute({ getParentRoute: () => root, id: 'private', component: SignedInLayout });
}

function createPageRoute(page: Page, layout: ReturnType<typeof makePrivate>) {
  return createRoute({
    getParentRoute: () => layout,
    path: page.path,
    component: function StrandPage() {
      const pathname = useMatch({ strict: false, select: (match) => match.pathname });
      const params = useParams({ strict: false });
      const tabs = navTabs(NAV, page.path);
      return (
        <PageFrame
          pathname={pathname}
          title={page.title}
          tabs={tabs && <TabNav label={tabs.label} items={tabs.items} />}
        >
          <RouteContent key={pathname} page={page} params={params} />
        </PageFrame>
      );
    },
  });
}

export function createAppRouter(history?: RouterHistory, pages: readonly Page[] = strandPages) {
  const root = makeRoot();
  const privateLayout = makePrivate(root);
  const privateRoutes = privateLayout.addChildren([
    createRoute({
      getParentRoute: () => privateLayout,
      path: '/',
      component: () => <Replace to={HOME} />,
    }),
    ...pages.map((page) => createPageRoute(page, privateLayout)),
    createPageRoute(
      {
        path: '/fake/identity/$ref',
        title: 'Demo identity check',
        load: () =>
          import('./fake-providers').then(({ FakeIdentity }) => ({ default: FakeIdentity })),
      },
      privateLayout,
    ),
    createPageRoute(
      {
        path: '/fake/sign/$ref',
        title: 'Demo contract',
        load: () => import('./fake-providers').then(({ FakeSign }) => ({ default: FakeSign })),
      },
      privateLayout,
    ),
    createPageRoute(
      {
        path: '/fake/payouts/$ref',
        title: 'Practice payout setup',
        load: () =>
          import('./strands/payouts/fake-payouts').then(({ FakePayoutSetup }) => ({
            default: FakePayoutSetup,
          })),
      },
      privateLayout,
    ),
    createRoute({ getParentRoute: () => privateLayout, path: '$', component: NotFound }),
  ]);
  const routeTree = root.addChildren([
    createRoute({
      getParentRoute: () => root,
      path: '/sign-in',
      component: () => <AuthPage mode="sign-in" />,
    }),
    createRoute({
      getParentRoute: () => root,
      path: '/sign-up',
      component: () => <AuthPage mode="sign-up" />,
    }),
    createRoute({ getParentRoute: () => root, path: '/unsubscribe', component: Unsubscribe }),
    ...legalRoutes(root),
    privateRoutes,
  ]);
  return createRouter({
    routeTree,
    history,
    parseSearch,
    stringifySearch,
    trailingSlash: 'never',
    defaultErrorComponent: ({ reset }) => (
      <ErrorState message="We could not load this page." onRetry={reset} />
    ),
    context: { session: createSession(), pages },
  });
}

export function App({ router }: { router: ReturnType<typeof createAppRouter> }) {
  if (pageRegistry.error) {
    return (
      <main className="mx-auto max-w-lg px-4 py-10">
        <ErrorState
          title="Could not start the app"
          message={
            import.meta.env.DEV ? pageRegistry.error : 'Please reload the app and try again.'
          }
        />
      </main>
    );
  }
  return <RouterProvider router={router} />;
}
