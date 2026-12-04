import {
  contracts,
  contractTemplates,
  assessmentAttempts,
  assessments,
  expertAvailability,
  expertProfiles,
  files,
  identityVerifications,
  payoutProfiles,
  projectAssignments,
  projects,
  projectInvitations,
  projectTestRequirements,
  jobs,
  type Db,
} from '@aptura/db';
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';

export async function readMySetup(db: Db, expertId: string) {
  const [[profile], [availability], [identity], [bank], [terms], [lastProject], [history]] =
    await Promise.all([
      db
        .select({
          detailsDone: sql<boolean>`${expertProfiles.detailsCompletedAt} IS NOT NULL`,
          cvDone: sql<boolean>`${files.id} IS NOT NULL`,
        })
        .from(expertProfiles)
        .leftJoin(
          files,
          and(
            eq(files.id, expertProfiles.cvFileId),
            eq(files.ownerUserId, expertId),
            isNotNull(files.checkedAt),
            isNull(files.deletedAt),
          ),
        )
        .where(eq(expertProfiles.userId, expertId)),
      db
        .select({ confirmedAt: expertAvailability.confirmedAt })
        .from(expertAvailability)
        .where(eq(expertAvailability.expertId, expertId)),
      db
        .select({
          status: identityVerifications.status,
          expiresAt: identityVerifications.expiresAt,
        })
        .from(identityVerifications)
        .where(eq(identityVerifications.expertId, expertId))
        .orderBy(desc(identityVerifications.createdAt), desc(identityVerifications.id))
        .limit(1),
      db
        .select({ status: payoutProfiles.status })
        .from(payoutProfiles)
        .where(eq(payoutProfiles.expertUserId, expertId)),
      db
        .select({ id: contracts.id })
        .from(contracts)
        .innerJoin(contractTemplates, eq(contractTemplates.id, contracts.templateId))
        .where(
          and(
            eq(contracts.expertId, expertId),
            eq(contractTemplates.key, 'msa'),
            eq(contracts.status, 'signed'),
          ),
        )
        .limit(1),
      db
        .select({
          id: projects.id,
          name: projects.name,
          assignedAt: projectAssignments.assignedAt,
          endedAt: projectAssignments.endedAt,
        })
        .from(projectAssignments)
        .innerJoin(projects, eq(projects.id, projectAssignments.projectId))
        .where(
          and(eq(projectAssignments.expertId, expertId), isNotNull(projectAssignments.endedAt)),
        )
        .orderBy(desc(projectAssignments.endedAt), desc(projectAssignments.id))
        .limit(1),
      db
        .select({
          hasAssignment: sql<boolean>`EXISTS (SELECT 1 FROM project_assignments WHERE expert_id = ${expertId}::uuid)`,
          hasInvoice: sql<boolean>`EXISTS (SELECT 1 FROM expert_invoices WHERE expert_user_id = ${expertId}::uuid AND status = 'paid')`,
        })
        .from(expertProfiles)
        .where(eq(expertProfiles.userId, expertId)),
    ]);

  const acceptedTests = await db
    .select({
      invitationId: projectInvitations.id,
      projectId: projectInvitations.projectId,
      assessmentId: projectTestRequirements.assessmentId,
      title: assessments.title,
      jobId: jobs.id,
      jobTitle: jobs.title,
    })
    .from(projectInvitations)
    .innerJoin(
      projectTestRequirements,
      eq(projectTestRequirements.projectId, projectInvitations.projectId),
    )
    .innerJoin(assessments, eq(assessments.id, projectTestRequirements.assessmentId))
    .innerJoin(jobs, eq(jobs.projectId, projectInvitations.projectId))
    .where(
      and(
        eq(projectInvitations.expertId, expertId),
        eq(projectInvitations.status, 'accepted'),
        eq(jobs.status, 'published'),
      ),
    )
    .orderBy(desc(jobs.publishedAt), desc(jobs.id));
  const uniqueTests = [
    ...new Map(
      acceptedTests.map((row) => [`${row.projectId}:${row.assessmentId}`, row] as const),
    ).values(),
  ];
  const testAttempts =
    uniqueTests.length === 0
      ? []
      : await db
          .select({
            assessmentId: assessmentAttempts.assessmentId,
            projectId: assessmentAttempts.projectId,
            status: assessmentAttempts.status,
            awaiting: assessmentAttempts.awaiting,
            passed: assessmentAttempts.passed,
            startedAt: assessmentAttempts.startedAt,
          })
          .from(assessmentAttempts)
          .where(
            and(
              eq(assessmentAttempts.expertId, expertId),
              inArray(
                assessmentAttempts.assessmentId,
                uniqueTests.map(({ assessmentId }) => assessmentId),
              ),
            ),
          )
          .orderBy(desc(assessmentAttempts.startedAt), desc(assessmentAttempts.id));
  const projectTests = uniqueTests.flatMap((test) => {
    const attempts = testAttempts.filter(
      (attempt) =>
        attempt.assessmentId === test.assessmentId && attempt.projectId === test.projectId,
    );
    if (attempts.some(({ passed }) => passed === true)) return [];
    const latest = attempts[0];
    const state =
      latest?.status === 'submitted' || latest?.awaiting === 'system' || latest?.awaiting === 'ops'
        ? 'waiting'
        : latest?.status === 'in_progress'
          ? 'in_progress'
          : 'available';
    const search = new URLSearchParams({
      consentKind: 'invitation',
      consentId: test.invitationId,
    });
    return [
      {
        id: `project-${test.projectId}-${test.assessmentId}`,
        title: test.title,
        jobId: test.jobId,
        jobTitle: test.jobTitle,
        state,
        startPath: `/assessments/start/project/${test.projectId}/${test.assessmentId}?${search}`,
      },
    ];
  });

  const now = Date.now();
  const identityState =
    identity === undefined
      ? 'missing'
      : identity.status === 'approved'
        ? identity.expiresAt !== null && identity.expiresAt.getTime() <= now
          ? 'expired'
          : 'current'
        : identity.status;
  const availabilityState =
    availability === undefined
      ? 'missing'
      : now - availability.confirmedAt.getTime() > 30 * 24 * 60 * 60 * 1000
        ? 'stale'
        : 'current';
  return {
    returning: history?.hasAssignment === true || history?.hasInvoice === true,
    lastProject: lastProject ?? null,
    availability: { state: availabilityState, confirmedAt: availability?.confirmedAt ?? null },
    identity: { state: identityState },
    bank: { state: bank?.status ?? ('not_started' as const) },
    terms: { state: terms === undefined ? ('missing' as const) : ('signed' as const) },
    details: { done: profile?.detailsDone ?? false },
    cv: { done: profile?.cvDone ?? false },
    projectTests,
  };
}
