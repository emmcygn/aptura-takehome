import {
  applicationSteps,
  applications,
  assessmentAttempts,
  contracts,
  contractTemplates,
  identityVerifications,
  jobSteps,
  jobs,
  offers,
  projects,
  users,
  type ApplicationStatus,
  type Db,
} from '@aptura/db';
import { and, asc, desc, eq, ilike, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import {
  clampLimit,
  containsPattern,
  COUNT_CAP,
  keysetAfter,
  keysetKey,
  keysetOrder,
  toPage,
  type Keyset,
} from '../../core/paging.js';
import { MSA_TEMPLATE_KEY } from '../../core/pipeline/proof.js';

/** The project filter lists at most this many projects, by name. */
const PROJECT_OPTIONS_MAX = 500;

/*
 * The stuck board: every application that is still moving through the pipeline,
 * with where it is, how long it has been there, and why it is not moving. All of
 * it comes from rows that already exist, so nothing new is saved. Ops only.
 */

export const BOARD_STAGES = [
  'applied',
  'assessment',
  'identity',
  'offer',
  'contract',
  'ready',
  'staffed',
] as const;
export type BoardStage = (typeof BOARD_STAGES)[number];

/** Why a row is stuck. One code per reason, so each can be tested and nudged on its own. */
export const REASON_CODES = [
  'draft_not_submitted',
  'submitted_no_review',
  'assessment_not_started',
  'quiz_not_submitted',
  'assessment_review',
  'assessment_failed',
  'assessment_waiting_ops',
  'offer_not_sent',
  'offer_unanswered',
  'offer_expired',
  'offer_declined',
  'identity_not_started',
  'identity_pending',
  'identity_failed',
  'identity_expired',
  'contract_not_started',
  'contract_unsigned',
  'contract_declined',
  'contract_voided',
  'contract_signed',
  'ready_not_staffed',
  'staffed',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export type BoardAction =
  /** Queues the reminder email. Safe to click twice. */
  | { kind: 'nudge'; label: string }
  | { kind: 'open_expert'; label: string; href: string }
  | { kind: 'open_application'; label: string; href: string }
  | { kind: 'send_offer'; label: string; href: string }
  | { kind: 'invite_to_project'; label: string; href: string }
  /** Local demo database only. Runs `demo:reset --back 1` for this application. */
  | { kind: 'move_back'; label: string };

export interface BoardRow {
  applicationId: string;
  expertId: string;
  expertName: string;
  jobId: string;
  jobTitle: string;
  projectId: string | null;
  projectName: string | null;
  stage: BoardStage;
  reasonCode: ReasonCode;
  reason: string;
  daysInStage: number;
  stageSince: string;
  actions: BoardAction[];
}

export interface BoardFilter {
  projectId?: string | undefined;
  stage?: BoardStage | undefined;
  minDays?: number | undefined;
  applicationId?: string | undefined;
  /** Expert name or job title. */
  search?: string | undefined;
  /** From the previous page's `nextCursor`. */
  cursor?: string | undefined;
  /** Rows per page (default 50, at most 100). */
  limit?: number | undefined;
}

export interface Board {
  /**
   * Per stage, after the project, days and search filters but before the stage filter.
   * First page only (`null` after), and counted up to `COUNT_CAP` rows in all.
   */
  counts: Record<BoardStage, number> | null;
  /** `false` when counting stopped at `COUNT_CAP`, so the real numbers are higher. */
  countsExact: boolean;
  rows: BoardRow[];
  /** First page only (`[]` after). */
  projects: { id: string; name: string }[];
  /** True only on a local database, where "move back" may run. */
  canMoveBack: boolean;
  /** Pass back as `cursor` for the next page. `null` on the last page. */
  nextCursor: string | null;
}

const DAY_MS = 86_400_000;
/** The longest wait first. Backed by the partial index `applications_board_idx`. */
const BOARD_ORDER: Keyset = {
  sort: applications.statusChangedAt,
  cast: 'timestamptz',
  id: applications.id,
  direction: 'asc',
};

/**
 * The board stage of an application, in SQL, so the stage filter and the counts run in the
 * database. It mirrors `classify` (the tests check they agree): an onboarding application is
 * at "identity" while its job has an identity step and the expert's newest check is not a
 * current approval, and at "contract" after that.
 */
function stageSql(now: Date): SQL<BoardStage> {
  return sql<BoardStage>`CASE
    WHEN ${applications.status} IN ('draft', 'submitted') THEN 'applied'
    WHEN ${applications.status} = 'in_assessment' THEN 'assessment'
    WHEN ${applications.status} IN ('passed', 'offered', 'declined') THEN 'offer'
    WHEN ${applications.status} = 'onboarding'
      AND EXISTS (SELECT 1 FROM ${jobSteps} WHERE ${jobSteps.jobId} = ${applications.jobId} AND ${jobSteps.kind} = 'identity')
      AND NOT EXISTS (
        SELECT 1 FROM (
          SELECT iv.status, iv.expires_at FROM ${identityVerifications} iv
          WHERE iv.expert_id = ${applications.expertId}
          ORDER BY iv.created_at DESC LIMIT 1
        ) newest
        WHERE newest.status = 'approved' AND (newest.expires_at IS NULL OR newest.expires_at > ${now.toISOString()}::timestamptz)
      ) THEN 'identity'
    WHEN ${applications.status} = 'onboarding' THEN 'contract'
    WHEN ${applications.status} = 'ready' THEN 'ready'
    WHEN ${applications.status} = 'staffed' THEN 'staffed'
  END`;
}

const OPEN_STATUSES: readonly ApplicationStatus[] = [
  'draft',
  'submitted',
  'in_assessment',
  'passed',
  'offered',
  'onboarding',
  'ready',
  'staffed',
];

export const wholeDays = (from: Date, now: Date): number =>
  Math.max(0, Math.floor((now.getTime() - from.getTime()) / DAY_MS));

/** "today", "1 day ago", "5 days ago". */
export function ago(from: Date, now: Date): string {
  const days = wholeDays(from, now);
  return days === 0 ? 'today' : days === 1 ? '1 day ago' : `${days} days ago`;
}

const since = (days: number) => (days === 0 ? 'today' : days === 1 ? '1 day' : `${days} days`);

/** A vendor's reason code in plain words: `document_expired` becomes `document expired`. */
export function plainReason(raw: string | null): string {
  const text = (raw ?? '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  return text === '' ? 'no reason given' : text.slice(0, 120);
}

/** Is the database on this machine, and is this not production? Only then may "move back" run. */
export function localDatabase(env: { NODE_ENV: string; DATABASE_URL: string }): boolean {
  if (env.NODE_ENV === 'production') return false;
  const host = URL.parse(env.DATABASE_URL)?.hostname ?? '';
  return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
}

interface Facts {
  now: Date;
  status: ApplicationStatus;
  statusChangedAt: Date;
  daysInStage: number;
  hasIdentityStep: boolean;
  assessmentStep:
    | {
        status: string;
        startedAt: Date | null;
        submittedAt: Date | null;
        statusChangedAt: Date;
      }
    | undefined;
  /** `awaiting: 'ops'` on a submitted attempt means its result is held for review. */
  attempt: { status: string; startedAt: Date; awaiting?: string | null } | undefined;
  offer:
    | {
        status: string;
        sentAt: Date | null;
        expiresAt: Date | null;
        respondedAt: Date | null;
        createdAt: Date;
      }
    | undefined;
  identity:
    | {
        status: string;
        failureReason: string | null;
        createdAt: Date;
        completedAt: Date | null;
        expiresAt: Date | null;
      }
    | undefined;
  contract:
    { status: string; sentAt: Date | null; voidedAt: Date | null; createdAt: Date } | undefined;
}

type Verdict = { stage: BoardStage; code: ReasonCode; reason: string };

/** Where the application is and why it has stopped. Pure: the tests cover each branch. */
export function classify(f: Facts): Verdict | null {
  const { now } = f;
  const days = f.daysInStage;
  switch (f.status) {
    case 'draft':
      return {
        stage: 'applied',
        code: 'draft_not_submitted',
        reason: `Started the application ${ago(f.statusChangedAt, now)}, not submitted`,
      };
    case 'submitted':
      return {
        stage: 'applied',
        code: 'submitted_no_review',
        reason: `Applied ${ago(f.statusChangedAt, now)}, not reviewed yet`,
      };
    case 'in_assessment':
      return assessment(f);
    case 'passed':
      return {
        stage: 'offer',
        code: 'offer_not_sent',
        reason: `Passed ${ago(f.statusChangedAt, now)}, no offer sent`,
      };
    case 'offered': {
      const offer = f.offer;
      if (offer === undefined || offer.status === 'draft') {
        return { stage: 'offer', code: 'offer_not_sent', reason: 'Offer drafted, not sent' };
      }
      const sent = offer.sentAt ?? offer.createdAt;
      if (offer.status === 'expired' || (offer.expiresAt !== null && offer.expiresAt < now)) {
        return {
          stage: 'offer',
          code: 'offer_expired',
          reason: `Offer expired ${ago(offer.expiresAt ?? sent, now)}, no reply`,
        };
      }
      return {
        stage: 'offer',
        code: 'offer_unanswered',
        reason: `Offer sent ${ago(sent, now)}, no reply`,
      };
    }
    case 'declined':
      return f.offer?.status === 'declined'
        ? { stage: 'offer', code: 'offer_declined', reason: 'Offer declined' }
        : null;
    case 'onboarding':
      return onboarding(f);
    case 'ready':
      return {
        stage: 'ready',
        code: 'ready_not_staffed',
        reason: `Ready ${since(days)}, not staffed`,
      };
    case 'staffed':
      return {
        stage: 'staffed',
        code: 'staffed',
        reason: `Staffed ${ago(f.statusChangedAt, now)}, no change since`,
      };
    default:
      return null;
  }
}

function assessment(f: Facts): Verdict {
  const { now } = f;
  const step = f.assessmentStep;
  if (step === undefined) {
    return {
      stage: 'assessment',
      code: 'assessment_waiting_ops',
      reason: `All tests done ${ago(f.statusChangedAt, now)}, waiting for ops to decide`,
    };
  }
  if (step.status === 'failed') {
    return {
      stage: 'assessment',
      code: 'assessment_failed',
      reason: `Failed the assessment ${ago(step.statusChangedAt, now)}, waiting for ops to decide`,
    };
  }
  if (f.attempt?.status === 'submitted' && f.attempt.awaiting === 'ops') {
    return {
      stage: 'assessment',
      code: 'assessment_review',
      reason: `Awaiting result review: handed in ${ago(step.submittedAt ?? step.statusChangedAt, now)}. Release it on Held results`,
    };
  }
  if (step.status === 'in_progress' && step.submittedAt !== null) {
    return {
      stage: 'assessment',
      code: 'assessment_review',
      reason: `Handed in ${ago(step.submittedAt, now)}, waiting for ops to review`,
    };
  }
  if (step.status === 'in_progress') {
    const started =
      f.attempt?.status === 'in_progress'
        ? f.attempt.startedAt
        : (step.startedAt ?? step.statusChangedAt);
    return {
      stage: 'assessment',
      code: 'quiz_not_submitted',
      reason: `Quiz started ${ago(started, now)}, not submitted`,
    };
  }
  return {
    stage: 'assessment',
    code: 'assessment_not_started',
    reason: `Assessment open ${ago(step.statusChangedAt, now)}, not started`,
  };
}

function onboarding(f: Facts): Verdict {
  const { now } = f;
  if (f.hasIdentityStep) {
    const id = f.identity;
    const current =
      id?.status === 'approved' && (id.expiresAt === null || id.expiresAt > now) ? id : undefined;
    if (current === undefined) {
      if (id === undefined || id.status === 'cancelled') {
        return {
          stage: 'identity',
          code: 'identity_not_started',
          reason: `Offer accepted ${ago(f.statusChangedAt, now)}, identity check not started`,
        };
      }
      if (id.status === 'pending') {
        return {
          stage: 'identity',
          code: 'identity_pending',
          reason: `Identity check started ${ago(id.createdAt, now)}, not finished`,
        };
      }
      if (id.status === 'rejected') {
        return {
          stage: 'identity',
          code: 'identity_failed',
          reason: `Identity check failed: ${plainReason(id.failureReason)}`,
        };
      }
      return { stage: 'identity', code: 'identity_expired', reason: 'Identity check expired' };
    }
  }
  const contract = f.contract;
  if (contract === undefined || contract.status === 'draft') {
    return {
      stage: 'contract',
      code: 'contract_not_started',
      reason: f.hasIdentityStep
        ? 'Identity done, contract not sent'
        : `Offer accepted ${ago(f.statusChangedAt, now)}, contract not sent`,
    };
  }
  if (contract.status === 'sent') {
    return {
      stage: 'contract',
      code: 'contract_unsigned',
      reason: `Contract sent ${ago(contract.sentAt ?? contract.createdAt, now)}, unsigned`,
    };
  }
  if (contract.status === 'declined') {
    return { stage: 'contract', code: 'contract_declined', reason: 'Contract declined' };
  }
  if (contract.status === 'voided') {
    return {
      stage: 'contract',
      code: 'contract_voided',
      reason: 'Contract was voided, a new one is needed',
    };
  }
  return {
    stage: 'contract',
    code: 'contract_signed',
    reason: 'Contract signed, not marked ready yet',
  };
}

/** Which reasons ops can fix by emailing the expert. The rest are waiting on ops. */
export const NUDGE_REASONS: ReadonlySet<ReasonCode> = new Set<ReasonCode>([
  'draft_not_submitted',
  'assessment_not_started',
  'quiz_not_submitted',
  'offer_unanswered',
  'identity_not_started',
  'identity_pending',
  'identity_failed',
  'identity_expired',
  'contract_not_started',
  'contract_unsigned',
  'contract_declined',
  'contract_voided',
]);

function actionsFor(
  row: Pick<BoardRow, 'applicationId' | 'expertId' | 'projectId' | 'reasonCode'>,
  canMoveBack: boolean,
): BoardAction[] {
  const actions: BoardAction[] = [];
  const code = row.reasonCode;
  if (NUDGE_REASONS.has(code)) {
    actions.push({
      kind: 'nudge',
      label: code === 'contract_unsigned' ? 'Resend contract email' : 'Send reminder',
    });
  }
  const application = `/applicants/${row.applicationId}`;
  if (
    code === 'submitted_no_review' ||
    code === 'assessment_review' ||
    code === 'assessment_failed' ||
    code === 'assessment_waiting_ops'
  ) {
    actions.push({ kind: 'open_application', label: 'Review application', href: application });
  }
  if (code === 'offer_not_sent' || code === 'offer_expired') {
    actions.push({
      kind: 'send_offer',
      label: code === 'offer_expired' ? 'Send a new offer' : 'Send offer',
      href: `/applications/${row.applicationId}/offer`,
    });
  }
  if (code === 'ready_not_staffed' && row.projectId !== null) {
    actions.push({
      kind: 'invite_to_project',
      label: 'Invite to project',
      href: `/projects/${row.projectId}`,
    });
  }
  actions.push({
    kind: 'open_expert',
    label: 'Open expert record',
    href: `/experts/${row.expertId}`,
  });
  if (canMoveBack) actions.push({ kind: 'move_back', label: 'Move back a stage' });
  return actions;
}

const latestBy = <T>(rows: readonly T[], key: (row: T) => string): Map<string, T> => {
  const map = new Map<string, T>();
  for (const row of rows) if (!map.has(key(row))) map.set(key(row), row);
  return map;
};

/**
 * Reads the board. `now` is only for tests. Every list is fetched once for all rows,
 * newest first, so the first row per key is the current one.
 */
export async function readStuckBoard(
  db: Db,
  filter: BoardFilter,
  options: { now?: Date; canMoveBack: boolean },
): Promise<Board> {
  const now = options.now ?? new Date();
  const limit = clampLimit(filter.limit, 50);
  const search = filter.search?.trim();
  const stage = stageSql(now);
  const matching = and(
    isNull(users.anonymizedAt),
    filter.projectId === undefined ? undefined : eq(jobs.projectId, filter.projectId),
    filter.applicationId === undefined ? undefined : eq(applications.id, filter.applicationId),
    filter.minDays === undefined
      ? undefined
      : lte(
          applications.statusChangedAt,
          sql`${new Date(now.getTime() - filter.minDays * DAY_MS).toISOString()}::timestamptz`,
        ),
    search
      ? or(
          ilike(users.fullName, containsPattern(search)),
          ilike(jobs.title, containsPattern(search)),
        )
      : undefined,
    or(
      inArray(applications.status, [...OPEN_STATUSES]),
      and(
        eq(applications.status, 'declined'),
        sql`EXISTS (SELECT 1 FROM ${offers} WHERE ${offers.applicationId} = ${applications.id} AND ${offers.status} = 'declined')`,
      ),
    ),
  );
  const base = await db
    .select({
      pageKey: keysetKey(BOARD_ORDER),
      applicationId: applications.id,
      expertId: applications.expertId,
      expertName: users.fullName,
      jobId: jobs.id,
      jobTitle: jobs.title,
      projectId: jobs.projectId,
      projectName: projects.name,
      status: applications.status,
      statusChangedAt: applications.statusChangedAt,
    })
    .from(applications)
    .innerJoin(users, eq(users.id, applications.expertId))
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .leftJoin(projects, eq(projects.id, jobs.projectId))
    .where(
      and(
        matching,
        filter.stage === undefined ? undefined : sql`${stage} = ${filter.stage}`,
        keysetAfter(BOARD_ORDER, filter.cursor),
      ),
    )
    .orderBy(...keysetOrder(BOARD_ORDER))
    .limit(limit + 1);
  const { items: found, nextCursor } = toPage(base, limit, (row) => [
    row.pageKey,
    row.applicationId,
  ]);

  const appIds = found.map((r) => r.applicationId);
  const expertIds = [...new Set(found.map((r) => r.expertId))];
  const jobIds = [...new Set(found.map((r) => r.jobId))];
  const none = <T>(ids: readonly string[], run: () => Promise<T[]>): Promise<T[]> =>
    ids.length === 0 ? Promise.resolve([]) : run();

  const [steps, jobStepRows, attempts, offerRows, identityRows, contractRows] = await Promise.all([
    none(appIds, () =>
      db
        .select({
          applicationId: applicationSteps.applicationId,
          status: applicationSteps.status,
          startedAt: applicationSteps.startedAt,
          submittedAt: applicationSteps.submittedAt,
          statusChangedAt: applicationSteps.statusChangedAt,
          position: jobSteps.position,
        })
        .from(applicationSteps)
        .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
        .where(
          and(
            inArray(applicationSteps.applicationId, appIds),
            eq(jobSteps.kind, 'assessment'),
            inArray(applicationSteps.status, ['available', 'in_progress', 'failed']),
          ),
        )
        .orderBy(asc(jobSteps.position)),
    ),
    none(jobIds, () =>
      db
        .select({ jobId: jobSteps.jobId })
        .from(jobSteps)
        .where(and(inArray(jobSteps.jobId, jobIds), eq(jobSteps.kind, 'identity'))),
    ),
    none(appIds, () =>
      db
        .select({
          applicationId: assessmentAttempts.applicationId,
          status: assessmentAttempts.status,
          startedAt: assessmentAttempts.startedAt,
          awaiting: assessmentAttempts.awaiting,
        })
        .from(assessmentAttempts)
        .where(inArray(assessmentAttempts.applicationId, appIds))
        .orderBy(desc(assessmentAttempts.startedAt)),
    ),
    none(appIds, () =>
      db
        .select({
          applicationId: offers.applicationId,
          status: offers.status,
          sentAt: offers.sentAt,
          expiresAt: offers.expiresAt,
          respondedAt: offers.respondedAt,
          createdAt: offers.createdAt,
        })
        .from(offers)
        .where(inArray(offers.applicationId, appIds))
        .orderBy(desc(offers.createdAt)),
    ),
    none(expertIds, () =>
      db
        .select({
          expertId: identityVerifications.expertId,
          status: identityVerifications.status,
          failureReason: identityVerifications.failureReason,
          createdAt: identityVerifications.createdAt,
          completedAt: identityVerifications.completedAt,
          expiresAt: identityVerifications.expiresAt,
        })
        .from(identityVerifications)
        .where(inArray(identityVerifications.expertId, expertIds))
        .orderBy(desc(identityVerifications.createdAt)),
    ),
    none(expertIds, () =>
      db
        .select({
          expertId: contracts.expertId,
          applicationId: contracts.applicationId,
          status: contracts.status,
          sentAt: contracts.sentAt,
          voidedAt: contracts.voidedAt,
          createdAt: contracts.createdAt,
        })
        .from(contracts)
        .innerJoin(contractTemplates, eq(contractTemplates.id, contracts.templateId))
        .where(
          and(inArray(contracts.expertId, expertIds), eq(contractTemplates.key, MSA_TEMPLATE_KEY)),
        )
        .orderBy(desc(contracts.createdAt)),
    ),
  ]);

  const stepOf = latestBy(steps, (s) => s.applicationId);
  const attemptOf = latestBy(
    attempts.filter((a) => a.applicationId !== null),
    (a) => a.applicationId ?? '',
  );
  const offerOf = latestBy(offerRows, (o) => o.applicationId);
  const identityOf = latestBy(identityRows, (i) => i.expertId);
  const identityJobs = new Set(jobStepRows.map((j) => j.jobId));

  const all: BoardRow[] = [];
  for (const row of found) {
    const contract = contractRows.find(
      (c) =>
        c.expertId === row.expertId &&
        (c.applicationId === row.applicationId || c.applicationId === null),
    );
    const daysInStage = wholeDays(row.statusChangedAt, now);
    const verdict = classify({
      now,
      status: row.status,
      statusChangedAt: row.statusChangedAt,
      daysInStage,
      hasIdentityStep: identityJobs.has(row.jobId),
      assessmentStep: stepOf.get(row.applicationId),
      attempt: attemptOf.get(row.applicationId),
      offer: offerOf.get(row.applicationId),
      identity: identityOf.get(row.expertId),
      contract,
    });
    if (verdict === null) continue;
    all.push({
      applicationId: row.applicationId,
      expertId: row.expertId,
      expertName: row.expertName,
      jobId: row.jobId,
      jobTitle: row.jobTitle,
      projectId: row.projectId,
      projectName: row.projectName,
      stage: verdict.stage,
      reasonCode: verdict.code,
      reason: verdict.reason,
      daysInStage,
      stageSince: row.statusChangedAt.toISOString(),
      actions: actionsFor(
        {
          applicationId: row.applicationId,
          expertId: row.expertId,
          projectId: row.projectId,
          reasonCode: verdict.code,
        },
        options.canMoveBack,
      ),
    });
  }

  // Already filtered and ordered in SQL; a row `classify` drops (an older declined offer
  // behind a newer one) just leaves the page a row short.
  const rows = all;
  const first = filter.cursor === undefined && filter.applicationId === undefined;
  let counts: Record<BoardStage, number> | null = null;
  let countsExact = true;
  if (first) {
    const capped = db
      .select({ stage: sql<BoardStage>`${stage}`.as('stage') })
      .from(applications)
      .innerJoin(users, eq(users.id, applications.expertId))
      .innerJoin(jobs, eq(jobs.id, applications.jobId))
      .where(matching)
      .limit(COUNT_CAP + 1)
      .as('capped');
    const grouped = await db
      .select({ stage: capped.stage, n: sql<number>`count(*)::int` })
      .from(capped)
      .groupBy(capped.stage);
    counts = Object.fromEntries(BOARD_STAGES.map((s) => [s, 0])) as Record<BoardStage, number>;
    let seen = 0;
    for (const { stage: name, n } of grouped) {
      if (name !== null && name in counts) counts[name] += n;
      seen += n;
    }
    countsExact = seen <= COUNT_CAP;
  }

  const projectList = first
    ? await db
        .select({ id: projects.id, name: projects.name })
        .from(projects)
        .orderBy(asc(projects.name))
        .limit(PROJECT_OPTIONS_MAX)
    : [];
  return {
    counts,
    countsExact,
    rows,
    projects: projectList,
    canMoveBack: options.canMoveBack,
    nextCursor,
  };
}
