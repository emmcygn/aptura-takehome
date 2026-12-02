import { useLocation } from '@tanstack/react-router';
import type { PageProps } from '../../pages';
import { MatchingSection } from './matching-section';

/** Strand 1's staffing page shows the ranking here. It passes `params.projectId`. */
export default function StaffingRanking({ params }: PageProps) {
  const { pathname } = useLocation();
  return <MatchingSection projectId={params.projectId} currentPath={pathname} />;
}
