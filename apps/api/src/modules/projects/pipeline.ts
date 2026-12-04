import {
  applicationSteps,
  applications,
  assessmentAttempts,
  contracts,
  contractTemplates,
  expertProfiles,
  identityVerifications,
  jobSteps,
  jobs,
  notifications,
  offers,
  payoutProfiles,
  projectAssignments,
  projectCallInvitees,
  projectCalls,
  projectConsents,
  projectInvitations,
  projects,
  projectTestRequirements,
  prospects,
  prospectSourceRecords,
  prospectSources,
  users,
  type ApplicationStatus,
  type Db,
  type ProjectInvitationStatus,
} from '@aptura/db';
import { and, asc, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { emailIdFor } from '../../core/email/send-templated-email.js';
import { AppError } from '../../core/errors/app-error.js';
import { MSA_TEMPLATE_KEY } from '../../core/pipeline/proof.js';

export const PIPELINE_COLUMNS = [
  'matched',
  'invited',
  'test',
  'identity',
  'bank',
  'terms',
  'ready',
  'staffed',
  'out',
] as const;
export type PipelineColumn = (typeof PIPELINE_COLUMNS)[number];
export type ChaseableColumn = Extract<
  PipelineColumn,
  'invited' | 'test' | 'identity' | 'bank' | 'terms'
>;

/** The saved facts needed to place one linked expert. SQL deliberately does not own this rule. */
export interface PipelineFacts {
  /** True only for an on-demand ranked row with no saved project relationship. */
  rankedMatch: boolean;
  invitationStatus: ProjectInvitationStatus | null;
  invitationExpired: boolean;
  applicationStatus: ApplicationStatus | null;
  testRequired: boolean;
  testPassed: boolean;
  testFailed: boolean;
  identityCurrent: boolean;
  payoutReady: boolean;
  projectTermsAccepted: boolean;
  msaSigned: boolean;
  activelyAssigned: boolean;
}

/** First unmet gate from §5.4. Pure, so changes to the SQL cannot silently change columns. */
export function classifyPipeline(f: PipelineFacts & { rankedMatch: true }): 'matched';
export function classifyPipeline(
  f: PipelineFacts & { rankedMatch: false },
): Exclude<PipelineColumn, 'matched'>;
export function classifyPipeline(f: PipelineFacts): PipelineColumn;
export function classifyPipeline(f: PipelineFacts): PipelineColumn {
  if (f.activelyAssigned) return 'staffed';

  const invitation = f.invitationExpired ? 'expired' : f.invitationStatus;
  if (invitation === 'pending' || ['draft', 'submitted'].includes(f.applicationStatus ?? '')) {
    return 'invited';
  }

  const started =
    invitation === 'accepted' ||
    ['in_assessment', 'passed', 'offered', 'onboarding', 'ready', 'staffed'].includes(
      f.applicationStatus ?? '',
    );
  const terminalRelationship =
    ['declined', 'expired', 'withdrawn'].includes(invitation ?? '') ||
    ['declined', 'withdrawn'].includes(f.applicationStatus ?? '');
  if (!started && !terminalRelationship && f.rankedMatch) return 'matched';
  if ((f.testFailed && !f.testPassed) || (!started && terminalRelationship)) return 'out';
  if (!started) return 'out';
  if (f.testRequired && !f.testPassed) return 'test';
  if (!f.identityCurrent) return 'identity';
  if (!f.payoutReady) return 'bank';
  if (!f.projectTermsAccepted || !f.msaSigned) return 'terms';
  return 'ready';
}

const notFound = () =>
  new AppError({ code: 'NOT_FOUND', reason: 'project_not_found', message: 'Project not found.' });

const first = <T>(rows: readonly T[]): T | undefined => rows[0];
const daysBetween = (from: Date, now: Date) =>
  Math.max(0, Math.floor((now.getTime() - from.getTime()) / 86_400_000));

export type PipelineCard = {
  expertId: string;
  name: string;
  column: Exclude<PipelineColumn, 'matched'>;
  source: string;
  daysInColumn: number;
  applicationId: string | null;
  heldResult: boolean;
  chips: {
    identity: 'done' | 'missing' | 'stale';
    bank: 'done' | 'missing' | 'stale';
    test: 'done' | 'missing' | 'stale';
    terms: 'done' | 'missing' | 'stale';
  };
  lastChasedAt: Date | null;
  nextCall: { id: string; title: string; startsAt: Date; joinUrl: string | null } | null;
};

/**
 * Reads each fact family in one batch. The 300-card cap protects both the response and the board;
 * matched candidates are a separate, on-demand read and do not count toward it.
 */
export async function readProjectPipeline(db: Db, projectId: string) {
  const now = new Date();
  const [project] = await db
    .select({
      id: projects.id,
      name: projects.name,
      clientName: projects.clientName,
      headcountTarget: projects.headcountTarget,
      targetPassRatePct: projects.targetPassRatePct,
      endsOn: projects.endsOn,
    })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (project === undefined) throw notFound();

  const projectJobs = await db
    .select({
      id: jobs.id,
      title: jobs.title,
      status: jobs.status,
      rateMinMinor: jobs.rateMinMinor,
      rateMaxMinor: jobs.rateMaxMinor,
      rateCurrency: jobs.rateCurrency,
      rateUnit: jobs.rateUnit,
      expectedUnits: jobs.expectedUnits,
      publishedAt: jobs.publishedAt,
      createdAt: jobs.createdAt,
    })
    .from(jobs)
    .where(eq(jobs.projectId, projectId))
    .orderBy(sql`${jobs.status} = 'published' DESC`, asc(jobs.publishedAt), asc(jobs.createdAt));
  const mainJob = projectJobs.find((job) => job.status === 'published') ?? projectJobs[0] ?? null;
  const jobIds = projectJobs.map(({ id }) => id);
  const tests = await db
    .select({ assessmentId: projectTestRequirements.assessmentId })
    .from(projectTestRequirements)
    .where(eq(projectTestRequirements.projectId, projectId));
  const testIds = tests.map(({ assessmentId }) => assessmentId);

  const invitationRows = await db
    .select({
      expertId: projectInvitations.expertId,
      status: projectInvitations.status,
      createdAt: projectInvitations.createdAt,
      respondedAt: projectInvitations.respondedAt,
      expiresAt: projectInvitations.expiresAt,
    })
    .from(projectInvitations)
    .where(eq(projectInvitations.projectId, projectId))
    .orderBy(desc(projectInvitations.createdAt), desc(projectInvitations.id))
    .limit(301);
  const applicationRows =
    jobIds.length === 0
      ? []
      : await db
          .select({
            id: applications.id,
            expertId: applications.expertId,
            status: applications.status,
            statusChangedAt: applications.statusChangedAt,
          })
          .from(applications)
          .where(inArray(applications.jobId, jobIds))
          .orderBy(desc(applications.statusChangedAt), desc(applications.id))
          .limit(301);
  const assignmentRows = await db
    .select({
      expertId: projectAssignments.expertId,
      status: projectAssignments.status,
      assignedAt: projectAssignments.assignedAt,
    })
    .from(projectAssignments)
    .where(eq(projectAssignments.projectId, projectId))
    .orderBy(desc(projectAssignments.assignedAt), desc(projectAssignments.id))
    .limit(301);

  const linkedIds = [
    ...new Set([
      ...invitationRows.map(({ expertId }) => expertId),
      ...applicationRows.map(({ expertId }) => expertId),
      ...assignmentRows.map(({ expertId }) => expertId),
    ]),
  ].slice(0, 300);
  if (linkedIds.length === 0) {
    return {
      project: { ...project, daysLeft: daysLeft(project.endsOn, now) },
      mainJob,
      actualPassRate: { passed: 0, decided: 0, percent: null },
      counts: Object.fromEntries(PIPELINE_COLUMNS.map((column) => [column, 0])) as Record<
        PipelineColumn,
        number
      >,
      cards: [] as PipelineCard[],
      capped: false,
    };
  }

  const [
    people,
    identityRows,
    payoutRows,
    consentRows,
    signedRows,
    pastRows,
    sourceRows,
    stepRows,
  ] = await Promise.all([
    db
      .select({ id: users.id, name: users.fullName })
      .from(users)
      .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
      .where(inArray(users.id, linkedIds)),
    db
      .select({
        expertId: identityVerifications.expertId,
        status: identityVerifications.status,
        completedAt: identityVerifications.completedAt,
        expiresAt: identityVerifications.expiresAt,
        createdAt: identityVerifications.createdAt,
      })
      .from(identityVerifications)
      .where(inArray(identityVerifications.expertId, linkedIds))
      .orderBy(desc(identityVerifications.completedAt), desc(identityVerifications.createdAt)),
    db
      .select({ expertId: payoutProfiles.expertUserId, status: payoutProfiles.status })
      .from(payoutProfiles)
      .where(inArray(payoutProfiles.expertUserId, linkedIds)),
    db
      .select({ expertId: projectConsents.expertId, status: projectConsents.status })
      .from(projectConsents)
      .where(
        and(eq(projectConsents.projectId, projectId), inArray(projectConsents.expertId, linkedIds)),
      ),
    db
      .select({ expertId: contracts.expertId })
      .from(contracts)
      .innerJoin(contractTemplates, eq(contractTemplates.id, contracts.templateId))
      .where(
        and(
          inArray(contracts.expertId, linkedIds),
          eq(contractTemplates.key, MSA_TEMPLATE_KEY),
          eq(contracts.status, 'signed'),
          isNotNull(contracts.signedAt),
          isNotNull(contracts.signedFileId),
        ),
      ),
    db
      .select({ expertId: projectAssignments.expertId })
      .from(projectAssignments)
      .where(
        and(
          inArray(projectAssignments.expertId, linkedIds),
          inArray(projectAssignments.status, ['completed', 'removed']),
        ),
      ),
    db
      .select({
        expertId: prospects.expertUserId,
        source: prospectSources.kind,
      })
      .from(prospects)
      .leftJoin(prospectSourceRecords, eq(prospectSourceRecords.personId, prospects.id))
      .leftJoin(prospectSources, eq(prospectSources.id, prospectSourceRecords.sourceId))
      .where(inArray(prospects.expertUserId, linkedIds)),
    applicationRows.length === 0
      ? Promise.resolve([])
      : db
          .select({
            applicationId: applicationSteps.applicationId,
            expertId: applications.expertId,
            status: applicationSteps.status,
            submittedAt: applicationSteps.submittedAt,
          })
          .from(applicationSteps)
          .innerJoin(applications, eq(applications.id, applicationSteps.applicationId))
          .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
          .where(
            and(
              inArray(
                applicationSteps.applicationId,
                applicationRows.map(({ id }) => id),
              ),
              eq(jobSteps.kind, 'project_test'),
            ),
          ),
  ]);

  const attemptRows =
    testIds.length === 0
      ? []
      : await db
          .select({
            expertId: assessmentAttempts.expertId,
            status: assessmentAttempts.status,
            passed: assessmentAttempts.passed,
            awaiting: assessmentAttempts.awaiting,
          })
          .from(assessmentAttempts)
          .where(
            and(
              inArray(assessmentAttempts.expertId, linkedIds),
              inArray(assessmentAttempts.assessmentId, testIds),
            ),
          )
          .orderBy(desc(assessmentAttempts.startedAt));
  const acceptedOffers =
    applicationRows.length === 0
      ? []
      : await db
          .select({ applicationId: offers.applicationId })
          .from(offers)
          .where(
            and(
              inArray(
                offers.applicationId,
                applicationRows.map(({ id }) => id),
              ),
              eq(offers.status, 'accepted'),
            ),
          );

  const byExpert = <T extends { expertId: string }>(rows: readonly T[]) => {
    const map = new Map<string, T[]>();
    for (const row of rows) map.set(row.expertId, [...(map.get(row.expertId) ?? []), row]);
    return map;
  };
  const invitations = byExpert(invitationRows);
  const apps = byExpert(applicationRows);
  const assignments = byExpert(assignmentRows);
  const identities = byExpert(identityRows);
  const attempts = byExpert(attemptRows);
  const steps = byExpert(stepRows);
  const names = new Map(people.map((person) => [person.id, person.name]));
  const payouts = new Map(payoutRows.map((row) => [row.expertId, row.status]));
  const consents = new Set(
    consentRows
      .filter(({ status }) => status === 'active' || status === 'used')
      .map((r) => r.expertId),
  );
  const signed = new Set(signedRows.map((row) => row.expertId));
  const past = new Set(pastRows.map((row) => row.expertId));
  const sources = new Map(sourceRows.map((row) => [row.expertId, row.source]));
  const offerApps = new Set(acceptedOffers.map(({ applicationId }) => applicationId));

  const preliminary = linkedIds.flatMap((expertId): PipelineCard[] => {
    const invitation = first(invitations.get(expertId) ?? []);
    const application = first(apps.get(expertId) ?? []);
    const assignment = (assignments.get(expertId) ?? []).find(({ status }) => status === 'active');
    const identity = first(identities.get(expertId) ?? []);
    const identityCurrent =
      identity?.status === 'approved' &&
      (identity.expiresAt === null || identity.expiresAt.getTime() > now.getTime());
    const expertSteps = steps.get(expertId) ?? [];
    const expertAttempts = attempts.get(expertId) ?? [];
    const postTest = ['passed', 'offered', 'onboarding', 'ready', 'staffed'].includes(
      application?.status ?? '',
    );
    const testPassed =
      testIds.length === 0 ||
      postTest ||
      expertSteps.some(({ status }) => status === 'passed' || status === 'waived') ||
      expertAttempts.some(({ passed }) => passed === true);
    // A later pass wins over an earlier failed attempt. Only a currently decided failure is Out.
    const testFailed =
      !testPassed &&
      (expertSteps.some(({ status }) => status === 'failed') ||
        expertAttempts.some(({ passed }) => passed === false));
    const hasProjectTerms =
      consents.has(expertId) || (application !== undefined && offerApps.has(application.id));
    const facts = {
      rankedMatch: false,
      invitationStatus: invitation?.status ?? null,
      invitationExpired:
        invitation?.status === 'pending' && invitation.expiresAt.getTime() <= now.getTime(),
      applicationStatus: application?.status ?? null,
      testRequired: testIds.length > 0,
      testPassed,
      testFailed,
      identityCurrent,
      payoutReady: payouts.get(expertId) === 'ready',
      projectTermsAccepted: hasProjectTerms,
      msaSigned: signed.has(expertId),
      activelyAssigned: assignment !== undefined,
    } satisfies PipelineFacts & { rankedMatch: false };
    const column = classifyPipeline(facts);
    const since =
      assignment?.assignedAt ??
      application?.statusChangedAt ??
      invitation?.respondedAt ??
      invitation?.createdAt ??
      now;
    const source = past.has(expertId)
      ? 'Past expert'
      : `New${sources.get(expertId) == null ? '' : ` · ${sourceLabel(sources.get(expertId)!)}`}`;
    return [
      {
        expertId,
        name: names.get(expertId) ?? 'Expert',
        column,
        source,
        daysInColumn: daysBetween(since, now),
        applicationId: application?.id ?? null,
        heldResult: expertAttempts.some(({ awaiting }) => awaiting === 'ops'),
        chips: {
          identity: identityCurrent
            ? 'done'
            : identity?.status === 'approved' || identity?.status === 'expired'
              ? 'stale'
              : 'missing',
          bank: payouts.get(expertId) === 'ready' ? 'done' : 'missing',
          test: testPassed ? 'done' : testFailed ? 'stale' : 'missing',
          terms: hasProjectTerms && signed.has(expertId) ? 'done' : 'missing',
        },
        lastChasedAt: null,
        nextCall: null,
      },
    ];
  });

  const chaseIds = preliminary.flatMap((card) => {
    if (!isChaseable(card.column)) return [];
    const day = now.toISOString().slice(0, 10);
    return [emailIdFor(`project.chase:${projectId}:${card.expertId}:${card.column}:${day}`)];
  });
  const [chases, callRows] = await Promise.all([
    chaseIds.length === 0
      ? Promise.resolve([])
      : db
          .select({ id: notifications.id, createdAt: notifications.createdAt })
          .from(notifications)
          .where(inArray(notifications.id, chaseIds)),
    db
      .select({
        expertId: projectCallInvitees.expertId,
        id: projectCalls.id,
        title: projectCalls.title,
        startsAt: projectCalls.startsAt,
        joinUrl: projectCalls.joinUrl,
      })
      .from(projectCallInvitees)
      .innerJoin(projectCalls, eq(projectCalls.id, projectCallInvitees.callId))
      .where(
        and(
          eq(projectCalls.projectId, projectId),
          inArray(projectCallInvitees.expertId, linkedIds),
          sql`${projectCalls.startsAt} >= now()`,
        ),
      )
      .orderBy(asc(projectCalls.startsAt)),
  ]);
  const chaseMap = new Map(chases.map((row) => [row.id, row.createdAt]));
  const callsMap = new Map<string, (typeof callRows)[number]>();
  for (const call of callRows) if (!callsMap.has(call.expertId)) callsMap.set(call.expertId, call);
  const day = now.toISOString().slice(0, 10);
  const cards = preliminary.map((card) => ({
    ...card,
    lastChasedAt: isChaseable(card.column)
      ? (chaseMap.get(
          emailIdFor(`project.chase:${projectId}:${card.expertId}:${card.column}:${day}`),
        ) ?? null)
      : null,
    nextCall: callsMap.get(card.expertId) ?? null,
  }));

  const decidedAttempts =
    testIds.length === 0
      ? []
      : await db
          .select({ passed: assessmentAttempts.passed })
          .from(assessmentAttempts)
          .where(
            and(
              inArray(assessmentAttempts.assessmentId, testIds),
              isNotNull(assessmentAttempts.passed),
              sql`(${assessmentAttempts.projectId} = ${projectId} OR ${assessmentAttempts.applicationId} IN (
                SELECT a.id FROM ${applications} a JOIN ${jobs} j ON j.id = a.job_id WHERE j.project_id = ${projectId}
              ))`,
            ),
          );
  const passed = decidedAttempts.filter(({ passed: value }) => value === true).length;
  const decided = decidedAttempts.length;
  const counts = Object.fromEntries(PIPELINE_COLUMNS.map((column) => [column, 0])) as Record<
    PipelineColumn,
    number
  >;
  for (const card of cards) counts[card.column] += 1;
  return {
    project: { ...project, daysLeft: daysLeft(project.endsOn, now) },
    mainJob,
    actualPassRate: {
      passed,
      decided,
      percent: decided === 0 ? null : Math.round((passed / decided) * 100),
    },
    counts,
    cards,
    capped:
      invitationRows.length > 300 || applicationRows.length > 300 || assignmentRows.length > 300,
  };
}

export async function readProjectMatches(
  ctx: Pick<Context, 'db' | 'seams'>,
  projectId: string,
  limit: number,
) {
  const pipeline = await readProjectPipeline(ctx.db, projectId);
  const linked = new Set(pipeline.cards.map(({ expertId }) => expertId));
  // The matching seam is the supported cross-module boundary. Its bounded 50-person window lets
  // this procedure return up to 20 unlinked matches even when linked project experts rank highly.
  const ranked = await ctx.seams.matching.rank({ projectId, limit: 50, includePipeline: true });
  const rows = ranked.filter(({ expertId }) => !linked.has(expertId)).slice(0, limit);
  const names =
    rows.length === 0
      ? new Map<string, string>()
      : new Map(
          (
            await ctx.db
              .select({ id: users.id, name: users.fullName })
              .from(users)
              .where(
                inArray(
                  users.id,
                  rows.map(({ expertId }) => expertId),
                ),
              )
          ).map(({ id, name }) => [id, name]),
        );
  return {
    project: { id: projectId, name: pipeline.project.name },
    rows: rows.map((row) => ({ ...row, name: names.get(row.expertId) ?? 'Expert' })),
  };
}

export const isChaseable = (column: PipelineColumn): column is ChaseableColumn =>
  ['invited', 'test', 'identity', 'bank', 'terms'].includes(column);

function daysLeft(endsOn: string | null, now: Date): number | null {
  if (endsOn === null) return null;
  return Math.max(
    0,
    Math.ceil((new Date(`${endsOn}T00:00:00Z`).getTime() - now.getTime()) / 86_400_000),
  );
}

function sourceLabel(source: string): string {
  return source.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}
