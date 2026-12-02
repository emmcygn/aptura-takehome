import { useLocation } from '@tanstack/react-router';
import type { PageProps } from '../../pages';
import { MatchingSection } from './matching-section';

export default function Matching({ params }: PageProps) {
  const { pathname } = useLocation();
  return <MatchingSection projectId={params.projectId} currentPath={pathname} />;
}
