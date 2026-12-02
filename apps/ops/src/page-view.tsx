import { Button, CardSkeleton, cn, ErrorState, Loading } from '@aptura/ui';
import {
  Component,
  createContext,
  lazy,
  Suspense,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { Page, PageProps } from './pages';
import { PRODUCT } from './site';

export const PageFocus = createContext<{ pathname?: string }>({});

export function PageFrame({
  pathname,
  title,
  tabs,
  children,
}: {
  pathname: string;
  title: string;
  /** Sibling pages, shown as a tab bar under the heading. Its line replaces the heading's. */
  tabs?: ReactNode;
  children: ReactNode;
}) {
  const previous = useContext(PageFocus);
  const heading = useRef<HTMLHeadingElement>(null);

  useLayoutEffect(() => {
    document.title = `${title} | ${PRODUCT}`;
    const changed = previous.pathname !== undefined && previous.pathname !== pathname;
    previous.pathname = pathname;
    if (!changed) return;
    const target = heading.current;
    if (!target) return;
    const main = target.closest('main');
    const finishFocus = () => {
      main?.removeEventListener('focus', finishFocus);
      target.focus();
    };
    // The mobile menu focuses main on close. Keep the heading as the destination.
    main?.addEventListener('focus', finishFocus, { once: true });
    target.focus();
    const timer = setTimeout(() => main?.removeEventListener('focus', finishFocus), 250);
    return () => {
      clearTimeout(timer);
      main?.removeEventListener('focus', finishFocus);
    };
  }, [pathname, previous, title]);

  return (
    <>
      <h1
        ref={heading}
        tabIndex={-1}
        data-page-heading
        className={cn(
          'font-heading text-title text-balance wrap-anywhere motion-safe:animate-enter',
          tabs === undefined ? 'border-b border-line pb-5' : '-mb-2',
        )}
      >
        {title}
      </h1>
      {tabs}
      {children}
    </>
  );
}

export function PageLoading({ title }: { title: string }) {
  return (
    <Loading label={`Loading ${title.toLowerCase()}…`}>
      <CardSkeleton />
    </Loading>
  );
}

class ModuleLoadError extends Error {}

export class PageBoundary extends Component<
  {
    fallback: (failedImport: boolean) => ReactNode;
    children: ReactNode;
  },
  { failed: boolean; failedImport: boolean }
> {
  override state = { failed: false, failedImport: false };

  static getDerivedStateFromError(error: unknown) {
    return { failed: true, failedImport: error instanceof ModuleLoadError };
  }

  override render() {
    return this.state.failed ? this.props.fallback(this.state.failedImport) : this.props.children;
  }
}

export function RouteContent({ page, params }: { page: Page } & PageProps) {
  const createView = () => ({
    key: crypto.randomUUID(),
    View: lazy(() =>
      page.load().catch(() => {
        throw new ModuleLoadError();
      }),
    ),
  });
  const [{ key, View }, setView] = useState(createView);
  return (
    <PageBoundary
      key={key}
      fallback={(failedImport) =>
        failedImport ? (
          <>
            <ErrorState message="We could not download this page. Reload the app to get the latest version." />
            <Button className="self-center" onClick={() => window.location.reload()}>
              Reload app
            </Button>
          </>
        ) : (
          <ErrorState
            message="We could not load this page."
            onRetry={() => setView(createView())}
          />
        )
      }
    >
      <Suspense fallback={<PageLoading title={page.title} />}>
        <View params={params} />
      </Suspense>
    </PageBoundary>
  );
}
