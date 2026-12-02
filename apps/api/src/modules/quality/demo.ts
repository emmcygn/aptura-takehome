import {
  aiAssessments,
  assignmentQualityReviews,
  assignmentWorkSamples,
  newId,
  projectAssignments,
  projects,
  users,
  type Db,
} from '@aptura/db';
import { and, eq, inArray } from 'drizzle-orm';
import { fakeGrade } from './assessor.js';
import { SEED_RUBRICS } from './rubric-fixtures.js';
import { insertSeedRubric } from './rubrics.js';
import { recomputeReviews } from './review.js';

/*
 * Made-up review history for the demo: one finished project with eight
 * seeded experts, covering every tier. All names, emails and work are
 * invented; the experts come from the core seed.
 */

export const DEMO_QUALITY_PROJECT = 'Clinical evidence review (Nov)';

type Level = 'excellent' | 'good' | 'mediocre' | 'thin' | 'terse';

interface Profile {
  email: string;
  /** Days before now that they joined. */
  joinedDaysAgo: number;
  tasks: number;
  level: Level;
  /** Gold tasks get every other slot; `goldWrong` of them are wrong. */
  goldEvery: number;
  goldWrong: number;
  /** Ops scores, repeated over the reviewed tasks. Null: not reviewed yet. */
  reviewerScores: readonly number[];
  /** How many tasks have an ops score. */
  reviewed: number;
  responseHours: number;
  /** Tasks handed in after the 48-hour deadline. */
  late: number;
  abandoned: number;
  complianceBreach?: boolean;
}

/** Started 60 days ago, ended 20 days ago. */
const PROJECT_START_DAYS = 60;
const PROJECT_END_DAYS = 20;

export const DEMO_QUALITY_PROFILES: readonly Profile[] = [
  // The great clinician: Re-staff priority.
  {
    email: 'liora.venn@example.com',
    joinedDaysAgo: 60,
    tasks: 24,
    level: 'excellent',
    goldEvery: 1,
    goldWrong: 0,
    reviewerScores: [5, 5, 5, 4],
    reviewed: 24,
    responseHours: 3,
    late: 0,
    abandoned: 0,
  },
  // Solid: Eligible.
  {
    email: 'tamsin.vale@example.com',
    joinedDaysAgo: 60,
    tasks: 18,
    level: 'good',
    goldEvery: 1,
    goldWrong: 2,
    reviewerScores: [4, 4, 4, 3],
    reviewed: 18,
    responseHours: 10,
    late: 1,
    abandoned: 0,
  },
  // Mixed: Needs review on a wide, middling band.
  {
    email: 'bria.lorne@example.com',
    joinedDaysAgo: 58,
    tasks: 16,
    level: 'mediocre',
    goldEvery: 1,
    goldWrong: 4,
    reviewerScores: [3, 3, 2, 3],
    reviewed: 16,
    responseHours: 20,
    late: 3,
    abandoned: 0,
  },
  // Barely gave input: Do not re-staff, THIN_INPUT, and the human agreed.
  {
    email: 'niko.arlen@example.com',
    joinedDaysAgo: 60,
    tasks: 14,
    level: 'thin',
    goldEvery: 1,
    goldWrong: 7,
    reviewerScores: [1, 2, 1, 1],
    reviewed: 14,
    responseHours: 36,
    late: 5,
    abandoned: 2,
  },
  // The AI judge and the human disagree: Needs review.
  {
    email: 'elena.petrova@example.com',
    joinedDaysAgo: 59,
    tasks: 14,
    level: 'terse',
    goldEvery: 1,
    goldWrong: 0,
    reviewerScores: [5, 5, 4, 5],
    reviewed: 14,
    responseHours: 6,
    late: 0,
    abandoned: 0,
  },
  // Good work, but a compliance breach: Do not re-staff.
  {
    email: 'dario.quin@example.com',
    joinedDaysAgo: 60,
    tasks: 14,
    level: 'good',
    goldEvery: 1,
    goldWrong: 1,
    reviewerScores: [4, 4, 5, 4],
    reviewed: 14,
    responseHours: 8,
    late: 0,
    abandoned: 0,
    complianceBreach: true,
  },
  // The late joiner: same quality as the priority expert, four tasks. Provisional.
  {
    email: 'hugo.almeida@example.com',
    joinedDaysAgo: 26,
    tasks: 4,
    level: 'excellent',
    goldEvery: 1,
    goldWrong: 0,
    reviewerScores: [5, 5, 5, 4],
    reviewed: 4,
    responseHours: 3,
    late: 0,
    abandoned: 0,
  },
  // Plenty of good work, but ops has only scored two tasks: Provisional until reviewed.
  {
    email: 'mirela.stone@example.com',
    joinedDaysAgo: 60,
    tasks: 14,
    level: 'excellent',
    goldEvery: 1,
    goldWrong: 0,
    reviewerScores: [5],
    reviewed: 2,
    responseHours: 4,
    late: 0,
    abandoned: 0,
  },
];

const TEXTS: Record<Level, readonly string[]> = {
  excellent: [
    'The primary endpoint is progression-free survival, but the sample size assumes a hazard ratio of 0.5, which is optimistic; at 0.7 power drops to about 45%. Exclusion criteria omit prior immunotherapy. There is no interim safety analysis and radiology review is not blinded, a source of bias. Recommend recalculating power and adding a data monitoring committee.',
    'Dose escalation uses a 3+3 design with no dose-limiting toxicity window, so cohorts may escalate before late toxicity appears. Grade adverse events with CTCAE v5. Eligibility needs a creatinine clearance threshold because the drug is renally cleared. Add a safety stopping rule after two grade 4 events.',
    'The control arm is best supportive care, but the biomarker-positive subgroup now has a targeted standard of care, so the control is not ethical in two countries. Randomisation is 2:1 without stratification by biomarker, risking imbalance. Recommend an active control, stratified randomisation and an updated consent form.',
    'Inclusion requires ECOG 0 to 1 but never defines measurable disease; add RECIST 1.1. Exclusion should cover active brain metastases and prior grade 3 immune-related adverse events. The age cap of 70 has no safety rationale and biases eligibility away from real patients.',
  ],
  good: [
    'The endpoint is reasonable, but the sample size relies on an optimistic hazard ratio, so power is likely too low. Exclusion criteria should mention prior immunotherapy, and an interim safety analysis would help catch early harm.',
    'The 3+3 dose escalation lacks a clear dose-limiting toxicity window. Adverse events should be graded on CTCAE, and the eligibility criteria should state a renal function threshold for safety.',
    'The control arm may be outdated for the biomarker group, and randomisation is not stratified by biomarker status, which could bias the comparison. Consider an active control and review the consent wording.',
  ],
  mediocre: [
    'The sample size might be a bit small and the endpoint seems fine overall. Probably worth checking the power calculation again, and maybe add a couple more exclusion items.',
    'Dose escalation follows a 3+3 design, which is common. Adverse events should be graded with a standard scale. The eligibility section is long but reasonable overall.',
    'The control arm is supportive care, acceptable in some settings. Consider whether it is still appropriate given newer treatments and whether patients will consent.',
  ],
  thin: ['Looks ok.', 'Fine, no major issues.', 'idk, seems standard', 'Agree with the protocol.'],
  terse: [
    'HR 0.5 too optimistic; underpowered. No interim safety analysis. Radiology unblinded.',
    'No DLT window in 3+3. Use CTCAE v5. Add creatinine clearance.',
    'Control outdated for biomarker-positive. Stratify randomisation.',
    'Add RECIST 1.1; exclude active brain metastases.',
  ],
};

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Repeat-safe: does nothing once the demo project exists. */
export async function seedQualityDemo(db: Db, now = new Date()): Promise<void> {
  const emails = DEMO_QUALITY_PROFILES.map(({ email }) => email);
  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.name, DEMO_QUALITY_PROJECT));
    if (existing !== undefined) return;
    const people = await tx
      .select({ id: users.id, email: users.email, role: users.role })
      .from(users)
      .where(inArray(users.email, [...emails, 'olivia.park@aptura.test']));
    const idOf = new Map(people.map(({ id, email }) => [String(email).toLowerCase(), id]));
    const ops = idOf.get('olivia.park@aptura.test');
    // Without the core seed's people there is nothing to review.
    if (ops === undefined || emails.some((email) => !idOf.has(email))) return;

    const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS);
    const projectId = newId();
    await tx.insert(projects).values({
      id: projectId,
      name: DEMO_QUALITY_PROJECT,
      clientName: 'Meridian Health',
      description: 'Made-up demo project: review oncology trial protocols against a checklist.',
      status: 'completed',
      requiredSkills: ['clinical trials', 'protocol review'],
      requiredDomains: ['oncology'],
      headcountTarget: 8,
      startsOn: daysAgo(PROJECT_START_DAYS).toISOString().slice(0, 10),
      endsOn: daysAgo(PROJECT_END_DAYS).toISOString().slice(0, 10),
      createdBy: ops,
      createdAt: daysAgo(PROJECT_START_DAYS + 5),
    });

    for (const profile of DEMO_QUALITY_PROFILES) {
      const expertId = idOf.get(profile.email);
      if (expertId === undefined) continue;
      const assignedAt = daysAgo(profile.joinedDaysAgo);
      const endedAt = daysAgo(PROJECT_END_DAYS);
      const assignmentId = newId();
      await tx.insert(projectAssignments).values({
        id: assignmentId,
        projectId,
        expertId,
        status: 'completed',
        roleTitle: 'Protocol reviewer',
        assignedBy: ops,
        assignedAt,
        endedAt,
        createdAt: assignedAt,
      });
      const span = endedAt.getTime() - assignedAt.getTime() - 3 * DAY_MS;
      const texts = TEXTS[profile.level];
      for (let index = 0; index < profile.tasks; index += 1) {
        const handedOut = new Date(
          assignedAt.getTime() + Math.floor((span * index) / profile.tasks),
        );
        const abandoned = index >= profile.tasks - profile.abandoned;
        const late = !abandoned && index < profile.late;
        const submittedAt = abandoned
          ? null
          : new Date(handedOut.getTime() + (late ? 60 : profile.responseHours) * HOUR_MS);
        const isGold = index % profile.goldEvery === 0 && !abandoned;
        const goldIndex = Math.floor(index / profile.goldEvery);
        const reviewed = !abandoned && index < profile.reviewed;
        const outputText = abandoned ? null : (texts[index % texts.length] ?? null);
        const sampleId = newId();
        await tx.insert(assignmentWorkSamples).values({
          id: sampleId,
          assignmentId,
          taskRef: `protocol_${String(index + 1).padStart(3, '0')}`,
          assignedAt: handedOut,
          dueAt: new Date(handedOut.getTime() + 48 * HOUR_MS),
          submittedAt,
          abandoned,
          outputText,
          goldCorrect: isGold ? goldIndex >= profile.goldWrong : null,
          reviewerScore: reviewed
            ? (profile.reviewerScores[index % profile.reviewerScores.length] ?? null)
            : null,
          reviewedAt: reviewed ? (submittedAt ?? handedOut) : null,
          reviewedBy: reviewed ? ops : null,
          createdAt: submittedAt ?? handedOut,
        });
        if (outputText !== null) {
          const grade = fakeGrade({ taskRef: 'demo', outputText, reference: null });
          await tx.insert(aiAssessments).values({
            workSampleId: sampleId,
            assessor: grade.assessor,
            rubricVersion: grade.rubricVersion,
            criterionScores: grade.criterionScores,
            pass: grade.pass,
            rationale: grade.rationale,
            evidenceQuotes: grade.evidenceQuotes,
            confidence: grade.confidence,
            flags: grade.flags,
            createdAt: submittedAt ?? handedOut,
          });
        }
      }
    }

    await recomputeReviews(tx, projectId, 'all', now);
    // Compliance is a person's call, so it goes on after the first scoring.
    const breached = DEMO_QUALITY_PROFILES.filter(({ complianceBreach }) => complianceBreach).map(
      ({ email }) => idOf.get(email) ?? '',
    );
    if (breached.length > 0) {
      const rows = await tx
        .select({ id: projectAssignments.id })
        .from(projectAssignments)
        .where(
          and(
            eq(projectAssignments.projectId, projectId),
            inArray(projectAssignments.expertId, breached),
          ),
        );
      for (const { id } of rows) {
        await tx
          .update(assignmentQualityReviews)
          .set({ complianceBreach: true, tier: 'do_not_restaff' })
          .where(eq(assignmentQualityReviews.assignmentId, id));
      }
      await recomputeReviews(tx, projectId, 'all', now);
    }
  });
}

/** The two made-up rubrics, once each. Repeat-safe. */
export async function seedRubricDemo(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    for (const seed of SEED_RUBRICS) await insertSeedRubric(tx, seed);
  });
}
