import { useState } from 'react';
import { OffersSection } from './offers-section';
import { ProofSection } from './proof';

/** Offers come first. The identity check and agreement open after one is accepted. */
export default function OnboardingSlot() {
  // A saved offer answer can change which steps are open, so the proof section checks again.
  const [answered, setAnswered] = useState(0);
  return (
    <div className="flex min-w-0 flex-col gap-stack">
      <OffersSection onAnswered={setAnswered} />
      <ProofSection savedAnswers={answered} />
    </div>
  );
}
