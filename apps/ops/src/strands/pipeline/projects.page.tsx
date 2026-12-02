import type { PageProps } from '../../pages';
import { PageSlot } from '../../slots';

/** The project list, with its ranking and staffing links, comes from the slot. */
export default function Page({ params }: PageProps) {
  return <PageSlot name="projects" params={params} />;
}
