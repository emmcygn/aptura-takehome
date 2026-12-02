import { useState } from 'react';
import { OffersSection } from './offers-section';
import { ProofSection } from './proof';

/** Offers come first. The identity check and agreement open after one is accepted. */
export default function OnboardingSlot() {
  // A saved offer answer can change which steps are open, so the proof section checks again.
  const [answered, setAnswered] = useState(0);
  // Both sections render nothing until there is an offer. Then the page said
  // nothing at all under its heading (swarm minor 11), so say why.
  return (
    <>
      <div className="peer flex min-w-0 flex-col gap-stack">
        <OffersSection onAnswered={setAnswered} />
        <ProofSection savedAnswers={answered} />
      </div>
      <p className="hidden text-ink-muted peer-empty:block" data-testid="onboarding-empty">
        Nothing to do here yet. When you get an offer, you can answer it and finish your checks
        here.
      </p>
    </>
  );
}
