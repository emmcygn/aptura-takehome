import { buildActions, type Sources } from './pending-actions';

export type StepState = 'needs_refresh' | 'todo' | 'in_progress' | 'waiting' | 'done';

export type SetupStep = {
  id: string;
  title: string;
  state: StepState;
  why: string;
  unlock: string;
  button?: string;
  href?: string;
  confirm?: 'availability';
  time?: string;
};

export type SetupSummary = {
  availability: { state: string; confirmedAt: string | Date | null };
  identity: { state: string };
  bank: { state: string };
  terms: { state: string };
  projectTests?: readonly {
    id: string;
    title: string;
    jobTitle: string;
    state: string;
    startPath: string;
  }[];
};

export type SetupInvitation = {
  id: string;
  status: string;
  open: boolean;
  projectName: string;
  expiresAt?: string | Date;
};

export type SetupAssessment = {
  applicationStepId: string;
  title: string;
  jobTitle?: string;
  stepState: string;
  startPath: string;
};

export type SetupJob = {
  title: string;
  estimateMinor: number | null;
  estimateCurrency: string | null;
};

const RANK: Record<StepState, number> = {
  needs_refresh: 0,
  todo: 1,
  in_progress: 2,
  waiting: 3,
  done: 4,
};

const money = (minor: number, currency: string) =>
  new Intl.NumberFormat('en-GB', {
    style: 'currency',
    currency,
    maximumFractionDigits: 0,
  }).format(Math.floor(minor / 100));

export function potentialUnlock(totalMinor: number, currency: string): string {
  return `Needed before you can be paid (up to ${money(totalMinor, currency)})`;
}

function availabilityStep(setup: SetupSummary): SetupStep {
  const stale = setup.availability.state === 'stale';
  return {
    id: 'availability',
    title: 'Availability',
    state: setup.availability.state === 'current' ? 'done' : stale ? 'needs_refresh' : 'todo',
    why: stale ? 'Your availability is over 30 days old.' : 'Tell us when you can take on work.',
    unlock: 'So we only offer work that fits your hours',
    button: stale ? 'Confirm' : 'Add availability',
    href: '/profile/availability',
    ...(stale ? { confirm: 'availability' as const } : {}),
    time: '1 min',
  };
}

function identityStep(setup: SetupSummary, potentialMinor: number, currency: string): SetupStep {
  const state = setup.identity.state;
  if (state === 'current') {
    return {
      id: 'identity',
      title: 'ID check',
      state: 'done',
      why: 'Your identity is verified.',
      unlock: potentialUnlock(potentialMinor, currency),
    };
  }
  if (state === 'rejected') {
    return {
      id: 'identity',
      title: 'ID check',
      state: 'waiting',
      why: 'Our team is checking this.',
      unlock: potentialUnlock(potentialMinor, currency),
    };
  }
  const pending = state === 'pending' || state === 'pending_input' || state === 'pending_review';
  return {
    id: 'identity',
    title: 'ID check',
    state: state === 'expired' ? 'needs_refresh' : pending ? 'in_progress' : 'todo',
    why:
      state === 'expired'
        ? 'Your last check has expired.'
        : pending
          ? 'Finish the check you started.'
          : 'Verify who you are before starting paid work.',
    unlock: potentialUnlock(potentialMinor, currency),
    button: pending ? 'Continue' : 'Verify',
    href: '/profile/id-check',
    time: '3 min',
  };
}

function bankStep(setup: SetupSummary, potentialMinor: number, currency: string): SetupStep {
  const ready = setup.bank.state === 'ready';
  const refresh = setup.bank.state === 'needs_attention';
  return {
    id: 'bank',
    title: 'Bank details',
    state: ready ? 'done' : refresh ? 'needs_refresh' : 'todo',
    why: refresh ? 'Your bank needs updated details.' : 'Add them once so we can pay you.',
    unlock: potentialUnlock(potentialMinor, currency),
    button: refresh ? 'Check details' : 'Add details',
    href: '/payments',
    time: '3 min',
  };
}

/** Builds and orders the cards without React, so the unlock and progress rules stay deterministic. */
export function buildSetupSteps(input: {
  setup: SetupSummary;
  invitations?: readonly SetupInvitation[];
  assessments?: readonly SetupAssessment[];
  jobs?: readonly SetupJob[];
  offers?: Sources['offers'];
  potentialMinor?: number;
  currency?: string;
}): SetupStep[] {
  const currency = input.currency ?? 'GBP';
  const potentialMinor = input.potentialMinor ?? 0;
  const steps: SetupStep[] = [];

  // Offers use the established action builder, including its wording and target.
  for (const action of buildActions({ offers: input.offers })) {
    steps.push({
      id: action.id,
      title: action.title,
      state: 'todo',
      why: action.text,
      unlock: 'Unlocks this project',
      button: action.button,
      href: action.href,
    });
  }
  for (const invite of input.invitations ?? []) {
    if (invite.status !== 'pending' || !invite.open) continue;
    steps.push({
      id: `invite-${invite.id}`,
      title: 'Accept invite',
      state: 'todo',
      why: invite.expiresAt
        ? `Respond by ${new Date(invite.expiresAt).toLocaleDateString('en-GB')}.`
        : `Respond to ${invite.projectName}.`,
      unlock: `Unlocks ${invite.projectName}`,
      button: 'Accept invite',
      href: '/projects',
    });
  }

  steps.push(availabilityStep(input.setup));
  steps.push(identityStep(input.setup, potentialMinor, currency));
  steps.push(bankStep(input.setup, potentialMinor, currency));

  const showTerms =
    input.setup.terms.state === 'signed' ||
    (input.offers ?? []).some(({ status }) => status === 'sent' || status === 'accepted') ||
    (input.invitations ?? []).some(({ status }) => status === 'accepted');
  if (showTerms) {
    const signed = input.setup.terms.state === 'signed';
    steps.push({
      id: 'terms',
      title: 'Terms',
      state: signed ? 'done' : 'todo',
      why: signed ? 'Your terms are signed.' : 'Read and sign your terms.',
      unlock: 'Unlocks starting paid work',
      ...(!signed ? { button: 'Sign terms', href: '/onboarding', time: '2 min' } : {}),
    });
  }

  const assessments = [
    ...(input.assessments ?? []),
    ...(input.setup.projectTests ?? []).map((test) => ({
      applicationStepId: test.id,
      title: test.title,
      jobTitle: test.jobTitle,
      stepState: test.state,
      startPath: test.startPath,
    })),
  ];
  for (const assessment of assessments) {
    if (!['available', 'in_progress', 'waiting'].includes(assessment.stepState)) continue;
    const estimate = (input.jobs ?? []).find(({ title }) => title === assessment.jobTitle);
    const unlock =
      estimate?.estimateMinor != null && estimate.estimateCurrency != null
        ? `Unlocks ${money(estimate.estimateMinor, estimate.estimateCurrency)}`
        : 'Unlocks this job';
    steps.push({
      id: `test-${assessment.applicationStepId}`,
      title: assessment.jobTitle ? `Test for ${assessment.jobTitle}` : assessment.title,
      state:
        assessment.stepState === 'waiting'
          ? 'waiting'
          : assessment.stepState === 'in_progress'
            ? 'in_progress'
            : 'todo',
      why: 'Show the team your judgment.',
      unlock,
      ...(assessment.stepState === 'waiting'
        ? {}
        : { button: assessment.stepState === 'in_progress' ? 'Continue' : 'Start' }),
      href: assessment.startPath,
      time: '25 min',
    });
  }

  return steps
    .map((step, index) => ({ step, index }))
    .sort((a, b) => RANK[a.step.state] - RANK[b.step.state] || a.index - b.index)
    .map(({ step }) => step);
}

export function setupProgress(steps: readonly SetupStep[]) {
  return { done: steps.filter(({ state }) => state === 'done').length, total: steps.length };
}

export function setupLead(steps: readonly SetupStep[]): string {
  if (steps.length > 0 && steps.every(({ state }) => state === 'done')) {
    return "You're ready to be paid. We pay once, when the work is complete.";
  }
  const refresh = steps.filter(({ state }) => state === 'needs_refresh').length;
  if (refresh > 0)
    return `${refresh} ${refresh === 1 ? 'thing' : 'things'} to refresh, then you're ready to be paid.`;
  const open = steps.filter(({ state }) => state !== 'done').length;
  return `${open} ${open === 1 ? 'step' : 'steps'} and you're ready to be paid.`;
}
