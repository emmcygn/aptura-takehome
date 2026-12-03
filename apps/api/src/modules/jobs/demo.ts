import {
  assessmentVersions,
  assessments,
  jobListingDetails,
  jobSteps,
  jobs,
  newId,
  users,
  type Db,
} from '@aptura/db';
import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm';

/** One always-open talent-pool job for each domain the core seed covers. */
const EVERGREEN = [
  {
    title: 'Clinical reviewers (ongoing)',
    domain: 'healthcare',
    skills: ['clinical trials', 'protocol review'],
    description:
      'Always open. Get vetted once and be considered for every future healthcare project.',
    withQuiz: true,
  },
  {
    title: 'Financial analysts (ongoing)',
    domain: 'finance',
    skills: ['financial modelling', 'valuation'],
    description: 'Always open. Get vetted once and be considered for every future finance project.',
    withQuiz: false,
  },
  {
    title: 'Legal reviewers (ongoing)',
    domain: 'legal',
    skills: ['contract review'],
    description: 'Always open. Get vetted once and be considered for every future legal project.',
    withQuiz: false,
  },
] as const;

/** Titles of the evergreen jobs this seed adds, so cleanup tools can skip them. */
export const DEMO_EVERGREEN_TITLES: readonly string[] = EVERGREEN.map((item) => item.title);

const MINUTES = { cv: 3, details: 5, identity: 5, contract: 10 };

/** Repeat-safe: a job with the same title and no project is left alone. */
export async function addDemoEvergreenJobs(db: Db): Promise<void> {
  const [owner] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.role, 'ops'))
    .orderBy(asc(users.email))
    .limit(1);
  if (owner === undefined) return;
  const [quiz] = await db
    .select({ id: assessments.id })
    .from(assessments)
    .innerJoin(assessmentVersions, eq(assessmentVersions.assessmentId, assessments.id))
    .where(
      and(
        eq(assessments.kind, 'quiz'),
        eq(assessments.status, 'active'),
        isNotNull(assessmentVersions.publishedAt),
      ),
    )
    .orderBy(asc(assessments.title), asc(assessments.id))
    .limit(1);
  for (const item of EVERGREEN) {
    const [existing] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.title, item.title), isNull(jobs.projectId)));
    if (existing !== undefined) continue;
    await db.transaction(async (tx) => {
      const jobId = newId();
      await tx.insert(jobs).values({
        id: jobId,
        projectId: null,
        title: item.title,
        description: item.description,
        status: 'published',
        skills: [...item.skills],
        domains: [item.domain],
        publishedAt: new Date(),
        createdBy: owner.id,
      });
      await tx.insert(jobListingDetails).values({
        jobId,
        requirements: ['Relevant professional experience'],
        revision: 1,
      });
      const quizId = item.withQuiz ? (quiz?.id ?? null) : null;
      const steps = [
        { kind: 'cv' as const, assessmentId: null, config: { estimatedMinutes: MINUTES.cv } },
        {
          kind: 'details' as const,
          assessmentId: null,
          config: { estimatedMinutes: MINUTES.details },
        },
        ...(quizId === null
          ? []
          : [{ kind: 'assessment' as const, assessmentId: quizId, config: {} }]),
        {
          kind: 'identity' as const,
          assessmentId: null,
          config: { estimatedMinutes: MINUTES.identity },
        },
        {
          kind: 'contract' as const,
          assessmentId: null,
          config: { estimatedMinutes: MINUTES.contract },
        },
      ];
      await tx
        .insert(jobSteps)
        .values(steps.map((step, index) => ({ id: newId(), jobId, position: index + 1, ...step })));
    });
  }
}
