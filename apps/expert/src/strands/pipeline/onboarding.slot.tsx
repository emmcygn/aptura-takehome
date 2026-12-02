import { TextLink } from '@aptura/ui';
import { useState } from 'react';
import { OffersSection } from './offers-section';
import { ProofSection } from './proof';

/**
 * Offers come first, then the agreement once one is accepted. The identity check lives under
 * Profile → ID check, so this page only links there.
 */
export default function OnboardingSlot() {
  // A saved offer answer can change which steps are open, so the proof section checks again.
  const [answered, setAnswered] = useState(0);
  // Both sections render nothing until there is an offer. Then the page said
  // nothing at all under its heading (swarm minor 11), so say why.
  return (
    <>
      <div className="peer flex min-w-0 flex-col gap-stack">
        <OffersSection onAnswered={setAnswered} />
        <ProofSection savedAnswers={answered} kinds={['contract']} />
      </div>
      <p className="hidden text-ink-muted peer-empty:block" data-testid="onboarding-empty">
        Nothing to do here yet. When you get an offer, you can answer it and sign your agreement
        here.
      </p>
      <p data-testid="onboarding-id-check-link">
        Your identity check is under{' '}
        <TextLink href="/profile/id-check">Profile → ID check</TextLink>.
      </p>
    </>
  );
}
