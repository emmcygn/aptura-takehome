import { EmptyState } from '@aptura/ui';
import type { PageProps } from '../../pages';
import { PageSlot } from '../../slots';

export default function Page({ params }: PageProps) {
  return (
    <>
      <EmptyState title="You have no onboarding steps to complete right now." titleAs="p" />
      <PageSlot name="onboarding" params={params} />
    </>
  );
}
