import {
  applications,
  expertProfiles,
  jobs,
  projectAssignments,
  projects,
  users,
  type Db,
  type Tx,
} from '@aptura/db';
import { RATE_UNITS } from '@aptura/db/enums';
import { formatPay } from '@aptura/domain';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  staffingCheckInputSchema,
  type StaffingCheck,
  type StaffingRefusal,
  type StaffingService,
} from '../../contracts/staffing.js';
import { AppError } from '../../core/errors/app-error.js';

const termsSchema = z.strictObject({
  rateMinor: z.int32().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  rateUnit: z.enum(RATE_UNITS),
  hoursPerWeek: z.int().min(1).max(168).nullable(),
  startsOn: z.iso.date().nullable(),
});
const validPay: (terms: z.infer<typeof termsSchema>) => boolean = (terms) => {
  try {
    formatPay(terms);
    return true;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
};

const actionScope = staffingCheckInputSchema.omit({ expertIds: true }).extend({
  expertId: z.uuid(),
});
const assignSchema = actionScope.extend({
  expected: z.strictObject({
    applicationId: z.uuid(),
    consentId: z.uuid(),
    terms: termsSchema.refine(validPay),
  }),
  override: z
    .strictObject({
      seen: z.strictObject({
        active: z.int().nonnegative(),
        target: z.int().positive().nullable(),
      }),
      reason: z.string().trim().min(1),
    })
    .nullable(),
});
const inviteSchema = actionScope.extend({
  expectedApplicationId: z.uuid(),
  terms: termsSchema
    .extend({ message: z.string().nullable(), expiresInDays: z.int().positive() })
    .refine(validPay),
});

function parseInput<Output>(schema: z.ZodType<Output>, input: unknown): Output {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new AppError({
      code: 'BAD_REQUEST',
      reason: 'invalid_input',
      message: 'Some of the values are not valid.',
    });
  }
  return parsed.data;
}

function missingRecord(): AppError {
  return new AppError({
    code: 'NOT_FOUND',
    reason: 'not_found',
    message: 'The project or expert could not be found.',
  });
}

async function loadScope(
  tx: Tx,
  { actorId, projectId, expertIds }: z.infer<typeof staffingCheckInputSchema>,
) {
  const [actor] = await tx
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.id, actorId),
        eq(users.role, 'ops'),
        eq(users.status, 'active'),
        sql`${users.anonymizedAt} IS NULL`,
      ),
    );
  if (actor === undefined) {
    throw new AppError({
      code: 'FORBIDDEN',
      reason: 'wrong_role',
      message: 'You do not have access to this.',
    });
  }

  const [project] = await tx
    .select({ id: projects.id, status: projects.status })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (project === undefined) throw missingRecord();

  const people =
    expertIds.length === 0
      ? []
      : await tx
          .select({
            id: users.id,
            accountInactive: sql<boolean>`(${users.status} <> 'active' OR ${users.anonymizedAt} IS NOT NULL)`,
            poolStatus: expertProfiles.poolStatus,
          })
          .from(expertProfiles)
          .innerJoin(users, eq(users.id, expertProfiles.userId))
          .where(inArray(users.id, expertIds));
  if (people.length !== expertIds.length) throw missingRecord();
  return { project, people };
}

type StaffingScope = Awaited<ReturnType<typeof loadScope>>;

function initialRefusal(
  person: StaffingScope['people'][number],
  project: StaffingScope['project'],
  assignmentId: string | undefined,
): StaffingRefusal | undefined {
  if (assignmentId !== undefined) return { status: 'already_assigned', assignmentId };
  if (person.accountInactive) return { status: 'not_eligible', reason: 'account_inactive' };
  if (person.poolStatus === 'paused') return { status: 'not_eligible', reason: 'pool_paused' };
  if (person.poolStatus === 'blocked') return { status: 'not_eligible', reason: 'pool_blocked' };
  if (project.status !== 'active') return { status: 'not_eligible', reason: 'project_not_active' };
}

async function checkCandidates(
  tx: Tx,
  input: z.infer<typeof staffingCheckInputSchema>,
): Promise<StaffingCheck[]> {
  const { project, people } = await loadScope(tx, input);
  if (people.length === 0) return [];

  const assignments = await tx
    .select({ id: projectAssignments.id, expertId: projectAssignments.expertId })
    .from(projectAssignments)
    .where(
      and(
        eq(projectAssignments.projectId, project.id),
        eq(projectAssignments.status, 'active'),
        inArray(projectAssignments.expertId, input.expertIds),
      ),
    );
  const assignmentByExpert = new Map(assignments.map((row) => [row.expertId, row.id]));
  const refusals = new Map(
    people.map((person) => [
      person.id,
      initialRefusal(person, project, assignmentByExpert.get(person.id)),
    ]),
  );
  const candidates = people.filter((person) => refusals.get(person.id) === undefined);

  const choices =
    candidates.length === 0
      ? []
      : await tx
          .selectDistinctOn([applications.expertId], {
            id: applications.id,
            expertId: applications.expertId,
          })
          .from(applications)
          .innerJoin(jobs, eq(jobs.id, applications.jobId))
          .where(
            and(
              inArray(
                applications.expertId,
                candidates.map(({ id }) => id),
              ),
              eq(applications.status, 'ready'),
            ),
          )
          .orderBy(
            applications.expertId,
            sql`CASE WHEN ${jobs.projectId} = ${project.id} THEN 0 ELSE 1 END`,
            desc(applications.statusChangedAt),
            desc(applications.id),
          );
  const applicationByExpert = new Map(choices.map((row) => [row.expertId, row.id]));
  return input.expertIds.map((expertId): StaffingCheck => {
    const refusal = refusals.get(expertId.toLowerCase());
    const applicationId = applicationByExpert.get(expertId.toLowerCase()) ?? null;
    const candidate = { expertId, applicationId, staffingUrl: `/projects/${project.id}/staffing` };
    if (refusal !== undefined) return { ...candidate, ...refusal };
    if (applicationId === null) {
      return { ...candidate, status: 'not_eligible', reason: 'no_ready_application' };
    }
    // Accepted offers do not establish a current, unconsumed project-consent record.
    return { ...candidate, status: 'needs_consent' };
  });
}

const readSnapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

export function createStaffingService(db: Db): StaffingService {
  return {
    async check(input) {
      const scope = parseInput(staffingCheckInputSchema, input);
      return db.transaction((tx) => checkCandidates(tx, scope), readSnapshot);
    },
    async assign(input) {
      const { actorId, projectId, expertId } = parseInput(assignSchema, input);
      return db.transaction(async (tx) => {
        await loadScope(tx, { actorId, projectId, expertIds: [expertId] });
        return { expertId, status: 'not_eligible', reason: 'terms_unavailable' };
      }, readSnapshot);
    },
    async invite(input) {
      const { actorId, projectId, expertId } = parseInput(inviteSchema, input);
      return db.transaction(async (tx) => {
        await loadScope(tx, { actorId, projectId, expertIds: [expertId] });
        return { expertId, status: 'not_eligible', reason: 'invitations_unavailable' };
      }, readSnapshot);
    },
  };
}
