import { useLocation } from '@tanstack/react-router';
import type { PageProps } from '../../pages';
import { assessmentConsent } from '../../return-path';
import { PracticeStart, validPracticeId } from './start-step.practice';

export default function StartProject({ params }: PageProps) {
  const search = useLocation({ select: (location) => location.searchStr });
  const projectId = params['projectId'];
  const assessmentId = params['assessmentId'];
  const consent = assessmentConsent(new URLSearchParams(search));
  if (!consent || (consent.consentKind !== 'offer' && consent.consentKind !== 'invitation')) {
    return (
      <p>This assessment link is incomplete. Open the assessment from your project or offer.</p>
    );
  }
  if (!validPracticeId(projectId) || !validPracticeId(assessmentId)) {
    return <p>This project assessment is unavailable. Open it from your project or offer.</p>;
  }
  return (
    <PracticeStart
      key={`${projectId}:${assessmentId}:${consent.consentKind}:${consent.consentId}`}
      target={{
        kind: 'project_requirement',
        projectId,
        assessmentId,
        consent: { kind: consent.consentKind, id: consent.consentId },
      }}
    />
  );
}
