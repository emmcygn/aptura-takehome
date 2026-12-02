// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import OnboardingSlot from './onboarding.slot';

vi.mock('./offers-section', () => ({ OffersSection: () => null }));
const proofKinds = vi.hoisted(() => [] as unknown[]);
vi.mock('./proof', () => ({
  ProofSection: ({ kinds }: { kinds?: unknown }) => {
    proofKinds.push(kinds);
    return null;
  },
}));

afterEach(cleanup);

// Swarm minor 11: a new expert's Onboarding page was a heading and nothing else.
it('says why there is nothing to do when no section has anything to show', () => {
  render(<OnboardingSlot />);
  const hint = screen.getByTestId('onboarding-empty');
  expect(hint.textContent).toContain('Nothing to do here yet');
  // The hint shows through CSS (peer-empty) only while the sections are empty.
  expect(hint.previousElementSibling?.childElementCount).toBe(0);
  expect(hint.className).toContain('peer-empty:block');
});

it('keeps only the agreement here, and links to Profile for the identity check', () => {
  proofKinds.length = 0;
  render(<OnboardingSlot />);
  expect(proofKinds.at(-1)).toEqual(['contract']);
  const line = screen.getByTestId('onboarding-id-check-link');
  expect(within(line).getByRole('link', { name: 'Profile → ID check' }).getAttribute('href')).toBe(
    '/profile/id-check',
  );
});
