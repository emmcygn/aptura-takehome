import { verify } from '@node-rs/argon2';
import { and, count, desc, eq, isNull, notInArray, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assessmentResults } from './assessment-results.js';
import { createDb, type Db } from './client.js';
import { eraseExpertPersonalData } from './erasure.js';
import { APPLICATION_STATUSES } from './enums.js';
import { newId } from './ids.js';
import {
  applicationSteps,
  applications,
  assessmentVersions,
  assessments,
  contractTemplateVersions,
  contractTemplates,
  contracts,
  events,
  expertProfiles,
  files,
  integritySignals,
  jobSteps,
  jobs,
  notifications,
  offers,
  projectAssignments,
  projects,
  users,
} from './schema/index.js';
import { seedContractPay } from './seed-contract-pay.js';
import { SEED_EMAILS, seed, type SeedSummary } from './seed.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';
import { wipeDatabase } from './wipe.js';
import { runMigrations } from './migrate.js';

const PASSWORD = 'seed-test-password';

let database: TestDatabase;
let db: Db;
let summary: SeedSummary;
const seedNow = new Date();

// The seed is checked in its own database so its counts are exact.
beforeAll(async () => {
  database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  db = createDb(database.url, { max: 2 });
  summary = await seed(db, { password: PASSWORD, now: seedNow });
});

afterAll(async () => {
  await db.$client.end();
  await database.drop();
});

async function countRows(table: PgTable): Promise<number> {
  const [row] = await db.select({ value: count() }).from(table);
  return row?.value ?? 0;
}

it('publishes the demo jobs and keeps the evidence-reviewer quiz flow', async () => {
  const published = await db
    .select({
      id: jobs.id,
      title: jobs.title,
      minMinor: jobs.rateMinMinor,
      maxMinor: jobs.rateMaxMinor,
      project: projects.name,
      projectStatus: projects.status,
    })
    .from(jobs)
    .leftJoin(projects, eq(projects.id, jobs.projectId))
    .where(eq(jobs.status, 'published'));
  expect(published.map(({ title }) => title).sort()).toEqual([
    'DCF model task author',
    'Financial model auditor',
    'Oncology evidence reviewer',
  ]);
  const job = published.find(({ title }) => title === 'Oncology evidence reviewer');
  if (!job) throw new Error('Missing published job');
  // One amount, so ops can use it in an offer as it is.
  expect(job.minMinor).toBe(job.maxMinor);

  const steps = await db
    .select({ kind: jobSteps.kind, assessment: assessments.kind })
    .from(jobSteps)
    .leftJoin(assessments, eq(assessments.id, jobSteps.assessmentId))
    .where(eq(jobSteps.jobId, job.id))
    .orderBy(jobSteps.position);
  // Timers fit the work: the 2-question quiz gets 5 minutes, not 45.
  const timers = await db
    .select({ kind: assessments.kind, seconds: assessmentVersions.timeLimitSeconds })
    .from(assessmentVersions)
    .innerJoin(assessments, eq(assessments.id, assessmentVersions.assessmentId))
    .orderBy(assessments.kind);
  expect(Object.fromEntries(timers.map((row) => [row.kind, row.seconds]))).toEqual({
    quiz: 5 * 60,
    written: 20 * 60,
    video_interview: 6 * 60,
  });
  expect(steps).toEqual([
    { kind: 'cv', assessment: null },
    { kind: 'details', assessment: null },
    { kind: 'assessment', assessment: 'quiz' },
    { kind: 'identity', assessment: null },
    { kind: 'contract', assessment: null },
  ]);
  expect(
    await db
      .select({ id: applications.id })
      .from(applications)
      .where(eq(applications.jobId, job.id)),
  ).toEqual([]);
});

it('gives newer expert accounts later IDs, as real sign-ups do', async () => {
  const experts = () =>
    db
      .select({ email: users.email })
      .from(users)
      .where(
        and(
          eq(users.role, 'expert'),
          notInArray(users.email, [
            'theo.marsh@example.com',
            'dcf.nadia@example.com',
            'dcf.omar@example.com',
            'dcf.lila@example.com',
          ]),
        ),
      );
  const byId = await experts().orderBy(desc(users.id));
  const bySignUp = await experts().orderBy(desc(users.createdAt));

  expect(byId).toHaveLength(SEED_EMAILS.experts.length);
  expect(byId[0]?.email).toBe('amara.okafor@example.com');
  expect(byId).toEqual(bySignUp);
});

it('links every seeded test decision to the attempt on its saved step', async () => {
  const rows = await db.execute<{ id: string; expert_id: string; status: string }>(sql`
    SELECT r.id, r.expert_id, r.status
    FROM public.expert_step_results r
    WHERE r.assessment_id IS NOT NULL
  `);
  expect(new Set(rows.map(({ status }) => status))).toEqual(new Set(['passed', 'failed']));

  const linked = await db.execute<{ id: string }>(sql`
    SELECT r.id
    FROM public.expert_step_results r
    JOIN public.assessment_attempts a ON a.id = r.source_attempt_id
    JOIN public.application_steps s ON s.id = a.application_step_id AND s.result_attempt_id = a.id
    WHERE a.expert_id = r.expert_id AND a.assessment_id = r.assessment_id
      AND a.application_id = r.source_application_id AND a.status = 'graded'
      AND a.graded_at = r.decided_at AND a.passed = (r.status = 'passed')
      AND s.status = r.status AND s.score = r.score
  `);
  expect(new Set(linked.map(({ id }) => id))).toEqual(new Set(rows.map(({ id }) => id)));

  const results = await assessmentResults.getCurrent(db, {
    expertIds: rows.map(({ expert_id }) => expert_id),
    asOf: new Date(),
  });
  expect(new Set(results.map(({ resultId }) => resultId))).toEqual(
    new Set(rows.map(({ id }) => id)),
  );
});

const expectedListings = [
  {
    title: 'Clinical trial protocol reviewer',
    status: 'closed',
    rateMinMinor: 35000,
    rateMaxMinor: 65000,
    currency: 'USD',
    rateUnit: 'case',
  },
  {
    title: 'Commercial contract annotator',
    status: 'draft',
    rateMinMinor: 7000,
    rateMaxMinor: 14000,
    currency: 'USD',
    rateUnit: 'hour',
  },
  {
    title: 'DCF model task author',
    status: 'published',
    rateMinMinor: 7500,
    rateMaxMinor: 9000,
    currency: 'GBP',
    rateUnit: 'hour',
  },
  {
    title: 'Financial model auditor',
    status: 'published',
    rateMinMinor: 7500,
    rateMaxMinor: 9000,
    currency: 'GBP',
    rateUnit: 'hour',
  },
  {
    title: 'Join the Aptura expert pool',
    status: 'closed',
    rateMinMinor: 6000,
    rateMaxMinor: 20000,
    currency: 'USD',
    rateUnit: 'hour',
  },
  {
    title: 'Lead protocol reviewer',
    status: 'closed',
    rateMinMinor: 14000,
    rateMaxMinor: 22000,
    currency: 'USD',
    rateUnit: 'hour',
  },
  {
    title: 'Oncology evidence reviewer',
    status: 'published',
    rateMinMinor: 45000,
    rateMaxMinor: 45000,
    currency: 'USD',
    rateUnit: 'case',
  },
];

const expectedOffers = [
  {
    email: 'grace.nakamura@example.com',
    title: 'Financial model auditor',
    status: 'sent',
    contractAmount: null,
    staffed: false,
  },
  {
    email: 'hugo.almeida@example.com',
    title: 'Clinical trial protocol reviewer',
    status: 'sent',
    contractAmount: null,
    staffed: false,
  },
  {
    email: 'ines.castillo@example.com',
    title: 'Join the Aptura expert pool',
    status: 'accepted',
    contractAmount: 'USD 60.00 per hour',
    staffed: false,
  },
  {
    email: 'jonas.weber@example.com',
    title: 'Clinical trial protocol reviewer',
    status: 'accepted',
    contractAmount: 'USD 350.00 per case',
    staffed: true,
  },
  {
    email: 'keiko.tanaka@example.com',
    title: 'Financial model auditor',
    status: 'accepted',
    contractAmount: 'GBP 80.00 per hour',
    staffed: true,
  },
  {
    email: 'liora.venn@example.com',
    title: 'Clinical trial protocol reviewer',
    status: 'accepted',
    contractAmount: 'USD 350.00 per case',
    staffed: false,
  },
  {
    email: 'mirela.stone@example.com',
    title: 'Join the Aptura expert pool',
    status: 'accepted',
    contractAmount: 'USD 60.00 per hour',
    staffed: false,
  },
  {
    email: 'niko.arlen@example.com',
    title: 'Clinical trial protocol reviewer',
    status: 'accepted',
    contractAmount: 'USD 350.00 per case',
    staffed: false,
  },
  {
    email: 'priya.noll@example.com',
    title: 'Financial model auditor',
    status: 'accepted',
    contractAmount: 'GBP 80.00 per hour',
    staffed: false,
  },
  {
    email: 'soren.quill@example.com',
    title: 'Financial model auditor',
    status: 'accepted',
    contractAmount: 'GBP 80.00 per hour',
    staffed: false,
  },
  {
    email: 'tamsin.vale@example.com',
    title: 'Lead protocol reviewer',
    status: 'accepted',
    contractAmount: 'USD 140.00 per hour',
    staffed: false,
  },
];

function renderContract(body: string, mergeData: unknown): string {
  if (!mergeData || typeof mergeData !== 'object') throw new Error('Missing merge data');
  return body.replaceAll(/\{\{([a-z_]+)\}\}/g, (placeholder: string, field: string) => {
    const value: unknown = Object.getOwnPropertyDescriptor(mergeData, field)?.value;
    if (typeof value !== 'string') throw new Error(`Missing contract value for ${placeholder}`);
    return value;
  });
}

async function readSeedPay() {
  const listings = await db
    .select({
      id: jobs.id,
      title: jobs.title,
      status: jobs.status,
      publishedAt: jobs.publishedAt,
      closedAt: jobs.closedAt,
      projectId: jobs.projectId,
      rateMinMinor: jobs.rateMinMinor,
      rateMaxMinor: jobs.rateMaxMinor,
      currency: jobs.rateCurrency,
      rateUnit: jobs.rateUnit,
    })
    .from(jobs)
    .orderBy(sql`${jobs.title} COLLATE "C"`);
  const listingPay = listings.map(
    ({ id: _id, projectId: _projectId, publishedAt, closedAt, ...terms }) => {
      // Closed jobs were published first, so they keep both dates.
      if (terms.status === 'draft') expect(publishedAt).toBeNull();
      else expect(publishedAt).toBeInstanceOf(Date);
      if (terms.status === 'closed') {
        expect(closedAt?.getTime()).toBeGreaterThan(publishedAt?.getTime() ?? Infinity);
      } else expect(closedAt).toBeNull();
      return terms;
    },
  );
  expect(listingPay).toEqual(expectedListings);

  const offerRows = await db
    .select({
      offer: offers,
      application: applications,
      email: users.email,
      sentAtText: sql<string | null>`${offers.sentAt}::text`,
      respondedAtText: sql<string | null>`${offers.respondedAt}::text`,
    })
    .from(offers)
    .innerJoin(applications, eq(applications.id, offers.applicationId))
    .innerJoin(users, eq(users.id, applications.expertId))
    .orderBy(sql`${users.email}::text COLLATE "C"`);
  const offerEvents = await db
    .select({
      subjectId: events.subjectId,
      type: events.type,
      payload: events.payload,
      expertId: events.expertId,
      subjectType: events.subjectType,
      occurredAt: sql<string>`${events.occurredAt}::text`,
    })
    .from(events)
    .where(sql`${events.type} LIKE 'offer.%'`);
  const contractRows = await db
    .select({
      contract: contracts,
      template: contractTemplateVersions,
    })
    .from(contracts)
    .innerJoin(
      contractTemplateVersions,
      eq(contracts.templateVersionId, contractTemplateVersions.id),
    );
  const assignments = await db
    .select({
      assignment: projectAssignments,
      email: users.email,
      project: projects.name,
    })
    .from(projectAssignments)
    .innerJoin(users, eq(users.id, projectAssignments.expertId))
    .innerJoin(projects, eq(projects.id, projectAssignments.projectId));

  expect(offerRows.map(({ email }) => email)).toEqual(expectedOffers.map(({ email }) => email));
  expect(offerRows).toHaveLength(await countRows(offers));
  expect(offerEvents).toHaveLength(20);
  expect(contractRows).toHaveLength(9);
  expect(assignments).toHaveLength(7);
  expect(contractRows).toHaveLength(await countRows(contracts));
  expect(assignments).toHaveLength(await countRows(projectAssignments));

  const offerPay = expectedOffers.map((expected) => {
    const row = offerRows.find(({ email }) => email === expected.email);
    const listing = listings.find(({ title }) => title === expected.title);
    if (!row || !listing) throw new Error('Missing expected demo offer or listing');

    const { offer, application } = row;
    const { rateMinor, currency, rateUnit } = offer;
    const pay = { rateMinor, currency, rateUnit };
    expect(application).toMatchObject({ id: offer.applicationId, jobId: listing.id });
    expect(offer.projectId).toBe(listing.projectId);
    expect(offer.status).toBe(expected.status);
    const { sentAt, respondedAt } = offer;
    if (!sentAt) throw new Error('Missing demo offer send time');
    if (expected.status === 'accepted') {
      if (!respondedAt) throw new Error('Missing demo offer response time');
      expect(respondedAt.getTime()).toBeGreaterThan(sentAt.getTime());
    } else {
      expect(respondedAt).toBeNull();
    }
    // Finance offers predate the final-build listing change and retain their accepted £80 rate.
    const expectedRate = expected.title === 'Financial model auditor' ? 8000 : listing.rateMinMinor;
    expect(pay).toEqual({
      rateMinor: expectedRate,
      currency: listing.currency,
      rateUnit: listing.rateUnit,
    });

    const linkedEvents = offerEvents
      .filter((event) => event.subjectId === offer.id)
      .sort((left, right) => (left.type < right.type ? -1 : 1));
    expect(linkedEvents.map((event) => event.type)).toEqual(
      expected.status === 'accepted' ? ['offer.accepted', 'offer.sent'] : ['offer.sent'],
    );
    const eventPay = linkedEvents.map(({ type, payload, expertId, subjectType, occurredAt }) => {
      expect({ expertId, subjectType }).toEqual({
        expertId: application.expertId,
        subjectType: 'offer',
      });
      expect(payload).toEqual(
        type === 'offer.sent'
          ? { applicationId: application.id, projectId: offer.projectId }
          : { applicationId: application.id },
      );
      expect(occurredAt).toBe(type === 'offer.sent' ? row.sentAtText : row.respondedAtText);
      return { type, occurredAt, pay: type === 'offer.sent' ? pay : null };
    });

    const linkedContracts = contractRows.filter(
      ({ contract }) => contract.expertId === application.expertId,
    );
    expect(linkedContracts).toHaveLength(expected.contractAmount === null ? 0 : 1);
    const contractPay = linkedContracts.map(({ contract, template }) => {
      expect(contract).toMatchObject({
        expertId: application.expertId,
        offerId: offer.id,
        applicationId: application.id,
        status: 'signed',
        templateId: template.templateId,
      });
      expect(template.publishedAt).toBeInstanceOf(Date);
      const { signedAt } = contract;
      if (!signedAt || !respondedAt) throw new Error('Missing demo signing or response time');
      expect(signedAt.getTime()).toBeGreaterThan(respondedAt.getTime());
      expect(contract.signedFileId).toEqual(expect.any(String));
      const clause =
        `Fees for this engagement: ${expected.contractAmount}.` +
        (rateUnit === 'hour' ? '' : ' This rate does not guarantee any volume of work.');
      expect(contract.mergeData).toMatchObject({
        rate_minor: rateMinor,
        currency,
        rate_unit: rateUnit,
        pay_terms: clause,
      });
      const text = renderContract(template.body, contract.mergeData);
      expect(text).toContain(clause);
      return { status: contract.status, signedAt, mergeData: contract.mergeData, text };
    });

    const linkedAssignments = assignments.filter(
      ({ assignment }) =>
        assignment.status === 'active' && assignment.applicationId === application.id,
    );
    expect(linkedAssignments).toHaveLength(expected.staffed ? 1 : 0);
    const assignmentPay = linkedAssignments.map(({ assignment, project }) => {
      expect(assignment).toMatchObject({
        expertId: application.expertId,
        offerId: offer.id,
        applicationId: application.id,
        projectId: offer.projectId,
      });
      const signedAt = contractPay[0]?.signedAt;
      if (!signedAt) throw new Error('Missing demo signing time for assignment');
      expect(assignment.assignedAt.getTime()).toBeGreaterThan(signedAt.getTime());
      return { status: assignment.status, assignedAt: assignment.assignedAt, project, pay };
    });
    return {
      email: row.email,
      listing: listing.title,
      status: offer.status,
      sentAt,
      respondedAt,
      pay,
      eventPay,
      contractPay,
      assignmentPay,
    };
  });

  const priorAssignments = assignments
    .filter(({ assignment }) => assignment.status !== 'active')
    .map(({ assignment, email, project }) => ({
      email,
      project,
      status: assignment.status,
      offerId: assignment.offerId,
      applicationId: assignment.applicationId,
    }))
    .sort((left, right) => left.email.localeCompare(right.email));
  expect(priorAssignments).toEqual([
    {
      email: 'ewan.cress@example.com',
      project: 'Financial model evaluation',
      status: 'removed',
      offerId: null,
      applicationId: null,
    },
    {
      email: 'ines.castillo@example.com',
      project: 'Financial model evaluation',
      status: 'removed',
      offerId: null,
      applicationId: null,
    },
    {
      email: 'priya.noll@example.com',
      project: 'Financial model evaluation',
      status: 'removed',
      offerId: null,
      applicationId: null,
    },
    {
      email: 'soren.quill@example.com',
      project: 'Financial model evaluation',
      status: 'removed',
      offerId: null,
      applicationId: null,
    },
  ]);
  return { listingPay, offerPay, priorAssignments };
}

describe('seed', () => {
  it('preserves exact pay and record links through offers, signed contracts and staffing', async () => {
    await readSeedPay();
  });

  it('rebuilds a draft with its own offer terms and a draft with no offer', async () => {
    await expect(
      db.transaction(async (tx) => {
        const [context] = await tx
          .select({ application: applications, projectId: jobs.projectId, opsId: jobs.createdBy })
          .from(applications)
          .innerJoin(jobs, eq(jobs.id, applications.jobId))
          .innerJoin(users, eq(users.id, applications.expertId))
          .where(eq(users.email, 'benedikt.larsen@example.com'));
        const [version] = await tx.select().from(contractTemplateVersions);
        if (!context || !version) throw new Error('Missing seed application or published template');

        // Ops can draft different terms from the listing and its other offers.
        const [offer] = await tx
          .insert(offers)
          .values({
            applicationId: context.application.id,
            projectId: context.projectId,
            createdBy: context.opsId,
            rateMinor: 12875,
            currency: 'USD',
            rateUnit: 'fixed',
          })
          .returning();
        if (!offer) throw new Error('Missing draft offer');

        const identity = {
          legal_name: 'Demo Expert',
          country: 'US',
          effective_date: '2026-11-30',
          signer_name: 'Demo Expert',
        };
        const drafts = await tx
          .insert(contracts)
          .values(
            [offer, null].map((linkedOffer) => {
              const pay = seedContractPay(linkedOffer);
              return {
                expertId: context.application.expertId,
                applicationId: linkedOffer?.applicationId ?? null,
                templateId: version.templateId,
                templateVersionId: version.id,
                status: 'draft' as const,
                offerId: pay.offerId,
                mergeData: { ...identity, ...pay.mergeData },
              };
            }),
          )
          .returning();
        const linked = drafts.find((draft) => draft.offerId === offer.id);
        const unlinked = drafts.find((draft) => draft.offerId === null);
        expect(drafts).toHaveLength(2);
        expect(linked).toMatchObject({ status: 'draft', applicationId: offer.applicationId });
        expect(unlinked).toMatchObject({ status: 'draft', applicationId: null });
        expect(linked?.mergeData).toEqual({
          ...identity,
          rate_minor: 12875,
          currency: 'USD',
          rate_unit: 'fixed',
          pay_terms: 'Fees for this engagement: USD 128.75 fixed fee.',
        });
        expect(renderContract(version.body, linked?.mergeData)).toContain('USD 128.75 fixed fee.');
        expect(unlinked?.mergeData).toEqual({ ...identity, pay_terms: '' });
        expect(renderContract(version.body, unlinked?.mergeData)).not.toContain(
          'Fees for this engagement',
        );
        tx.rollback();
      }),
    ).rejects.toThrow('Rollback');
  });

  it('erases signed contract merge data when its retention period has ended', async () => {
    await expect(
      db.transaction(async (tx) => {
        const [row] = await tx
          .select({ contract: contracts })
          .from(contracts)
          .innerJoin(users, eq(users.id, contracts.expertId))
          .where(eq(users.email, 'jonas.weber@example.com'));
        if (!row) throw new Error('Missing seeded signed contract');
        expect(row.contract.holdReleasedAt).toBeNull();
        expect(row.contract.mergeData).toMatchObject({
          rate_minor: 35000,
          currency: 'USD',
          rate_unit: 'case',
        });

        await eraseExpertPersonalData(tx, row.contract.expertId, {
          actorUserId: null,
          keepSignedContracts: false,
          approvedSignedContractIds: [row.contract.id],
        });

        const [erased] = await tx.select().from(contracts).where(eq(contracts.id, row.contract.id));
        expect(erased).toMatchObject({
          status: 'signed',
          offerId: row.contract.offerId,
          templateVersionId: row.contract.templateVersionId,
          mergeData: {},
          signerName: null,
          holdReleasedAt: expect.any(Date),
        });
        tx.rollback();
      }),
    ).rejects.toThrow('Rollback');
  });

  it('creates the required minimum of every entity', async () => {
    const byRole = await db
      .select({ role: users.role, value: count() })
      .from(users)
      .groupBy(users.role);
    const evergreen = await db.select({ value: count() }).from(jobs).where(isNull(jobs.projectId));

    expect(summary).toMatchObject({ seeded: true, opsUsers: 2, experts: 59 });
    expect(byRole.find((row) => row.role === 'ops')?.value).toBe(2);
    expect(byRole.find((row) => row.role === 'expert')?.value).toBe(59);
    expect(await countRows(projects)).toBe(4);
    expect(await countRows(jobs)).toBe(7);
    expect(evergreen[0]?.value).toBe(1);
    expect(await countRows(assessments)).toBe(3);
    expect(await countRows(contractTemplates)).toBe(1);
  });

  it('keeps the seeded timeline chronological and inside project dates', async () => {
    const futureEvents = await db.execute<{ id: string }>(sql`
      SELECT id FROM events WHERE occurred_at > ${seedNow.toISOString()}::timestamptz
    `);
    const eventsBeforeSignup = await db.execute<{
      id: string;
      email: string;
      type: string;
      occurred_at: string;
      created_at: string;
    }>(sql`
      SELECT e.id, u.email, e.type, e.occurred_at::text, u.created_at::text
      FROM events e
      JOIN users u ON u.id = e.expert_id
      WHERE e.occurred_at < u.created_at
    `);
    const unorderedApplications = await db.execute<{ id: string }>(sql`
      SELECT id FROM applications
      WHERE submitted_at < created_at
         OR decided_at < submitted_at
         OR status_changed_at < created_at
         OR status_changed_at < submitted_at
         OR status_changed_at < decided_at
    `);
    const unorderedOffers = await db.execute<{ id: string }>(sql`
      SELECT o.id
      FROM offers o
      JOIN applications a ON a.id = o.application_id
      WHERE o.sent_at < a.created_at OR o.responded_at < o.sent_at
    `);
    const assignmentsOutsideProjects = await db.execute<{
      id: string;
      email: string;
      project: string;
      assignment_date: string;
      starts_on: string;
      ends_on: string;
    }>(sql`
      SELECT pa.id, u.email, p.name AS project,
        COALESCE(o.starts_on, pa.assigned_at::date)::text AS assignment_date,
        p.starts_on::text, p.ends_on::text
      FROM project_assignments pa
      JOIN projects p ON p.id = pa.project_id
      JOIN users u ON u.id = pa.expert_id
      LEFT JOIN offers o ON o.id = pa.offer_id
      WHERE COALESCE(o.starts_on, pa.assigned_at::date) < p.starts_on
         OR COALESCE(o.starts_on, pa.assigned_at::date) > p.ends_on
         OR pa.ended_at::date > p.ends_on
    `);

    expect(futureEvents).toEqual([]);
    expect(eventsBeforeSignup).toEqual([]);
    expect(unorderedApplications).toEqual([]);
    expect(unorderedOffers).toEqual([]);
    expect(assignmentsOutsideProjects).toEqual([]);
  });

  it('has one assessment of each kind, each with a published version, and a published MSA', async () => {
    const published = await db
      .select({ kind: assessments.kind })
      .from(assessmentVersions)
      .innerJoin(assessments, eq(assessments.id, assessmentVersions.assessmentId))
      .where(sql`${assessmentVersions.publishedAt} IS NOT NULL`);
    const msa = await db
      .select({
        key: contractTemplates.key,
        body: contractTemplateVersions.body,
        publishedAt: contractTemplateVersions.publishedAt,
      })
      .from(contractTemplateVersions)
      .innerJoin(contractTemplates, eq(contractTemplates.id, contractTemplateVersions.templateId));

    expect(published.map((row) => row.kind).sort()).toEqual(['quiz', 'video_interview', 'written']);
    expect(msa).toHaveLength(1);
    expect(msa[0]?.key).toBe('msa');
    expect(msa[0]?.publishedAt).toBeInstanceOf(Date);
    expect(msa[0]?.body).toContain('PRACTICE ONLY - Demo Master Services Agreement');
    expect(msa[0]?.body).toContain('This is a non-binding demo document');
    expect(msa[0]?.body).toContain('Aptura Ltd (placeholder),\ncompany no. TBC');
  });

  it('puts an expert at every application status', async () => {
    const rows = await db.selectDistinct({ status: applications.status }).from(applications);

    // Only a real Accept can start onboarding, because it saves the exact text
    // the expert agreed to. The seed must never make that up.
    const expected = APPLICATION_STATUSES;
    expect(rows.map((row) => row.status).sort()).toEqual([...expected].sort());
  });

  it('gives experts with an open offer as long as the app allows to accept it', async () => {
    const day = 24 * 60 * 60 * 1000;
    const open = await db
      .select({
        email: users.email,
        offer: offers,
        status: applications.status,
        statusChangedAt: applications.statusChangedAt,
        projectStatus: projects.status,
        projectEndsOn: projects.endsOn,
      })
      .from(offers)
      .innerJoin(applications, eq(applications.id, offers.applicationId))
      .innerJoin(users, eq(users.id, applications.expertId))
      .innerJoin(projects, eq(projects.id, offers.projectId))
      .where(eq(offers.status, 'sent'));
    expect(open.map(({ email }) => email).sort()).toEqual([
      'grace.nakamura@example.com',
      'hugo.almeida@example.com',
    ]);

    for (const { email, offer, status, statusChangedAt, projectStatus, projectEndsOn } of open) {
      const { sentAt, expiresAt, startsOn } = offer;
      if (!sentAt || !expiresAt || !startsOn || !projectEndsOn) throw new Error('Missing date');
      expect(status).toBe('offered');
      expect(statusChangedAt).toEqual(sentAt);
      expect(projectStatus).toBe('active');
      expect(sentAt.getTime()).toBeLessThan(Date.now());
      // 30 days is the longest that Send allows.
      expect(expiresAt.getTime() - sentAt.getTime()).toBe(30 * day);
      expect(expiresAt.getTime() - Date.now()).toBeGreaterThan(29 * day);
      // There's still time to sign and be assigned after accepting on the last day.
      expect(Date.parse(startsOn) - expiresAt.getTime()).toBeGreaterThan(10 * day);
      expect(startsOn < projectEndsOn).toBe(true);

      const sent = await db
        .select({ body: notifications.body, readAt: notifications.readAt })
        .from(notifications)
        .where(sql`${notifications.data}->>'offerId' = ${offer.id}`);
      expect(sent).toHaveLength(2);
      for (const { body, readAt } of sent) {
        expect(body).toContain('within 30 days');
        expect(readAt).toBeNull();
      }
      expect(email).toMatch(/@example\.com$/);
    }

    // Neither has started anything that comes after accepting.
    const started = await db.execute<{ email: string }>(sql`
      SELECT u.email FROM users u
      WHERE u.email IN ('grace.nakamura@example.com', 'hugo.almeida@example.com')
        AND (EXISTS (SELECT 1 FROM identity_verifications i WHERE i.expert_id = u.id)
          OR EXISTS (SELECT 1 FROM contracts c WHERE c.expert_id = u.id)
          OR EXISTS (SELECT 1 FROM project_consents p WHERE p.expert_id = u.id)
          OR EXISTS (SELECT 1 FROM agreement_addenda a WHERE a.expert_id = u.id)
          OR EXISTS (
            SELECT 1 FROM applications a
            JOIN application_steps s ON s.application_id = a.id
            JOIN job_steps j ON j.id = s.job_step_id
            WHERE a.expert_id = u.id AND j.kind IN ('identity', 'contract')
              AND s.started_at IS NOT NULL
          ))
    `);
    expect([...started]).toEqual([
      { email: 'grace.nakamura@example.com' },
      { email: 'hugo.almeida@example.com' },
    ]);
  });

  // Swarm M3: seeded Ready experts showed "must agree to the project terms first".
  it('gives every Ready expert on a project a usable agreement to their offer, and keeps staffed terms', async () => {
    const ready = await db.execute<{ email: string; usable: boolean; text: string | null }>(sql`
      SELECT u.email,
        EXISTS (
          SELECT 1 FROM project_consents c
          WHERE c.expert_id = a.expert_id AND c.project_id = o.project_id AND c.offer_id = o.id
            AND c.status = 'active' AND c.expires_at > now() + interval '7 days'
            AND c.starts_on >= current_date
            AND c.consent_generation = 1 AND c.requirements_revision = 1
            AND (c.rate_minor, c.currency, c.rate_unit, c.hours_per_week, c.starts_on)
              = (o.rate_minor, o.currency, o.rate_unit, o.hours_per_week, o.starts_on)
        ) AS usable,
        (SELECT d.terms_text FROM agreement_addenda d
          JOIN project_consents c ON c.id = d.consent_id
          WHERE c.offer_id = o.id) AS text
      FROM applications a
      JOIN users u ON u.id = a.expert_id
      JOIN offers o ON o.application_id = a.id AND o.status = 'accepted'
      WHERE a.status = 'ready' AND o.project_id IS NOT NULL
      ORDER BY u.email
    `);
    expect(ready.map(({ email }) => email)).toEqual(
      expect.arrayContaining(['tamsin.vale@example.com', 'priya.noll@example.com']),
    );
    for (const row of ready) {
      expect(row, row.email).toMatchObject({ usable: true });
      expect(row.text).toMatch(/^Project: .+\nPay: .+\nEstimated hours per week: 20\n/);
    }

    const staffed = await db.execute<{ email: string; status: string; terms: boolean }>(sql`
      SELECT u.email, c.status, t.assignment_id IS NOT NULL AS terms
      FROM project_assignments pa
      JOIN users u ON u.id = pa.expert_id
      LEFT JOIN project_assignment_terms t ON t.assignment_id = pa.id
      LEFT JOIN project_consents c ON c.id = t.consent_id
      WHERE pa.status = 'active'
      ORDER BY u.email
    `);
    expect(staffed.length).toBeGreaterThan(0);
    for (const row of staffed)
      expect(row, row.email).toMatchObject({ status: 'used', terms: true });
  });

  it('gives every application one step per job step, in a consistent order', async () => {
    const mismatched = await db.execute<{ id: string }>(sql`
      SELECT a.id
      FROM applications a
      WHERE (SELECT count(*) FROM job_steps js WHERE js.job_id = a.job_id)
         <> (SELECT count(*) FROM application_steps s WHERE s.application_id = a.id)
    `);
    // No step may be further along than a step before it.
    const outOfOrder = await db.execute<{ id: string }>(sql`
      SELECT s.id
      FROM application_steps s
      JOIN job_steps js ON js.id = s.job_step_id
      JOIN application_steps earlier ON earlier.application_id = s.application_id
      JOIN job_steps ejs ON ejs.id = earlier.job_step_id AND ejs.position < js.position
      WHERE s.status <> 'locked' AND earlier.status NOT IN ('passed', 'waived')
    `);

    expect(mismatched).toEqual([]);
    expect(outOfOrder).toEqual([]);
  });

  it('shows carry-over: a returning expert has an application whose steps were all carried over', async () => {
    const carried = await db
      .select({ applicationId: applicationSteps.applicationId, value: count() })
      .from(applicationSteps)
      .where(eq(applicationSteps.carriedOver, true))
      .groupBy(applicationSteps.applicationId);

    expect(carried).toHaveLength(1);
    expect(carried[0]?.value).toBe(5);

    const carriedTests = await db.execute(sql`
      SELECT s.result_attempt_id IS NOT NULL AND s.result_attempt_id = r.source_attempt_id
             AND s.score IS NOT DISTINCT FROM r.score AS exact_source
      FROM public.application_steps s
      JOIN public.applications a ON a.id = s.application_id
      JOIN public.job_steps j ON j.id = s.job_step_id
      JOIN public.expert_step_results r
        ON r.expert_id = a.expert_id AND r.assessment_id = j.assessment_id AND r.kind = j.kind
      WHERE s.carried_over AND j.assessment_id IS NOT NULL
    `);
    expect([...carriedTests]).toEqual([{ exact_source: true }]);
  });

  it('writes an event trail for every expert and flags the duplicate account', async () => {
    const withoutEvents = await db.execute<{ user_id: string }>(sql`
      SELECT p.user_id FROM expert_profiles p
      WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.expert_id = p.user_id)
    `);
    const duplicates = await db.execute<{ email_normalized: string; accounts: number }>(sql`
      SELECT email_normalized, count(*)::int AS accounts
      FROM users GROUP BY email_normalized HAVING count(*) > 1
    `);
    const nonReserved = await db.execute(sql`
      SELECT id FROM public.users WHERE email::text !~ '@(example[.]com|aptura[.]test)$'
    `);
    const privatePayloads = await db.execute(sql`
      SELECT id FROM public.events WHERE type = 'integrity_signal.raised' AND payload ? 'relatedExpertId'
    `);
    expect(nonReserved).toEqual([]);
    expect(privatePayloads).toEqual([]);
    const signals = await db.select().from(integritySignals);
    const [eventCount] = await db.select({ value: count() }).from(events);

    expect(withoutEvents).toEqual([]);
    expect(duplicates).toEqual([{ email_normalized: 'farid.haddad@example.com', accounts: 2 }]);
    expect(signals.map((signal) => signal.kind).sort()).toEqual([
      'duplicate_email',
      'duplicate_phone',
    ]);
    expect(eventCount?.value).toBeGreaterThan(60);
  });

  it('fills the profile of every expert who got past the draft stage', async () => {
    const incomplete = await db
      .select({ userId: expertProfiles.userId })
      .from(expertProfiles)
      .innerJoin(applications, eq(applications.expertId, expertProfiles.userId))
      .where(
        sql`${applications.status} <> 'draft' AND (${expertProfiles.detailsCompletedAt} IS NULL OR cardinality(${expertProfiles.skills}) = 0 OR ${expertProfiles.cvFileId} IS NULL)`,
      );

    expect(incomplete).toEqual([]);
  });

  it('lets every seed account sign in with the given password', async () => {
    const accounts = await db.select({ email: users.email, hash: users.passwordHash }).from(users);
    const seeded = new Set<string>([
      ...SEED_EMAILS.ops,
      ...SEED_EMAILS.experts,
      'theo.marsh@example.com',
      'dcf.nadia@example.com',
      'dcf.omar@example.com',
      'dcf.lila@example.com',
    ]);
    const [first] = accounts;

    expect(accounts.map((account) => account.email).sort()).toEqual([...seeded].sort());
    expect(first?.hash.startsWith('$argon2id$')).toBe(true);
    expect(await verify(first?.hash ?? '', PASSWORD)).toBe(true);
    expect(await verify(first?.hash ?? '', 'wrong-password')).toBe(false);
  });

  it('does nothing when run a second time', async () => {
    const before = await countRows(users);

    const second = await seed(db, { password: PASSWORD });

    expect(second.seeded).toBe(false);
    expect(await countRows(users)).toBe(before);
  });

  it('can be wiped, migrated and seeded again (db:reset twice)', async () => {
    const resets: Awaited<ReturnType<typeof readSeedPay>>[] = [];
    for (let run = 0; run < 2; run += 1) {
      const [owner] = await db.select({ id: users.id }).from(users).limit(1);
      if (!owner) throw new Error('missing seeded owner');
      const id = newId();
      await db.insert(files).values({
        id,
        ownerUserId: owner.id,
        kind: 'cv',
        storageKey: id,
        contentType: 'application/pdf',
        sizeBytes: 1,
      });
      await db.update(files).set({ deletedAt: new Date() }).where(eq(files.id, id));
      await wipeDatabase(db);
      await runMigrations(db);
      const again = await seed(db, { password: PASSWORD, now: new Date('2026-11-30T12:00:00Z') });

      expect(again.seeded).toBe(true);
      expect(await db.$count(files, eq(files.id, id))).toBe(0);
      expect(await countRows(users)).toBe(61);
      resets.push(await readSeedPay());
    }
    expect(resets[1]).toEqual(resets[0]);
    // Two full resets can take longer than the default 5 seconds on a busy machine.
  }, 30_000);
});
