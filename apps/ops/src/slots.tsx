import { lazy, Suspense, useEffect, useState, type ComponentType } from 'react';
import type { PageProps } from './pages';
import { PageBoundary } from './page-view';

const extensions = Object.entries(
  import.meta.glob<{ default: ComponentType<PageProps> }>('./strands/*/*.slot.tsx'),
).map(([file, load]) => ({ file, Content: lazy(load) }));

export function NotificationsSlot() {
  const notification = extensions.find(
    ({ file }) => file === './strands/assessments/notifications.slot.tsx',
  );
  if (!notification) return null;
  const { Content } = notification;
  return (
    <PageBoundary fallback={() => null}>
      <Suspense fallback={null}>
        <Content params={{}} />
      </Suspense>
    </PageBoundary>
  );
}

/** A page owner places the slot. Other owners supply a file bearing that name in their folder. */
export function PageSlot({ name, params }: { name: string } & PageProps) {
  return extensions
    .filter(({ file }) => file.endsWith(`/${name}.slot.tsx`) && name !== 'notifications')
    .map(({ file, Content }) => (
      <PageBoundary key={file} fallback={() => <p role="alert">This section is unavailable.</p>}>
        <Suspense fallback={null}>
          <Content params={params} />
        </Suspense>
      </PageBoundary>
    ));
}

type NavBadge = ComponentType<{ report: (count: number | undefined) => void }>;

export function BadgeSource({
  load,
  report,
}: {
  load: () => Promise<{ default: NavBadge }>;
  report: (count: number | undefined) => void;
}) {
  // Keep badge work outside the page boundary. An unavailable page must not break the menu.
  const [Badge, setBadge] = useState<NavBadge>();
  useEffect(() => {
    let active = true;
    void load()
      .then(({ default: NavBadge }) => {
        if (active) setBadge(() => NavBadge);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [load]);
  return Badge ? (
    <PageBoundary fallback={() => null}>
      <Badge report={report} />
    </PageBoundary>
  ) : null;
}
