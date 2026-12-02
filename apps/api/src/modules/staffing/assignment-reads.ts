import {
  applications,
  assessmentTimestampText,
  contracts,
  contractTemplates,
  expertProfiles,
  identityVerifications,
  jobs,
  offers,
  offerSupersessions,
  projectAssignments,
  projectAssignmentTerms,
  projectConsents,
  projects,
  users,
  type Db,
  type Tx,
} from '@aptura/db';
import { and, asc, desc, eq, getTableColumns, gt, isNull, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import { AppError } from '../../core/errors/app-error.js';
import {
  readDecisionClock,
  readProjectCounters,
  readProjectTestStates,
} from '../../core/pipeline/consent.js';
import { requirePrivateReadAccess } from '../../core/pipeline/private-reads.js';
import { MSA_TEMPLATE_KEY } from '../../core/pipeline/proof.js';
import {
  checkPreview,
  checkScope,
  chooseApplication,
  type AssignmentFacts,
  type ScopeFacts,
} from './assignment-check.js';
import {
  agreedTermsSchema,
  ASSIGNMENT_PAGE_SIZE,
  assignmentsReplySchema,
  myAssignmentsReplySchema,
  previewReplySchema,
  readyExpertsReplySchema,
  type assignmentsInputSchema,
  type myAssignmentsInputSchema,
  type previewInputSchema,
  type readyExpertsInputSchema,
} from './assignment-schemas.js';

type Reader = Db | Tx;
type Input<Schema extends z.ZodType> = z.infer<Schema>;

const snapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

const wrongRole = () =>
  new AppError({
    code: 'FORBIDDEN',
    reason: 'wrong_role',
    message: 'You do not have access to this.',
  });

const notFound = () =>
  new AppError({
    code: 'NOT_FOUND',
    reason: 'not_found',
    message: 'The project or expert could not be found.',
  });

export const scopeError = (reason: 'wrong_role' | 'not_found') =>
  reason === 'wrong_role' ? wrongRole() : notFound();

/**
 * Exact UTC text, or null for an infinite time or one outside years 1-9999.
 * `to_char` drops the era, so a BC time would look like a normal one.
 */
const exactTime = (value: SQL | typeof projectAssignments.assignedAt | TimeColumn) =>
  sql<string | null>`CASE WHEN isfinite(${value})
    AND ${value} >= timestamptz '0001-01-01 00:00:00+00'
    AND ${value} < timestamptz '10000-01-01 00:00:00+00'
    THEN ${assessmentTimestampText(sql`${value}`)} END`;

type TimeColumn =
  | typeof applications.statusChangedAt
  | typeof projectConsents.expiresAt
  | typeof identityVerifications.completedAt
  | typeof identityVerifications.expiresAt;

type TermsTable = typeof offers | typeof projectConsents | typeof projectAssignmentTerms;

/** Only a missing start date is null. A bad one becomes text that always fails the checks. */
const termColumns = (table: TermsTable) => ({
  rateMinor: table.rateMinor,
  currency: table.currency,
  rateUnit: table.rateUnit,
  hoursPerWeek: table.hoursPerWeek,
  startsOn: sql<string | null>`CASE WHEN ${table.startsOn} IS NULL THEN NULL
    WHEN isfinite(${table.startsOn}) AND ${table.startsOn} >= date '0001-01-01'
      AND ${table.startsOn} < date '10000-01-01'
    THEN to_char(${table.startsOn}, 'YYYY-MM-DD') ELSE 'invalid' END`,
});

export async function readScope(
  tx: Reader,
  input: { actorId: string; projectId: string; expertId: string },
): Promise<ScopeFacts> {
  const account = async (id: string) => {
    const [row] = await tx
      .select({
        role: users.role,
        status: users.status,
        erased: sql<boolean>`${users.anonymizedAt} IS NOT NULL`,
      })
      .from(users)
      .where(eq(users.id, id));
    return row ?? null;
  };
  const opsUser = await account(input.actorId);
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, input.projectId));
  const [expert] = await tx
    .select({ role: users.role })
    .from(expertProfiles)
    .innerJoin(users, eq(users.id, expertProfiles.userId))
    .where(eq(users.id, input.expertId));
  const [assignment] = await tx
    .select({ id: projectAssignments.id })
    .from(projectAssignments)
    .where(
      and(
        eq(projectAssignments.projectId, input.projectId),
        eq(projectAssignments.expertId, input.expertId),
        eq(projectAssignments.status, 'active'),
      ),
    );
  return {
    opsUser,
    projectExists: project !== undefined,
    expertRole: expert?.role ?? null,
    assignmentId: assignment?.id ?? null,
  };
}

/**
 * Everything checks 3-13 need, read from the saved rows. Takes no locks: the
 * action calls this after all of its locks. `lockedApplicationId` is the
 * application it locked. Otherwise this uses the one the checks will choose.
 */
export async function readFacts(
  tx: Reader,
  input: {
    projectId: string;
    expertId: string;
    clock: string;
    lockedApplicationId?: string | undefined;
  },
): Promise<AssignmentFacts> {
  const { projectId, expertId, clock } = input;
  const [person] = await tx
    .select({
      id: users.id,
      status: users.status,
      erased: sql<boolean>`${users.anonymizedAt} IS NOT NULL`,
      poolStatus: expertProfiles.poolStatus,
      liveHours: expertProfiles.weeklyHoursAvailable,
    })
    .from(users)
    .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
    .where(eq(users.id, expertId));
  const [project] = await tx
    .select({
      id: projects.id,
      status: projects.status,
      headcountTarget: projects.headcountTarget,
    })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (person === undefined || project === undefined) throw notFound();

  const { consentGeneration, requirementsRevision } = await readProjectCounters(tx, projectId);
  const activeAssignments = await tx
    .select({ id: projectAssignments.id })
    .from(projectAssignments)
    .where(
      and(eq(projectAssignments.projectId, projectId), eq(projectAssignments.status, 'active')),
    );
  const assigned = await tx
    .select({ hours: projectAssignmentTerms.hoursPerWeek })
    .from(projectAssignments)
    .leftJoin(
      projectAssignmentTerms,
      eq(projectAssignmentTerms.assignmentId, projectAssignments.id),
    )
    .where(and(eq(projectAssignments.expertId, expertId), eq(projectAssignments.status, 'active')));

  const applicationRows = await tx
    .select({
      id: applications.id,
      expertId: applications.expertId,
      jobId: applications.jobId,
      projectId: jobs.projectId,
      status: applications.status,
      statusChangedAt: exactTime(applications.statusChangedAt),
    })
    .from(applications)
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .where(eq(applications.expertId, expertId));
  const offerRows = await tx
    .select({
      id: offers.id,
      applicationId: offers.applicationId,
      projectId: offers.projectId,
      status: offers.status,
      replaced: sql<boolean>`EXISTS (SELECT 1 FROM ${offerSupersessions}
        WHERE ${offerSupersessions.oldOfferId} = ${offers.id})`,
      terms: termColumns(offers),
    })
    .from(offers)
    .innerJoin(applications, eq(applications.id, offers.applicationId))
    .where(eq(applications.expertId, expertId));
  const consentRows = await tx
    .select({
      id: projectConsents.id,
      expertId: projectConsents.expertId,
      projectId: projectConsents.projectId,
      offerId: projectConsents.offerId,
      invitationId: projectConsents.invitationId,
      status: projectConsents.status,
      expiresAt: exactTime(projectConsents.expiresAt),
      consentGeneration: projectConsents.consentGeneration,
      requirementsRevision: projectConsents.requirementsRevision,
      terms: termColumns(projectConsents),
    })
    .from(projectConsents)
    .where(eq(projectConsents.expertId, expertId));

  const identityRows = await tx
    .select({
      id: identityVerifications.id,
      status: identityVerifications.status,
      completedAt: exactTime(identityVerifications.completedAt),
      neverExpires: sql<boolean>`${identityVerifications.expiresAt} IS NULL`,
      expiresAt: exactTime(identityVerifications.expiresAt),
    })
    .from(identityVerifications)
    .where(eq(identityVerifications.expertId, expertId));
  const msas = await tx
    .select({
      status: contracts.status,
      hasSignedAt: sql<boolean>`${contracts.signedAt} IS NOT NULL`,
      voided: sql<boolean>`${contracts.voidedAt} IS NOT NULL`,
      hasPdf: sql<boolean>`${contracts.signedFileId} IS NOT NULL`,
    })
    .from(contracts)
    .innerJoin(contractTemplates, eq(contractTemplates.id, contracts.templateId))
    .where(and(eq(contracts.expertId, expertId), eq(contractTemplates.key, MSA_TEMPLATE_KEY)));

  const facts: AssignmentFacts = {
    expert: {
      id: person.id,
      status: person.status,
      erased: person.erased,
      poolStatus: person.poolStatus,
    },
    project: {
      ...project,
      activeAssignments: activeAssignments.length,
      consentGeneration,
      requirementsRevision,
    },
    // A bad time becomes '', which the checks never accept.
    applications: applicationRows.map((row) => ({
      ...row,
      statusChangedAt: row.statusChangedAt ?? '',
    })),
    offers: offerRows,
    consents: consentRows.map((row) => ({ ...row, expiresAt: row.expiresAt ?? '' })),
    identityChecks: identityRows.map(({ neverExpires, expiresAt, ...row }) => ({
      ...row,
      expiry: neverExpires === true ? { kind: 'never' } : { kind: 'at', at: expiresAt ?? '' },
    })),
    msas,
    tests: [],
    liveHours: person.liveHours,
    assignedHours: assigned.map(({ hours }) => hours),
  };
  const applicationId = input.lockedApplicationId ?? chooseApplication(facts)?.id ?? null;
  const tests = await readProjectTestStates(tx, { expertId, projectId, applicationId, clock });
  return {
    ...facts,
    // Project tests aren't supported yet. Any required test must refuse, even if it was passed.
    tests: tests.map((test) => (test.state === 'passed' ? { ...test, state: 'missing' } : test)),
  };
}

async function requireOps(tx: Tx, actorId: string): Promise<void> {
  const [ops] = await tx
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.id, actorId),
        eq(users.role, 'ops'),
        eq(users.status, 'active'),
        isNull(users.anonymizedAt),
      ),
    );
  if (ops === undefined) throw wrongRole();
}

async function readProject(tx: Tx, projectId: string) {
  const [project] = await tx
    .select({ id: projects.id, name: projects.name, status: projects.status })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (project === undefined) throw notFound();
  return project;
}

/** Saved details only, newest first. A job or terms that don't match are left out. */
async function readSaved(
  tx: Tx,
  where: SQL | undefined,
  page?: { cursor: { assignedAt: string; id: string } | undefined },
) {
  const cursor = page?.cursor;
  const rows = await tx
    .select({
      assignmentId: projectAssignments.id,
      assignedAt: exactTime(projectAssignments.assignedAt),
      expertId: projectAssignments.expertId,
      fullName: users.fullName,
      projectName: projects.name,
      jobTitle: jobs.title,
      consentId: projectConsents.id,
      terms: termColumns(projectAssignmentTerms),
    })
    .from(projectAssignments)
    .innerJoin(users, and(eq(users.id, projectAssignments.expertId), isNull(users.anonymizedAt)))
    .innerJoin(projects, eq(projects.id, projectAssignments.projectId))
    .leftJoin(
      applications,
      and(
        eq(applications.id, projectAssignments.applicationId),
        eq(applications.expertId, projectAssignments.expertId),
      ),
    )
    .leftJoin(
      jobs,
      and(eq(jobs.id, applications.jobId), eq(jobs.projectId, projectAssignments.projectId)),
    )
    .leftJoin(
      projectAssignmentTerms,
      eq(projectAssignmentTerms.assignmentId, projectAssignments.id),
    )
    .leftJoin(
      projectConsents,
      and(
        eq(projectConsents.id, projectAssignmentTerms.consentId),
        eq(projectConsents.expertId, projectAssignments.expertId),
        eq(projectConsents.projectId, projectAssignments.projectId),
      ),
    )
    .where(
      and(
        where,
        eq(projectAssignments.status, 'active'),
        cursor === undefined
          ? undefined
          : sql`(${projectAssignments.assignedAt}, ${projectAssignments.id})
              < (${cursor.assignedAt}::timestamptz, ${cursor.id}::uuid)`,
      ),
    )
    .orderBy(desc(projectAssignments.assignedAt), desc(projectAssignments.id))
    .limit(ASSIGNMENT_PAGE_SIZE + 1);
  const items = rows.slice(0, ASSIGNMENT_PAGE_SIZE).map(({ consentId, terms, ...row }) => {
    const parsed = consentId === null ? undefined : agreedTermsSchema.safeParse(terms);
    return { ...row, terms: parsed?.success === true ? parsed.data : null };
  });
  const last = rows.length > ASSIGNMENT_PAGE_SIZE ? items.at(-1) : undefined;
  if (last !== undefined && last.assignedAt === null) {
    throw new Error('The next page needs an exact assignment time');
  }
  return {
    items,
    nextCursor:
      last === undefined || last.assignedAt === null
        ? null
        : { assignedAt: last.assignedAt, id: last.assignmentId },
  };
}

export function readReadyExperts(
  db: Db,
  actorId: string,
  { projectId, cursor }: Input<typeof readyExpertsInputSchema>,
) {
  return db.transaction(async (tx) => {
    await requireOps(tx, actorId);
    const project = await readProject(tx, projectId);
    const rows = await tx
      .selectDistinctOn([applications.expertId], {
        expertId: applications.expertId,
        fullName: users.fullName,
        jobTitle: jobs.title,
      })
      .from(applications)
      .innerJoin(jobs, eq(jobs.id, applications.jobId))
      .innerJoin(users, eq(users.id, applications.expertId))
      .where(
        and(
          eq(jobs.projectId, projectId),
          eq(applications.status, 'ready'),
          isNull(users.anonymizedAt),
          sql`NOT EXISTS (SELECT 1 FROM ${projectAssignments}
            WHERE ${projectAssignments.projectId} = ${projectId}
              AND ${projectAssignments.expertId} = ${applications.expertId}
              AND ${projectAssignments.status} = 'active')`,
          cursor === undefined ? undefined : gt(applications.expertId, cursor),
        ),
      )
      .orderBy(
        asc(applications.expertId),
        desc(applications.statusChangedAt),
        desc(applications.id),
      )
      .limit(ASSIGNMENT_PAGE_SIZE + 1);
    const items = rows.slice(0, ASSIGNMENT_PAGE_SIZE);
    return readyExpertsReplySchema.parse({
      project,
      items,
      nextCursor: rows.length > ASSIGNMENT_PAGE_SIZE ? (items.at(-1)?.expertId ?? null) : null,
    });
  }, snapshot);
}

export function readAssignments(
  db: Db,
  actorId: string,
  { projectId, cursor }: Input<typeof assignmentsInputSchema>,
) {
  return db.transaction(async (tx) => {
    await requireOps(tx, actorId);
    const { id, name } = await readProject(tx, projectId);
    const { items, nextCursor } = await readSaved(tx, eq(projectAssignments.projectId, projectId), {
      cursor,
    });
    return assignmentsReplySchema.parse({
      project: { id, name },
      items: items.map(({ projectName: _projectName, ...item }) => item),
      nextCursor,
    });
  }, snapshot);
}

export function readMyAssignments(
  db: Db,
  expertId: string,
  { cursor }: Input<typeof myAssignmentsInputSchema>,
) {
  return db.transaction(async (tx) => {
    const [expert] = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.id, expertId),
          eq(users.role, 'expert'),
          eq(users.status, 'active'),
          isNull(users.anonymizedAt),
        ),
      );
    if (expert === undefined) throw wrongRole();
    // A blocked expert can't read their own private details, as with `myOffers`.
    await requirePrivateReadAccess(tx, expertId);
    const { items, nextCursor } = await readSaved(tx, eq(projectAssignments.expertId, expertId), {
      cursor,
    });
    return myAssignmentsReplySchema.parse({
      items: items.map(({ expertId: _expertId, fullName: _fullName, ...item }) => item),
      nextCursor,
    });
  }, snapshot);
}

/** Never allows an assignment by itself. The action checks everything again. */
export function readPreview(
  db: Db,
  actorId: string,
  { projectId, expertId }: Input<typeof previewInputSchema>,
) {
  return db.transaction(async (tx) => {
    const stopped = checkScope(await readScope(tx, { actorId, projectId, expertId }));
    if (stopped?.kind === 'error') throw scopeError(stopped.reason);
    const { id, name } = await readProject(tx, projectId);
    const [person] = await tx
      .select({ id: users.id, fullName: users.fullName })
      .from(users)
      .where(and(eq(users.id, expertId), isNull(users.anonymizedAt)));
    const reply = (result: object) =>
      previewReplySchema.parse({ project: { id, name }, person: person ?? null, result });

    if (stopped !== null) {
      const { assignmentId } = stopped.refusal;
      const { items } = await readSaved(tx, eq(projectAssignments.id, assignmentId));
      const [saved] = items;
      return reply({
        status: 'saved',
        assignment: {
          assignmentId,
          jobTitle: saved?.jobTitle ?? null,
          terms: saved?.terms ?? null,
          assignedAt: saved?.assignedAt ?? null,
        },
      });
    }

    const clock = await readDecisionClock(tx);
    const result = checkPreview(await readFacts(tx, { projectId, expertId, clock }), clock);
    if (result.kind === 'refused') return reply(result.refusal);
    const [job] = await tx
      .select({ title: jobs.title })
      .from(applications)
      .innerJoin(jobs, eq(jobs.id, applications.jobId))
      .where(eq(applications.id, result.expected.applicationId));
    return reply({ status: 'can_assign', jobTitle: job?.title, expected: result.expected });
  }, snapshot);
}

/** Used by the action to make sure the consent it uses is still the one it checked. */
export const consentTermsMatch = (terms: z.infer<typeof agreedTermsSchema>) => {
  const { rateMinor, currency, rateUnit, hoursPerWeek, startsOn } =
    getTableColumns(projectConsents);
  return and(
    eq(rateMinor, terms.rateMinor),
    eq(currency, terms.currency),
    eq(rateUnit, terms.rateUnit),
    sql`${hoursPerWeek} IS NOT DISTINCT FROM ${terms.hoursPerWeek}::smallint`,
    sql`${startsOn} IS NOT DISTINCT FROM ${terms.startsOn}::date`,
  );
};
