import { EmptyState } from '@aptura/ui';
import type { PageProps } from '../../pages';
import { PageSlot } from '../../slots';

export default function Page({ params }: PageProps) {
  return (
    <>
      <EmptyState title="Projects you join will appear here." titleAs="p" />
      <PageSlot name="projects" params={params} />
    </>
  );
}
