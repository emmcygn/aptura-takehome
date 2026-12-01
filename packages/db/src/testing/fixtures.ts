import type { Db } from '../client.js';
import { newId } from '../ids.js';
import {
  applicationSteps,
  applications,
  assessmentVersions,
  assessments,
  contractTemplateVersions,
  contractTemplates,
  jobSteps,
  jobs,
  projects,
  users,
  type StepKind,
  type UserRole,
} from '../schema/index.js';

/** Postgres SQLSTATE codes the constraint tests assert on. */
export const SQLSTATE = {
  uniqueViolation: '23505',
  foreignKeyViolation: '23503',
  checkViolation: '23514',
  restrictViolation: '23001',
  invalidTransactionState: '25000',
  serializationFailure: '40001',
  deadlockDetected: '40P01',
  insufficientPrivilege: '42501',
  prerequisiteState: '55000',
} as const;

/** What Postgres said when it refused a statement. */
export interface Rejection {
  code: string;
  /** Name of the constraint, for errors that carry one. */
  constraint: string | null;
}

/** Run a statement that must fail and return the error Postgres raised. */
export async function rejectionOf(statement: Promise<unknown>): Promise<Rejection> {
  const outcome = await rejectionOrSuccess(statement);
  if (outcome === 'succeeded')
    throw new Error('expected the statement to be rejected, but it succeeded');
  return outcome;
}

/** Capture the SQL result when either success or failure is possible in a race. */
export async function rejectionOrSuccess(
  statement: Promise<unknown>,
): Promise<Rejection | 'succeeded'> {
  try {
    await statement;
  } catch (error) {
    let current: unknown = error;
    while (current instanceof Error) {
      if ('code' in current && typeof current.code === 'string') {
        const constraint =
          'constraint_name' in current && typeof current.constraint_name === 'string'
            ? current.constraint_name
            : null;
        return { code: current.code, constraint };
      }
      current = current.cause;
    }
    throw error;
  }
  return 'succeeded';
}

/** Run a statement that must fail and return the SQLSTATE it failed with. */
export async function sqlStateOf(statement: Promise<unknown>): Promise<string> {
  return (await rejectionOf(statement)).code;
}

function only<T>(rows: T[]): T {
  const [row] = rows;
  if (!row) throw new Error('insert returned no row');
  return row;
}

export async function makeUser(db: Db, role: UserRole, fullName = 'Test Person') {
  const id = newId();
  return only(
    await db
      .insert(users)
      .values({ id, role, email: `${id}@example.test`, passwordHash: 'not-a-real-hash', fullName })
      .returning(),
  );
}

export async function makeProject(db: Db, createdBy: string) {
  return only(await db.insert(projects).values({ name: 'Atlas', createdBy }).returning());
}

export async function makeJob(db: Db, createdBy: string, projectId: string | null = null) {
  return only(
    await db
      .insert(jobs)
      .values({ projectId, title: 'Data engineer', description: 'Build pipelines.', createdBy })
      .returning(),
  );
}

export async function makeJobStep(
  db: Db,
  jobId: string,
  position: number,
  kind: StepKind,
  assessmentId: string | null = null,
) {
  return only(
    await db.insert(jobSteps).values({ jobId, position, kind, assessmentId }).returning(),
  );
}

export async function makeApplication(db: Db, expertId: string, jobId: string) {
  return only(await db.insert(applications).values({ expertId, jobId }).returning());
}

export async function makeApplicationStep(
  db: Db,
  application: { id: string; jobId: string },
  jobStepId: string,
) {
  return only(
    await db
      .insert(applicationSteps)
      .values({ applicationId: application.id, jobId: application.jobId, jobStepId })
      .returning(),
  );
}

export async function makeAssessment(
  db: Db,
  createdBy: string,
  options: { publish?: boolean; maxAttempts?: number | null } = {},
) {
  const assessment = only(
    await db.insert(assessments).values({ kind: 'quiz', title: 'SQL quiz', createdBy }).returning(),
  );
  const version = only(
    await db
      .insert(assessmentVersions)
      .values({
        assessmentId: assessment.id,
        version: 1,
        content: { questions: [] },
        passScore: 70,
        maxAttempts: options.maxAttempts === undefined ? 2 : options.maxAttempts,
        publishedAt: options.publish === false ? null : new Date(),
        createdBy,
      })
      .returning(),
  );
  return { assessment, version };
}

export async function makeContractTemplate(
  db: Db,
  createdBy: string,
  options: { publish?: boolean } = {},
) {
  const template = only(
    await db
      .insert(contractTemplates)
      .values({ key: `msa_${newId().replaceAll('-', '').slice(-12)}`, name: 'MSA', createdBy })
      .returning(),
  );
  const version = only(
    await db
      .insert(contractTemplateVersions)
      .values({
        templateId: template.id,
        version: 1,
        body: 'Agreement between Aptura and {{legal_name}}.',
        publishedAt: options.publish === false ? null : new Date(),
        createdBy,
      })
      .returning(),
  );
  return { template, version };
}
