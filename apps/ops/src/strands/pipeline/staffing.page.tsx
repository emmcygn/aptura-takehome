import { EmptyState } from '@aptura/ui';
import type { PageProps } from '../../pages';
import { PageSlot } from '../../slots';

export default function Staffing({ params }: PageProps) {
  return (
    <>
      <EmptyState title="Staffing is unavailable right now." titleAs="p" />
      <section aria-label="Candidate ranking">
        <PageSlot name="staffing-ranking" params={params} />
      </section>
    </>
  );
}
