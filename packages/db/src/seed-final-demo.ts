import { and, eq, inArray, or, sql } from 'drizzle-orm';
import type { Tx } from './client.js';
import { seedId } from './ids.js';
import {
  applicationSteps,
  applications,
  assessmentAttempts,
  assessmentVersions,
  assessments,
  expertAvailability,
  expertInvoiceCounters,
  expertInvoices,
  expertProfiles,
  events,
  files,
  identityVerifications,
  jobs,
  jobSteps,
  payoutProfiles,
  payouts,
  projectAssignmentTerms,
  projectAssignments,
  projectCallInvitees,
  projectCalls,
  projectConsents,
  projectInvitations,
  projects,
  projectTestRequirements,
  agreementAddenda,
  users,
} from './schema/index.js';

const DAY = 24 * 60 * 60 * 1000;
const PROJECT_NAME = 'DCF task batch – December';
const JOB_TITLE = 'DCF model task author';

export const FINAL_DEMO_RECORDS = {
  projects: [PROJECT_NAME],
  jobs: [JOB_TITLE],
} as const;

export const FINAL_DEMO_IDS = {
  project: seedId(`project:${PROJECT_NAME}`),
  job: seedId(`job:${JOB_TITLE}`),
  theo: seedId('expert:theo.marsh@example.com'),
} as const;

export interface FinalDemoSeedOptions {
  now: Date;
  reset?: boolean;
}

const at = (now: Date, days: number) => new Date(now.getTime() + days * DAY);
const date = (value: Date) => value.toISOString().slice(0, 10);

async function userId(tx: Tx, email: string): Promise<string> {
  const [row] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email));
  if (row === undefined) throw new Error(`final demo seed needs ${email}`);
  return row.id;
}

/** Historical decisions make the board's pass-rate header useful without changing card state. */
async function seedDcfDecisions(
  tx: Tx,
  input: {
    assessmentId: string;
    versionId: string;
    now: Date;
    experts: readonly { id: string; passed: boolean }[];
  },
): Promise<void> {
  for (const expert of input.experts) {
    const id = seedId(`dcf:decided-attempt:${expert.id}`);
    const [existing] = await tx
      .select({ id: assessmentAttempts.id })
      .from(assessmentAttempts)
      .where(eq(assessmentAttempts.id, id));
    if (existing !== undefined) continue;
    await tx
      .insert(assessmentAttempts)
      .values({
        id,
        expertId: expert.id,
        assessmentId: input.assessmentId,
        assessmentVersionId: input.versionId,
        projectId: FINAL_DEMO_IDS.project,
        attemptNumber: 1,
        status: 'graded',
        startedAt: at(input.now, -3),
        dueAt: at(input.now, -2),
        submittedAt: at(input.now, -2),
        gradedAt: at(input.now, -2),
        awaiting: null,
        endReason: 'handed_in',
        endedAt: at(input.now, -2),
        autoScore: expert.passed ? 80 : 40,
        finalScore: expert.passed ? 80 : 40,
        passed: expert.passed,
        responses: {},
        grading: {},
        createdAt: at(input.now, -3),
      })
      .onConflictDoNothing();
  }
}

/** Removes only rehearsal state connected to the final DCF project. */
async function clearDcfProject(tx: Tx): Promise<void> {
  const appIds = (
    await tx
      .select({ id: applications.id })
      .from(applications)
      .where(eq(applications.jobId, FINAL_DEMO_IDS.job))
  ).map((row) => row.id);
  const assignmentIds = (
    await tx
      .select({ id: projectAssignments.id })
      .from(projectAssignments)
      .where(eq(projectAssignments.projectId, FINAL_DEMO_IDS.project))
  ).map((row) => row.id);
  if (assignmentIds.length > 0) {
    const invoiceIds = (
      await tx
        .select({ id: expertInvoices.id })
        .from(expertInvoices)
        .where(inArray(expertInvoices.assignmentId, assignmentIds))
    ).map((row) => row.id);
    if (invoiceIds.length > 0)
      await tx.delete(payouts).where(inArray(payouts.invoiceId, invoiceIds));
    await tx.delete(expertInvoices).where(inArray(expertInvoices.assignmentId, assignmentIds));
    // This is the explicit owner-only demo rewind. Keep the evidence trigger
    // ALWAYS-enabled outside this narrow transaction-local delete.
    await tx.execute(
      sql`ALTER TABLE public.project_assignment_terms DISABLE TRIGGER project_assignment_terms_no_delete`,
    );
    await tx
      .delete(projectAssignmentTerms)
      .where(inArray(projectAssignmentTerms.assignmentId, assignmentIds));
    await tx.execute(
      sql`ALTER TABLE public.project_assignment_terms ENABLE ALWAYS TRIGGER project_assignment_terms_no_delete`,
    );
    await tx.delete(projectAssignments).where(inArray(projectAssignments.id, assignmentIds));
  }
  // Reset is an explicit demo-owner operation. Attempts normally retain history;
  // this narrowly lifts that guard for attempts belonging to this one demo project.
  await tx.execute(
    sql`ALTER TABLE public.assessment_attempts DISABLE TRIGGER assessment_attempts_keep_history`,
  );
  await tx
    .delete(assessmentAttempts)
    .where(
      appIds.length === 0
        ? eq(assessmentAttempts.projectId, FINAL_DEMO_IDS.project)
        : or(
            inArray(assessmentAttempts.applicationId, appIds),
            eq(assessmentAttempts.projectId, FINAL_DEMO_IDS.project),
          ),
    );
  await tx.execute(
    sql`ALTER TABLE public.assessment_attempts ENABLE ALWAYS TRIGGER assessment_attempts_keep_history`,
  );
  if (appIds.length > 0) {
    await tx.delete(applicationSteps).where(inArray(applicationSteps.applicationId, appIds));
    await tx.delete(applications).where(inArray(applications.id, appIds));
  }
  const consentIds = (
    await tx
      .select({ id: projectConsents.id })
      .from(projectConsents)
      .where(eq(projectConsents.projectId, FINAL_DEMO_IDS.project))
  ).map((row) => row.id);
  await tx.execute(
    sql`ALTER TABLE public.agreement_addenda DISABLE TRIGGER agreement_addenda_no_delete`,
  );
  if (consentIds.length > 0) {
    await tx.delete(agreementAddenda).where(inArray(agreementAddenda.consentId, consentIds));
  }
  await tx.delete(projectConsents).where(eq(projectConsents.projectId, FINAL_DEMO_IDS.project));
  await tx.delete(agreementAddenda).where(eq(agreementAddenda.projectId, FINAL_DEMO_IDS.project));
  await tx.execute(
    sql`ALTER TABLE public.agreement_addenda ENABLE ALWAYS TRIGGER agreement_addenda_no_delete`,
  );
  await tx
    .delete(projectInvitations)
    .where(eq(projectInvitations.projectId, FINAL_DEMO_IDS.project));
  const callIds = (
    await tx
      .select({ id: projectCalls.id })
      .from(projectCalls)
      .where(eq(projectCalls.projectId, FINAL_DEMO_IDS.project))
  ).map((r) => r.id);
  if (callIds.length > 0)
    await tx.delete(projectCallInvitees).where(inArray(projectCallInvitees.callId, callIds));
  await tx.delete(projectCalls).where(eq(projectCalls.projectId, FINAL_DEMO_IDS.project));
}

/** Idempotent final-demo fixture, usable by the full seed and the one-off CLI. */
export async function seedFinalDemo(tx: Tx, { now, reset = false }: FinalDemoSeedOptions) {
  const [existingProject] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, FINAL_DEMO_IDS.project));
  const olivia = await userId(tx, 'olivia.park@aptura.test');
  const marcus = await userId(tx, 'marcus.reid@aptura.test');
  const [passwordSource] = await tx
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, olivia));
  if (passwordSource === undefined) throw new Error('final demo seed needs an account password');
  const [assessment] = await tx
    .select({ id: assessments.id })
    .from(assessments)
    .where(eq(assessments.title, 'Financial model critique'));
  if (assessment === undefined) throw new Error('final demo seed needs Financial model critique');
  const [version] = await tx
    .select({ id: assessmentVersions.id })
    .from(assessmentVersions)
    .where(eq(assessmentVersions.assessmentId, assessment.id))
    .orderBy(sql`${assessmentVersions.version} DESC`)
    .limit(1);
  if (version === undefined)
    throw new Error('final demo seed needs the published assessment version');

  const ines = await userId(tx, 'ines.castillo@example.com');
  const mara = await userId(tx, 'mara.voss@example.com');
  const hugo = await userId(tx, 'hugo.almeida@example.com');
  const grace = await userId(tx, 'grace.nakamura@example.com');
  const soren = await userId(tx, 'soren.quill@example.com');
  const priya = await userId(tx, 'priya.noll@example.com');
  const keiko = await userId(tx, 'keiko.tanaka@example.com');
  const nadia = seedId('expert:dcf.nadia@example.com');
  const omar = seedId('expert:dcf.omar@example.com');
  const lila = seedId('expert:dcf.lila@example.com');
  const niko = await userId(tx, 'niko.arlen@example.com');
  const rowan = await userId(tx, 'rowan.mire@example.com');
  const selah = await userId(tx, 'selah.north@example.com');
  const milo = await userId(tx, 'milo.fen@example.com');
  const cato = await userId(tx, 'cato.wynn@example.com');
  const oren = await userId(tx, 'oren.pike@example.com');
  const decided = [
    { id: niko, passed: true },
    { id: rowan, passed: false },
    { id: selah, passed: false },
    { id: milo, passed: false },
    { id: cato, passed: false },
    { id: oren, passed: false },
  ] as const;

  if (existingProject !== undefined && !reset) {
    await seedDcfDecisions(tx, {
      assessmentId: assessment.id,
      versionId: version.id,
      now,
      experts: decided,
    });
    return { projectId: FINAL_DEMO_IDS.project, jobId: FINAL_DEMO_IDS.job, linkedCards: 11 };
  }

  if (reset) await clearDcfProject(tx);

  await tx
    .insert(projects)
    .values({
      id: FINAL_DEMO_IDS.project,
      name: PROJECT_NAME,
      clientName: 'Lab partner (confidential)',
      description: 'Write and review short discounted cash flow model tasks for an AI evaluation.',
      status: 'active',
      requiredSkills: ['financial modelling', 'valuation'],
      requiredDomains: ['finance'],
      headcountTarget: 6,
      targetPassRatePct: 15,
      startsOn: date(now),
      endsOn: date(at(now, 21)),
      createdBy: olivia,
      createdAt: now,
    })
    .onConflictDoUpdate({
      target: projects.id,
      set: {
        name: PROJECT_NAME,
        clientName: 'Lab partner (confidential)',
        status: 'active',
        requiredDomains: ['finance'],
        headcountTarget: 6,
        targetPassRatePct: 15,
        startsOn: date(now),
        endsOn: date(at(now, 21)),
      },
    });
  await tx
    .insert(projectTestRequirements)
    .values({
      id: seedId('dcf:project-test'),
      projectId: FINAL_DEMO_IDS.project,
      assessmentId: assessment.id,
      createdBy: olivia,
    })
    .onConflictDoNothing();

  await tx
    .insert(jobs)
    .values({
      id: FINAL_DEMO_IDS.job,
      projectId: FINAL_DEMO_IDS.project,
      title: JOB_TITLE,
      description: 'Write concise DCF modelling tasks and review the expected analysis.',
      status: 'published',
      skills: ['financial modelling', 'valuation', 'discounted cash flow'],
      domains: ['finance'],
      rateMinMinor: 7500,
      rateMaxMinor: 9000,
      rateCurrency: 'GBP',
      rateUnit: 'hour',
      expectedUnits: 15,
      publishedAt: now,
      createdBy: olivia,
      createdAt: now,
    })
    .onConflictDoUpdate({
      target: jobs.id,
      set: {
        status: 'published',
        expectedUnits: 15,
        rateMinMinor: 7500,
        rateMaxMinor: 9000,
        rateCurrency: 'GBP',
        rateUnit: 'hour',
        publishedAt: now,
      },
    });

  const stepSeeds = [
    ['cv', null],
    ['details', null],
    ['project_test', assessment.id],
    ['identity', null],
    ['contract', null],
  ] as const;
  for (const [index, [kind, assessmentId]] of stepSeeds.entries()) {
    await tx
      .insert(jobSteps)
      .values({
        id: seedId(`dcf:step:${kind}`),
        jobId: FINAL_DEMO_IDS.job,
        position: index + 1,
        kind,
        assessmentId,
      })
      .onConflictDoNothing();
  }

  const [financial] = await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(eq(jobs.title, 'Financial model auditor'));
  if (financial !== undefined)
    await tx
      .update(jobs)
      .set({
        status: 'published',
        rateMinMinor: 7500,
        rateMaxMinor: 9000,
        rateCurrency: 'GBP',
        rateUnit: 'hour',
        expectedUnits: 14,
        publishedAt: sql`coalesce(${jobs.publishedAt}, now())`,
        closedAt: null,
      })
      .where(eq(jobs.id, financial.id));

  await tx
    .insert(users)
    .values({
      id: FINAL_DEMO_IDS.theo,
      role: 'expert',
      email: 'theo.marsh@example.com',
      fullName: 'Theo Marsh',
      passwordHash: passwordSource.passwordHash,
      createdAt: at(now, -1),
    })
    .onConflictDoNothing();
  await tx
    .insert(events)
    .values({
      id: seedId('event:theo:registered'),
      actorUserId: FINAL_DEMO_IDS.theo,
      actorRole: 'expert',
      type: 'user.registered',
      subjectType: 'user',
      subjectId: FINAL_DEMO_IDS.theo,
      expertId: FINAL_DEMO_IDS.theo,
      payload: { role: 'expert' },
      occurredAt: at(now, -1),
    })
    .onConflictDoNothing();
  await tx
    .update(expertProfiles)
    .set({
      headline: 'Former sell-side equity research analyst',
      countryCode: 'GB',
      timezone: 'Europe/London',
      skills: ['equity research', 'valuation', 'discounted cash flow'],
      domains: ['finance'],
      yearsExperience: 8,
      detailsCompletedAt: null,
      cvFileId: null,
    })
    .where(eq(expertProfiles.userId, FINAL_DEMO_IDS.theo));

  const light = [
    { name: 'Nadia Holt', email: 'dcf.nadia@example.com' },
    { name: 'Omar Bell', email: 'dcf.omar@example.com' },
    { name: 'Lila Chen', email: 'dcf.lila@example.com' },
  ];
  for (const person of light) {
    const id = seedId(`expert:${person.email}`);
    await tx
      .insert(users)
      .values({
        id,
        role: 'expert',
        email: person.email,
        fullName: person.name,
        passwordHash: passwordSource.passwordHash,
        createdAt: at(now, -5),
      })
      .onConflictDoNothing();
    await tx
      .insert(events)
      .values({
        id: seedId(`event:${person.email}:registered`),
        actorUserId: id,
        actorRole: 'expert',
        type: 'user.registered',
        subjectType: 'user',
        subjectId: id,
        expertId: id,
        payload: { role: 'expert' },
        occurredAt: at(now, -5),
      })
      .onConflictDoNothing();
    const cvId = seedId(`cv:${person.email}`);
    await tx
      .insert(files)
      .values({
        id: cvId,
        ownerUserId: id,
        kind: 'cv',
        storageKey: `cv/${id}/${cvId}`,
        contentType: 'application/pdf',
        sizeBytes: 1024,
        sha256: 'a'.repeat(64),
        originalFilename: 'finance-cv.pdf',
        uploadedAt: at(now, -5),
        checkedAt: at(now, -5),
        createdAt: at(now, -5),
      })
      .onConflictDoNothing();
    await tx
      .update(expertProfiles)
      .set({
        legalName: person.name,
        phone: '+44 7700 900123',
        countryCode: 'GB',
        timezone: 'Europe/London',
        headline: 'Finance and valuation specialist',
        skills: ['financial modelling', 'valuation'],
        domains: ['finance'],
        yearsExperience: 9,
        weeklyHoursAvailable: 20,
        detailsCompletedAt: at(now, -5),
        cvFileId: cvId,
      })
      .where(eq(expertProfiles.userId, id));
  }

  // This old pool application powered a cut demo path. Keep its history but do not offer the
  // same evergreen job again in the final-build eligible feed.
  if (existingProject === undefined) {
    const [oldPoolJob] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(eq(jobs.title, 'Join the Aptura expert pool'));
    if (oldPoolJob !== undefined) {
      await tx
        .update(applications)
        .set({ status: 'declined', withdrawnAt: null, statusChangedAt: at(now, -44) })
        .where(and(eq(applications.expertId, ines), eq(applications.jobId, oldPoolJob.id)));
    }
  }

  const [past] = await tx
    .select({ id: projectAssignments.id })
    .from(projectAssignments)
    .where(and(eq(projectAssignments.expertId, ines), eq(projectAssignments.status, 'removed')))
    .orderBy(projectAssignments.assignedAt)
    .limit(1);
  let pastAssignmentId = past?.id;
  if (pastAssignmentId === undefined) {
    pastAssignmentId = seedId('ines:past-assignment');
    const [models] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.name, 'Financial model evaluation'));
    if (models === undefined) throw new Error('final demo seed needs Financial model evaluation');
    await tx.insert(projectAssignments).values({
      id: pastAssignmentId,
      projectId: models.id,
      expertId: ines,
      status: 'removed',
      roleTitle: 'Financial model evaluation',
      assignedBy: marcus,
      assignedAt: at(now, -75),
      endedAt: at(now, -45),
      removalReason: 'project_ended',
      removedBy: marcus,
    });
  } else {
    await tx
      .update(projectAssignments)
      .set({
        roleTitle: 'Financial model evaluation',
        assignedAt: at(now, -75),
        endedAt: at(now, -45),
        removalReason: 'project_ended',
        removedBy: marcus,
      })
      .where(eq(projectAssignments.id, pastAssignmentId));
  }
  const year = now.getUTCFullYear();
  await tx
    .insert(expertInvoiceCounters)
    .values({ year, lastSeq: 9901 })
    .onConflictDoUpdate({
      target: expertInvoiceCounters.year,
      set: { lastSeq: sql`greatest(${expertInvoiceCounters.lastSeq}, 9901)` },
    });
  await tx
    .insert(expertInvoices)
    .values({
      id: seedId('ines:invoice:dcf-demo'),
      number: `APT-SB-${year}-9901`,
      year,
      seq: 9901,
      expertUserId: ines,
      assignmentId: pastAssignmentId,
      workRef: 'financial_model_evaluation',
      lineItems: [
        {
          description: 'Financial model evaluation',
          quantity: 16,
          unit: 'hour',
          unitAmountMinor: 7750,
          amountMinor: 124000,
        },
      ],
      totalMinor: 124000,
      currency: 'GBP',
      selfBilling: true,
      status: 'paid',
      issuedAt: at(now, -42),
      paidAt: at(now, -40),
      createdBy: marcus,
    })
    .onConflictDoNothing();
  await tx
    .insert(payouts)
    .values({
      id: seedId('ines:payout:dcf-demo'),
      invoiceId: seedId('ines:invoice:dcf-demo'),
      expertUserId: ines,
      provider: 'fake',
      providerInvoiceRef: `fake-inv-${seedId('ines:provider-invoice:dcf-demo')}`,
      providerPaymentRef: `fake-pmt-${seedId('ines:provider-payment:dcf-demo')}`,
      status: 'paid',
      amountMinor: 124000,
      currency: 'GBP',
      requestedAt: at(now, -42),
      statusChangedAt: at(now, -40),
      paidAt: at(now, -40),
    })
    .onConflictDoNothing();
  await tx
    .insert(payoutProfiles)
    .values({
      expertUserId: ines,
      provider: 'fake',
      providerRecipientRef: `fake-rcp-${ines}`,
      status: 'ready',
      country: 'ES',
      currency: 'GBP',
      accountLast2: '42',
      statusChangedAt: at(now, -40),
    })
    .onConflictDoUpdate({
      target: payoutProfiles.expertUserId,
      set: {
        status: 'ready',
        country: 'ES',
        currency: 'GBP',
        accountLast2: '42',
        attentionCode: null,
      },
    });
  await tx
    .insert(expertAvailability)
    .values({ expertId: ines, confirmedAt: at(now, -70) })
    .onConflictDoUpdate({
      target: expertAvailability.expertId,
      set: { confirmedAt: at(now, -70), unavailable: false, returnsOn: null },
    });
  const [inesIdentity] = await tx
    .select({ id: identityVerifications.id })
    .from(identityVerifications)
    .where(eq(identityVerifications.expertId, ines))
    .orderBy(sql`${identityVerifications.createdAt} DESC`)
    .limit(1);
  if (inesIdentity === undefined)
    await tx.insert(identityVerifications).values({
      id: seedId('ines:expired-identity'),
      expertId: ines,
      status: 'approved',
      provider: 'fake',
      providerReference: `final-${ines}`,
      completedAt: at(now, -395),
      expiresAt: at(now, -30),
      createdAt: at(now, -395),
    });
  else
    await tx
      .update(identityVerifications)
      .set({ status: 'approved', completedAt: at(now, -395), expiresAt: at(now, -30) })
      .where(eq(identityVerifications.id, inesIdentity.id));

  for (const [expertId, kind] of [
    [FINAL_DEMO_IDS.theo, 'invite'],
    [ines, 'reactivation'],
    [mara, 'invite'],
  ] as const) {
    await tx
      .insert(projectInvitations)
      .values({
        id: seedId(`dcf:invite:${expertId}`),
        projectId: FINAL_DEMO_IDS.project,
        expertId,
        status: 'pending',
        rateMinor: 9000,
        currency: 'GBP',
        rateUnit: 'hour',
        hoursPerWeek: 15,
        startsOn: date(now),
        message:
          kind === 'reactivation'
            ? 'We would be glad to work with you again.'
            : 'Your finance experience looks like a strong fit.',
        expiresAt: at(now, 7),
        createdBy: marcus,
        createdAt: at(now, -1),
      })
      .onConflictDoNothing();
  }

  const cards = [
    { id: nadia, status: 'in_assessment' as const, stage: 'test' },
    { id: omar, status: 'in_assessment' as const, stage: 'test_submitted' },
    { id: hugo, status: 'onboarding' as const, stage: 'identity_pending' },
    { id: grace, status: 'onboarding' as const, stage: 'identity' },
    { id: soren, status: 'onboarding' as const, stage: 'bank' },
    { id: lila, status: 'onboarding' as const, stage: 'terms' },
    { id: priya, status: 'ready' as const, stage: 'ready' },
    { id: keiko, status: 'staffed' as const, stage: 'staffed' },
  ];
  for (const card of cards) {
    const applicationId = seedId(`dcf:application:${card.id}`);
    await tx
      .insert(applications)
      .values({
        id: applicationId,
        expertId: card.id,
        jobId: FINAL_DEMO_IDS.job,
        status: card.status,
        submittedAt: at(now, -3),
        statusChangedAt: at(now, -1),
        createdAt: at(now, -3),
      })
      .onConflictDoNothing();
    for (const [index, [kind]] of stepSeeds.entries()) {
      let status: 'locked' | 'available' | 'in_progress' | 'passed' = 'passed';
      if (card.stage.startsWith('test'))
        status = index < 2 ? 'passed' : index === 2 ? 'in_progress' : 'locked';
      else if (card.stage.startsWith('identity'))
        status =
          index < 3
            ? 'passed'
            : index === 3
              ? card.stage === 'identity_pending'
                ? 'in_progress'
                : 'available'
              : 'locked';
      await tx
        .insert(applicationSteps)
        .values({
          id: seedId(`dcf:application-step:${card.id}:${kind}`),
          applicationId,
          jobId: FINAL_DEMO_IDS.job,
          jobStepId: seedId(`dcf:step:${kind}`),
          status,
          statusChangedAt: at(now, -1),
          startedAt:
            status === 'in_progress' ? at(now, -1) : status === 'passed' ? at(now, -2) : null,
          submittedAt:
            card.stage === 'test_submitted' && kind === 'project_test' ? at(now, -1) : null,
          completedAt: status === 'passed' ? at(now, -2) : null,
          createdAt: at(now, -3),
        })
        .onConflictDoNothing();
    }
    if (card.stage.startsWith('test'))
      await tx
        .insert(assessmentAttempts)
        .values({
          id: seedId(`dcf:attempt:${card.id}`),
          expertId: card.id,
          assessmentId: assessment.id,
          assessmentVersionId: version.id,
          applicationStepId: seedId(`dcf:application-step:${card.id}:project_test`),
          applicationId,
          attemptNumber: 1,
          status: card.stage === 'test_submitted' ? 'submitted' : 'in_progress',
          startedAt: at(now, -1),
          dueAt: at(now, 1),
          submittedAt: card.stage === 'test_submitted' ? at(now, -1) : null,
          awaiting: card.stage === 'test_submitted' ? 'ops' : 'expert',
          endReason: card.stage === 'test_submitted' ? 'handed_in' : null,
          endedAt: card.stage === 'test_submitted' ? at(now, -1) : null,
          responses: {},
          createdAt: at(now, -1),
        })
        .onConflictDoNothing();
  }

  await seedDcfDecisions(tx, {
    assessmentId: assessment.id,
    versionId: version.id,
    now,
    experts: decided,
  });

  // Every card beyond Invited has accepted this project's exact terms.
  for (const card of cards) {
    const invitationId = seedId(`dcf:accepted-invite:${card.id}`);
    const consentId = seedId(`dcf:consent:${card.id}`);
    const staffed = card.stage === 'staffed';
    await tx
      .insert(projectInvitations)
      .values({
        id: invitationId,
        projectId: FINAL_DEMO_IDS.project,
        expertId: card.id,
        status: 'accepted',
        rateMinor: 9000,
        currency: 'GBP',
        rateUnit: 'hour',
        hoursPerWeek: 15,
        startsOn: date(now),
        expiresAt: at(now, 7),
        respondedAt: at(now, -3),
        createdBy: marcus,
        createdAt: at(now, -4),
      })
      .onConflictDoNothing();
    await tx
      .insert(projectConsents)
      .values({
        id: consentId,
        expertId: card.id,
        projectId: FINAL_DEMO_IDS.project,
        invitationId,
        rateMinor: 9000,
        currency: 'GBP',
        rateUnit: 'hour',
        hoursPerWeek: 15,
        startsOn: date(now),
        consentGeneration: 1,
        requirementsRevision: 1,
        status: staffed ? 'used' : 'active',
        acceptedAt: at(now, -3),
        expiresAt: at(now, 27),
        endedAt: staffed ? at(now, -1) : null,
        createdAt: at(now, -3),
      })
      .onConflictDoNothing();
    await tx
      .insert(agreementAddenda)
      .values({
        id: seedId(`dcf:addendum:${card.id}`),
        expertId: card.id,
        invitationId,
        consentId,
        projectId: FINAL_DEMO_IDS.project,
        requirementsRevision: 1,
        consentGeneration: 1,
        testAssessmentIds: [assessment.id],
        termsText: `Project: ${PROJECT_NAME}\nPay: GBP 90.00 per hour\nEstimated hours per week: 15\n`,
        acceptedAt: at(now, -3),
        createdAt: at(now, -3),
      })
      .onConflictDoNothing();
  }

  await tx
    .insert(identityVerifications)
    .values({
      id: seedId('dcf:hugo:identity'),
      expertId: hugo,
      status: 'pending',
      provider: 'fake',
      providerReference: `final-${hugo}`,
      createdAt: at(now, -2),
    })
    .onConflictDoNothing();
  await tx
    .insert(identityVerifications)
    .values({
      id: seedId('dcf:lila:identity'),
      expertId: lila,
      status: 'approved',
      provider: 'fake',
      providerReference: `final-${lila}`,
      completedAt: at(now, -5),
      expiresAt: at(now, 365),
      createdAt: at(now, -5),
    })
    .onConflictDoNothing();
  for (const [expertId, country, last2] of [
    [lila, 'GB', '31'],
    [priya, 'US', '52'],
    [keiko, 'JP', '73'],
  ] as const)
    await tx
      .insert(payoutProfiles)
      .values({
        expertUserId: expertId,
        provider: 'fake',
        providerRecipientRef: `fake-rcp-${expertId}`,
        status: 'ready',
        country,
        currency: 'GBP',
        accountLast2: last2,
      })
      .onConflictDoUpdate({
        target: payoutProfiles.expertUserId,
        set: { status: 'ready', currency: 'GBP', accountLast2: last2, attentionCode: null },
      });
  await tx
    .insert(projectAssignments)
    .values({
      id: seedId('dcf:assignment:keiko'),
      projectId: FINAL_DEMO_IDS.project,
      expertId: keiko,
      applicationId: seedId(`dcf:application:${keiko}`),
      status: 'active',
      roleTitle: JOB_TITLE,
      assignedBy: marcus,
      assignedAt: at(now, -1),
      createdAt: at(now, -1),
    })
    .onConflictDoNothing();
  await tx
    .insert(projectAssignmentTerms)
    .values({
      assignmentId: seedId('dcf:assignment:keiko'),
      consentId: seedId(`dcf:consent:${keiko}`),
      rateMinor: 9000,
      currency: 'GBP',
      rateUnit: 'hour',
      hoursPerWeek: 15,
      startsOn: date(now),
      createdAt: at(now, -1),
    })
    .onConflictDoNothing();

  return { projectId: FINAL_DEMO_IDS.project, jobId: FINAL_DEMO_IDS.job, linkedCards: 11 };
}
