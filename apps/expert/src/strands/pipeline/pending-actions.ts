/** One thing the expert has to do next, shown as a card with one button. */
export type PendingAction = {
  id: string;
  title: string;
  text: string;
  button: string;
  /** Names the card for screen readers, so many "Continue" buttons are told apart. */
  label: string;
  href: string;
  /** A second, quicker answer done in place, such as "Yes, still right". */
  confirm?: 'availability';
};

type Kind = { state: string; nextAction: string | null; canContinue: boolean };
export type Sources = {
  offers?: { id: string; status: string; jobTitle: string | null }[];
  proof?: { identity: Kind; contract: Kind & { missingDetails: boolean; available: boolean } };
  invitations?: { id: string; status: string; open: boolean; projectName: string }[];
  steps?: { applicationStepId: string; title: string; stepState: string; startPath: string }[];
  applications?: { id: string; status: string; jobTitle: string }[];
  payout?: { status: string; waitingOn: string | null };
  /** `stale`: never set, or last confirmed more than 30 days ago. */
  availability?: { stale: boolean };
};

/** Whether the person still has to start or carry on with this check. */
function isOpen({ state, nextAction, canContinue }: Kind): boolean {
  if (state === 'open' || state === 'waiting') return canContinue && nextAction !== null;
  if (state === 'starting' || state === 'none' || state === 'expired') return nextAction !== null;
  return false;
}

/**
 * Most urgent first: an offer that can expire, then the checks that unlock work, then invites and
 * quizzes, then half-finished applications, then getting paid.
 */
export function buildActions(sources: Sources): PendingAction[] {
  const actions: PendingAction[] = [];
  for (const offer of sources.offers ?? []) {
    if (offer.status !== 'sent') continue;
    const name = offer.jobTitle ?? 'a project';
    actions.push({
      id: `offer-${offer.id}`,
      title: 'Answer your offer',
      text: `You have an offer for ${name}. Say yes or no when you’re ready.`,
      button: 'View offer',
      label: `View your offer for ${name}`,
      href: '/onboarding',
    });
  }
  const proof = sources.proof;
  if (proof !== undefined && isOpen(proof.contract) && proof.contract.available) {
    const details = proof.contract.missingDetails;
    actions.push({
      id: 'terms',
      title: details ? 'Add your details to sign' : 'Sign your terms',
      text: details
        ? 'Add your legal name and country, then you can sign.'
        : 'Read and sign the terms for your project. It takes a couple of minutes.',
      button: details ? 'Add details' : 'Sign terms',
      label: details ? 'Add your details so you can sign' : 'Sign your terms',
      href: details ? '/profile' : '/onboarding',
    });
  }
  if (proof !== undefined && isOpen(proof.identity)) {
    actions.push({
      id: 'identity',
      title: 'Check your identity',
      text: 'A quick check keeps your data and your pay protected.',
      button: 'Start check',
      label: 'Start your identity check',
      href: '/onboarding',
    });
  }
  for (const invite of sources.invitations ?? []) {
    if (invite.status !== 'pending' || !invite.open) continue;
    actions.push({
      id: `invite-${invite.id}`,
      title: 'You’ve been invited to a project',
      text: `${invite.projectName} matches your field. See the details and answer.`,
      button: 'View invite',
      label: `View your invite to ${invite.projectName}`,
      href: '/projects',
    });
  }
  for (const step of sources.steps ?? []) {
    if (step.stepState !== 'available' && step.stepState !== 'in_progress') continue;
    const started = step.stepState === 'in_progress';
    actions.push({
      id: `step-${step.applicationStepId}`,
      title: started ? 'Finish your quiz' : 'Take your quiz',
      text: `${step.title}. Your answers show the team your judgment.`,
      button: started ? 'Continue quiz' : 'Start quiz',
      label: `${started ? 'Continue' : 'Start'} the quiz ${step.title}`,
      href: step.startPath,
    });
  }
  for (const application of sources.applications ?? []) {
    if (application.status !== 'draft') continue;
    actions.push({
      id: `application-${application.id}`,
      title: 'Finish your application',
      text: `Your application for ${application.jobTitle} isn’t sent yet.`,
      button: 'Continue application',
      label: `Continue your application for ${application.jobTitle}`,
      href: `/applications/${application.id}`,
    });
  }
  const payout = sources.payout;
  if (
    payout !== undefined &&
    (payout.status === 'needs_attention' ||
      (payout.status === 'not_started' && payout.waitingOn !== null))
  ) {
    const returned = payout.status === 'needs_attention';
    actions.push({
      id: 'bank',
      title: returned ? 'Check your bank details' : 'Add your bank details',
      text: returned
        ? 'Your bank sent a payment back. Update your details and we’ll send it again.'
        : 'Add them once and you’re paid every week.',
      button: returned ? 'Check details' : 'Add bank details',
      label: returned ? 'Check your bank details' : 'Add your bank details',
      href: '/payments',
    });
  }
  if (sources.availability?.stale === true) {
    actions.push({
      id: 'availability',
      title: 'Is your availability still right?',
      text: 'We use it to suggest you for projects. Confirm it or change it in a minute.',
      button: 'Update',
      label: 'Update your availability',
      href: '/profile#availability',
      confirm: 'availability',
    });
  }
  return actions;
}
