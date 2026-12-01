import {
  AppShell,
  ButtonLink,
  EmptyState,
  ErrorState,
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
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useCallback,
  type ReactNode,
} from 'react';
import { AuthForm, ProblemText } from './auth';
import { PageFocus, PageFrame, PageLoading, RouteContent } from './page-view';
import { strandPages, type Page } from './pages';
import { describeProblem } from './problems';
import { safeReturnPath } from './return-path';
import { createSession, useSession, type Session } from './session';
import { DENSITY, HOME, PRODUCT } from './site';
import { BadgeSource, NotificationsSlot } from './slots';
import type { ApiScope } from './trpc';

const AppLink: LinkComponent = ({ href, ...props }) => {
  if (!href.startsWith('/') || href.startsWith('//')) return <Link {...props} to={href} />;
  const url = new URL(href, location.origin);
  return (
    <Link
      {...props}
      to={url.pathname}
      search={Object.fromEntries(url.searchParams)}
      hash={url.hash.slice(1)}
    />
  );
};
const PrivateApi = createContext<ApiScope | undefined>(undefined);

export function usePrivateApi() {
  const scope = useContext(PrivateApi);
  if (!scope) throw new Error('Private API requires a verified session');
  return scope;
}

type RouterContext = { session: Session; pages: readonly Page[] };

function useAppContext(): RouterContext {
  return useRouter<ReturnType<typeof createAppRouter>>().options.context;
}

function Replace({ to, returnTo }: { to: string; returnTo?: string }) {
  const navigate = useNavigate();
  useEffect(() => {
    const url = new URL(to, location.origin);
    const search = returnTo ? { returnTo } : Object.fromEntries(url.searchParams);
    void navigate({ to: url.pathname, search, hash: url.hash.slice(1), replace: true });
  }, [navigate, to, returnTo]);
  return null;
}

function loadingOrError(status: ReturnType<Session['getSnapshot']>, retry: () => Promise<void>) {
  if (status.state === 'error') {
    const problem = describeProblem(status.error);
    return (
      <ErrorState
        title="Could not check your session"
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
        onRetry={retry}
      />
    );
  }
  return <PageLoading title="your session" />;
}

function Root() {
  const focus = useRef({});
  const { session } = useAppContext();
  useEffect(() => session.connect(), [session]);
  return (
    <UiProvider density={DENSITY} linkComponent={AppLink}>
      <PageFocus.Provider value={focus.current}>
        <Outlet />
      </PageFocus.Provider>
    </UiProvider>
  );
}

function AuthPage({ mode }: { mode: 'sign-in' | 'sign-up' }) {
  const { session } = useAppContext();
  const status = useSession(session);
  const pathname = useMatch({ strict: false, select: (match) => match.pathname });
  const returnTo = safeReturnPath(
    useSearch({ strict: false, select: (search) => search.returnTo }),
  );
  if (status.state === 'ready') return <Replace to={returnTo ?? HOME} />;
  return (
    <main className="mx-auto flex w-full max-w-md flex-col gap-stack px-4 py-10">
      <PageFrame
        pathname={pathname}
        title={mode === 'sign-up' ? 'Create an expert account' : 'Sign in'}
      >
        {status.state === 'signed-out' ? (
          <AuthForm key={mode} session={session} mode={mode} returnTo={returnTo} />
        ) : (
          loadingOrError(status, () => session.check())
        )}
      </PageFrame>
    </main>
  );
}

function SignedInLayout() {
  const { session, pages } = useAppContext();
  const status = useSession(session);
  const { pathname, href } = useLocation();
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailure, setSignOutFailure] = useState<{
    accountId: string;
    problem: ReturnType<typeof describeProblem>;
  }>();
  if (status.state === 'signed-out') {
    if (pathname === '/sign-in') return null;
    const returnTo = safeReturnPath(href) ?? safeReturnPath(pathname);
    return <Replace to="/sign-in" returnTo={returnTo} />;
  }
  if (status.state !== 'ready') {
    return (
      <main className="mx-auto max-w-md px-4 py-10">
        {signOutFailure && <ProblemText problem={signOutFailure.problem} />}
        {signingOut ? (
          <p role="status">Signing out…</p>
        ) : (
          loadingOrError(status, () => session.check())
        )}
      </main>
    );
  }
  const { scope, revision, user } = status;
  return (
    <PrivateApi.Provider key={revision} value={scope}>
      <QueryClientProvider client={scope.queryClient}>
        <PrivateShell
          pathname={pathname}
          pages={pages}
          name={user.fullName}
          email={user.email}
          onSignOut={() => {
            setSignOutFailure(undefined);
            setSigningOut(true);
            void session
              .signOut()
              .catch((error: unknown) => {
                const problem = describeProblem(error);
                setSignOutFailure({
                  accountId: user.id,
                  problem: {
                    ...problem,
                    message: `We could not confirm you signed out. ${problem.message}`,
                  },
                });
              })
              .finally(() => setSigningOut(false));
          }}
        >
          {signOutFailure?.accountId === user.id && (
            <ProblemText problem={signOutFailure.problem} />
          )}
          <Outlet />
        </PrivateShell>
      </QueryClientProvider>
    </PrivateApi.Provider>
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
  const navigation = pages.filter(({ navOrder }) => navOrder !== undefined);
  return (
    <AppShell
      productName={PRODUCT}
      homeHref={HOME}
      navItems={navigation
        .sort((a, b) => (a.navOrder ?? 0) - (b.navOrder ?? 0))
        .map(({ path, title }) => ({
          label: title,
          href: path,
          count: counts[path],
          active: pathname === path || pathname.startsWith(`${path}/`),
        }))}
      userMenu={{ name, detail: email, items: [{ label: 'Sign out', onSelect: onSignOut }] }}
      notifications={<NotificationsSlot />}
    >
      {navigation.map(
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
        action={<ButtonLink href={HOME}>Back to opportunities</ButtonLink>}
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
      return (
        <PageFrame pathname={pathname} title={page.title}>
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
    privateRoutes,
  ]);
  return createRouter({
    routeTree,
    history,
    trailingSlash: 'never',
    defaultErrorComponent: ({ reset }) => (
      <ErrorState message="We could not load this page." onRetry={reset} />
    ),
    context: { session: createSession(), pages },
  });
}

export function App({ router }: { router: ReturnType<typeof createAppRouter> }) {
  return <RouterProvider router={router} />;
}
