import {
  applicationSteps,
  applications,
  assessmentVersions,
  assessments,
  jobSteps,
  newId,
  projects,
  type Db,
  type Tx,
} from '@aptura/db';
import { eq } from 'drizzle-orm';
import type { JobInput } from '../modules/jobs/schemas.js';
import { createTestApp, insertAccount, TestBrowser } from './app.js';
import { insertUser } from './database.js';

export async function insertProject(
  db: Db,
  createdBy: string,
  status: 'draft' | 'active' | 'paused' | 'completed' | 'archived' = 'active',
  id = newId(),
) {
  await db.insert(projects).values({ id, name: `Project ${id.slice(-6)}`, status, createdBy });
  return id;
}

export async function insertQuiz(
  db: Db,
  createdBy: string,
  options: {
    kind?: 'quiz' | 'written' | 'video_interview';
    status?: 'draft' | 'active' | 'archived';
    published?: boolean;
    timeLimitSeconds?: number | null;
  } = {},
) {
  const id = newId();
  await db.insert(assessments).values({
    id,
    kind: options.kind ?? 'quiz',
    title: `Quiz ${id.slice(-6)}`,
    status: options.status ?? 'active',
    createdBy,
  });
  await db.insert(assessmentVersions).values({
    assessmentId: id,
    version: 1,
    content: {},
    passScore: 70,
    timeLimitSeconds: options.timeLimitSeconds ?? null,
    publishedAt: options.published === false ? null : new Date(),
    createdBy,
  });
  return id;
}

/** An application with a step on every job step, as an expert starting would make. */
export async function insertApplication(db: Db | Tx, jobId: string) {
  const expert = await insertUser(db as Db, 'expert');
  const applicationId = newId();
  await db.insert(applications).values({ id: applicationId, expertId: expert.id, jobId });
  const steps = await db
    .select({ id: jobSteps.id })
    .from(jobSteps)
    .where(eq(jobSteps.jobId, jobId));
  if (steps.length > 0) {
    await db
      .insert(applicationSteps)
      .values(steps.map((step) => ({ applicationId, jobId, jobStepId: step.id })));
  }
  return applicationId;
}

export function jobInput(projectId: string | null, overrides: Partial<JobInput> = {}): JobInput {
  return {
    title: 'Senior analyst',
    description: 'Review evidence and write up findings.',
    projectId,
    requirements: ['Five years of experience'],
    skills: ['research'],
    domains: ['finance'],
    pay: null,
    assessmentIds: [],
    estimates: { cv: 3, details: 5, identity: 5, contract: 10 },
    ...overrides,
  };
}

/** An ops user signed in through the ops site. */
export async function signInOps(db: Db) {
  const app = createTestApp(db);
  const ops = await insertAccount(db, 'ops');
  const browser = new TestBrowser(app);
  await browser.signIn('ops', ops.email);
  return { app, ops, browser };
}
