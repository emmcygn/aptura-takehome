import { EmptyState } from '@aptura/ui';
import type { PageProps } from '../../pages';
import { PageSlot } from '../../slots';

export default function Page({ params }: PageProps) {
  return (
    <>
      <EmptyState title="There are no applications to review right now." titleAs="p" />
      <PageSlot name="applicants" params={params} />
    </>
  );
}
