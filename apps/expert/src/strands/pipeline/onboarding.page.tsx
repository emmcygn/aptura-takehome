import type { PageProps } from '../../pages';
import { PageSlot } from '../../slots';

/** Each section shows its own steps. This page can't tell if every section is empty. */
export default function Page({ params }: PageProps) {
  return <PageSlot name="onboarding" params={params} />;
}
