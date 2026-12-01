import { Badge, Button, TextLink, formatDate, formatPay, type BadgeTone } from '@aptura/ui';
import { plural, safeAppPath, timeZone } from './talent-support';
import type { StaffingCheck } from './talent-types';

type Blocker = Extract<StaffingCheck, { status: 'not_eligible' }>['reason'];

/** Plain-English reasons someone can't be staffed. Every blocker the API can send is here. */
export const BLOCKER_LABELS = {
  account_inactive: "Their account isn't active.",
  pool_paused: 'They are paused in the expert pool.',
  pool_blocked: 'They are blocked from the expert pool.',
  project_not_active: "This project isn't active right now.",
  no_ready_application: "They don't have a ready application for this project.",
  already_agreed: 'They have already agreed terms for this project.',
  invitation_terms_differ: "The invitation terms don't match the terms they agreed.",
  hours_unavailable: "They don't have enough free hours.",
  test_unavailable: "A test they need isn't available.",
  project_full: 'The project already has all the people it needs.',
  invitations_unavailable: "Invitations aren't available yet.",
  terms_unavailable: "Pay terms aren't set up for this project yet.",
  terms_changed: 'The terms changed since this was checked. Check again.',
  selection_changed: 'Their application changed since this was checked. Check again.',
  headcount_changed: "The project's headcount changed since this was checked. Check again.",
  result_updating: 'A recent result is still being saved. Check again in a moment.',
} satisfies Record<Blocker, string>;

const RENEWAL_STEPS = { identity: 'identity check', contract: 'contract' } as const;

type Shown = { label: string; tone: BadgeTone; detail: string };

/** Words for a check. `null` means we don't know this status, so we say so. */
function describeStaffing(check: StaffingCheck): Shown | null {
  switch (check.status) {
    case 'can_assign_now':
      return {
        label: 'Ready to assign',
        tone: 'success',
        detail: 'Everything needed is in place. Staffing itself is done on the staffing page.',
      };
    case 'can_invite':
      return {
        label: 'Ready to invite',
        tone: 'success',
        detail: 'They can be invited from the staffing page.',
      };
    case 'needs_consent':
      return {
        label: 'Needs offer consent',
        tone: 'warning',
        detail: 'The expert has to accept offer terms for this project first.',
      };
    case 'already_invited':
      return { label: 'Already invited', tone: 'info', detail: 'They have an open invitation.' };
    case 'already_assigned':
      return { label: 'Already assigned', tone: 'info', detail: 'They are on this project.' };
    case 'needs_test':
      return {
        label: 'Needs a test first',
        tone: 'warning',
        detail: `They need to finish ${plural(check.assessmentIds.length, 'test')} for this project.`,
      };
    case 'needs_renewal': {
      const steps = check.steps.map((step) => RENEWAL_STEPS[step]).join(' and ');
      return {
        label: 'Needs renewal',
        tone: 'warning',
        detail: steps ? `Needs renewing: ${steps}.` : 'Something they signed needs renewing.',
      };
    }
    case 'not_eligible':
      return check.reason === 'project_full'
        ? { label: 'Project is full', tone: 'neutral', detail: BLOCKER_LABELS.project_full }
        : {
            label: "Can't be staffed yet",
            tone: 'neutral',
            detail: Object.hasOwn(BLOCKER_LABELS, check.reason)
              ? BLOCKER_LABELS[check.reason]
              : 'Something stops them being staffed right now. Open the staffing page to see what.',
          };
    default:
      return null;
  }
}

/** A value we can show, or `null` when the data is not something we can format. */
function attempt(format: () => string): string | null {
  try {
    return format();
  } catch {
    return null;
  }
}

type Terms = Extract<StaffingCheck, { status: 'can_assign_now' }>['consent']['terms'];

function Accepted({
  terms,
  headcount,
}: {
  terms: Terms;
  headcount: { active: number; target: number | null };
}) {
  const pay = attempt(() =>
    formatPay({ rateMinor: terms.rateMinor, currency: terms.currency, rateUnit: terms.rateUnit }),
  );
  const starts = terms.startsOn
    ? attempt(() => formatDate(terms.startsOn ?? '', { timeZone: timeZone() }))
    : null;
  const perVolume = terms.rateUnit === 'task' || terms.rateUnit === 'case';
  return (
    <div className="mt-2 flex flex-col gap-0.5">
      <p>
        <span className="text-ink-muted">Accepted terms: </span>
        <strong className="font-semibold">{pay ?? "Pay can't be shown"}</strong>
        {terms.hoursPerWeek !== null && `, ${plural(terms.hoursPerWeek, 'hour')} a week`}
        {starts && `, starting ${starts}`}
      </p>
      {perVolume && <p className="text-ink-muted">This doesn't promise an amount of work.</p>}
      <p className="text-ink-muted">
        {headcount.target === null
          ? `${plural(headcount.active, 'person', 'people')} on this project so far.`
          : `${headcount.active} of ${plural(headcount.target, 'place')} filled.`}
      </p>
    </div>
  );
}

/**
 * What staffing says about one person. It reads only the staffing check, so a person's rank,
 * group or hours can never change what it says.
 */
export function StaffingStatus({
  check,
  currentPath,
  onRetry,
}: {
  check: StaffingCheck;
  currentPath: string;
  onRetry: () => unknown;
}) {
  const shown = describeStaffing(check);
  if (!shown) return <StaffingUnavailable onRetry={onRetry} />;
  const path = safeAppPath(check.staffingUrl);
  const here = path !== null && new URL(path, location.origin).pathname === currentPath;
  const terms =
    (check.status === 'can_assign_now' || check.status === 'not_eligible') && 'consent' in check
      ? check
      : null;
  return (
    <div
      className="mt-3 rounded-md border border-line p-3 text-sm"
      aria-label="Staffing status"
      role="group"
    >
      <p className="flex flex-wrap items-center gap-2">
        <span className="font-medium">Staffing</span>
        <Badge tone={shown.tone}>{shown.label}</Badge>
      </p>
      <p className="mt-1">{shown.detail}</p>
      {terms && <Accepted terms={terms.consent.terms} headcount={terms.headcount} />}
      {path === null ? null : here ? (
        <p className="mt-2 text-ink-muted">You can continue on this staffing page.</p>
      ) : (
        <p className="mt-2">
          <TextLink href={path}>Open the staffing page</TextLink>
        </p>
      )}
    </div>
  );
}

export function StaffingUnavailable({ onRetry }: { onRetry?: () => unknown }) {
  return (
    <div
      className="mt-3 rounded-md border border-line p-3 text-sm"
      role="group"
      aria-label="Staffing status"
    >
      <p className="flex flex-wrap items-center gap-2">
        <span className="font-medium">Staffing</span>
        <Badge tone="warning">Can't be checked right now</Badge>
      </p>
      {onRetry && (
        <Button className="mt-2" size="sm" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}

export function StaffingChecking() {
  return <p className="mt-3 text-sm text-ink-muted">Checking staffing…</p>;
}
