import { EmptyState } from '@aptura/ui';
import type { PageProps } from '../../pages';
import { PageSlot } from '../../slots';

export default function Page({ params }: PageProps) {
  return (
    <>
      <EmptyState title="There are no profile details to show yet." titleAs="p" />
      <PageSlot name="profile" params={params} />
    </>
  );
}
