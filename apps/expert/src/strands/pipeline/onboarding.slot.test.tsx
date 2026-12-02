// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import OnboardingSlot from './onboarding.slot';

vi.mock('./offers-section', () => ({ OffersSection: () => null }));
vi.mock('./proof', () => ({ ProofSection: () => null }));

// Swarm minor 11: a new expert's Onboarding page was a heading and nothing else.
it('says why there is nothing to do when no section has anything to show', () => {
  render(<OnboardingSlot />);
  const hint = screen.getByTestId('onboarding-empty');
  expect(hint.textContent).toContain('Nothing to do here yet');
  // The hint shows through CSS (peer-empty) only while the sections are empty.
  expect(hint.previousElementSibling?.childElementCount).toBe(0);
  expect(hint.className).toContain('peer-empty:block');
});
