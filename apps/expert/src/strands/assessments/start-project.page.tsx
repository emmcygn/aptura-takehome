import { EmptyState } from '@aptura/ui';
import { useLocation } from '@tanstack/react-router';
import { assessmentConsent } from '../../return-path';

export default function StartProject() {
  const search = useLocation({ select: (location) => location.searchStr });
  return (
    <EmptyState
      title={
        assessmentConsent(new URLSearchParams(search))
          ? 'This assessment is unavailable right now.'
          : 'This assessment link is incomplete. Open the assessment from your project or offer.'
      }
      titleAs="p"
    />
  );
}
