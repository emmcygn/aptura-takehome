import { describe, expect, it } from 'vitest';
import { buildActions } from './pending-actions';

describe('buildActions order', () => {
  it('orders offer, terms, identity, invite, quiz, application, bank', () => {
    const open = { state: 'none', nextAction: 'start', canContinue: false };
    const ids = buildActions({
      offers: [{ id: 'o', status: 'sent', jobTitle: null }],
      proof: {
        identity: open,
        contract: { ...open, missingDetails: false, available: true },
      },
      invitations: [{ id: 'i', status: 'pending', open: true, projectName: 'P' }],
      steps: [{ applicationStepId: 's', title: 'Q', stepState: 'available', startPath: '/x' }],
      applications: [{ id: 'a', status: 'draft', jobTitle: 'J' }],
      payout: { status: 'needs_attention', waitingOn: null },
    }).map((action) => action.id);
    expect(ids).toEqual([
      'offer-o',
      'terms',
      'identity',
      'invite-i',
      'step-s',
      'application-a',
      'bank',
    ]);
  });

  it('asks to verify identity only when a job requires it and no valid check is approved', () => {
    const contract = {
      state: 'current',
      nextAction: 'none',
      canContinue: false,
      missingDetails: false,
      available: true,
    };
    const identityCard = (identity: {
      state: string;
      nextAction: string | null;
      canContinue: boolean;
    }) =>
      buildActions({ proof: { identity, contract } }).find((action) => action.id === 'identity');
    // Required (the API offers Start) and never done.
    expect(identityCard({ state: 'none', nextAction: 'start', canContinue: false })).toMatchObject({
      title: 'Verify your identity',
      button: 'Start check',
      href: '/profile/id-check',
    });
    // Required again because the approved one lapsed.
    expect(
      identityCard({ state: 'expired', nextAction: 'start', canContinue: false })?.text,
    ).toMatch(/expired/);
    // Started and still open.
    expect(
      identityCard({ state: 'open', nextAction: 'continue', canContinue: true }),
    ).toMatchObject({
      button: 'Continue check',
    });
    // Not required: no job needs it, so the API offers nothing.
    expect(identityCard({ state: 'none', nextAction: 'none', canContinue: false })).toBeUndefined();
    expect(
      identityCard({ state: 'expired', nextAction: 'none', canContinue: false }),
    ).toBeUndefined();
    // Approved and still valid, refused (our team decides), or handed in and waiting.
    expect(
      identityCard({ state: 'current', nextAction: 'none', canContinue: false }),
    ).toBeUndefined();
    expect(
      identityCard({ state: 'rejected', nextAction: 'wait_for_team', canContinue: false }),
    ).toBeUndefined();
    expect(
      identityCard({ state: 'waiting', nextAction: 'check_again', canContinue: true }),
    ).toBeUndefined();
  });

  it('skips answered offers, closed invites, locked quizzes and a ready payout', () => {
    expect(
      buildActions({
        offers: [{ id: 'o', status: 'accepted', jobTitle: null }],
        invitations: [{ id: 'i', status: 'pending', open: false, projectName: 'P' }],
        steps: [{ applicationStepId: 's', title: 'Q', stepState: 'locked', startPath: '/x' }],
        applications: [{ id: 'a', status: 'submitted', jobTitle: 'J' }],
        payout: { status: 'ready', waitingOn: null },
      }),
    ).toEqual([]);
  });
});
