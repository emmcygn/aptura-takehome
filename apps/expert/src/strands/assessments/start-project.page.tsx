import { useLocation } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import type { PageProps } from '../../pages';
import { assessmentConsent } from '../../return-path';
import { ButtonLink } from '@aptura/ui';
import { isUuid } from './format';
import { LostAnswersNotice } from './parts';

function WithNotice({ children }: { children: ReactNode }) {
  return (
    <>
      <LostAnswersNotice />
      {children}
    </>
  );
}

export default function StartProject({ params }: PageProps) {
  const search = useLocation({ select: (location) => location.searchStr });
  const projectId = params['projectId'];
  const assessmentId = params['assessmentId'];
  const consent = assessmentConsent(new URLSearchParams(search));
  if (!consent || (consent.consentKind !== 'offer' && consent.consentKind !== 'invitation')) {
    return (
      <WithNotice>
        <p>This assessment link is incomplete. Open the assessment from your project or offer.</p>
      </WithNotice>
    );
  }
  if (!isUuid(projectId) || !isUuid(assessmentId)) {
    return (
      <WithNotice>
        <p>This project assessment is unavailable. Open it from your project or offer.</p>
      </WithNotice>
    );
  }
  // Project tests are not open yet. This page sends no assessment request at all: nothing here
  // starts an attempt, reads the test or asks for extra time.
  return (
    <WithNotice>
      <p>Project tests aren&apos;t available yet.</p>
      <ButtonLink href="/assessments">Back to My assessments</ButtonLink>
    </WithNotice>
  );
}
