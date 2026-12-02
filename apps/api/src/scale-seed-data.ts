import { randomUUID } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import {
  applications,
  assessmentAttempts,
  assessmentVersions,
  assessments,
  assignmentWorkSamples,
  expertInvoiceCounters,
  expertInvoices,
  expertProfiles,
  fakePayoutRecords,
  jobs,
  newId,
  offers,
  payoutProfiles,
  payouts,
  projectAssignments,
  projects,
  prospectSources,
  users,
  type Db,
} from '@aptura/db';
import { invoiceNumber, priceInvoice } from '@aptura/domain';
import { asc, eq, inArray, like, sql } from 'drizzle-orm';
import { demoAllowed } from './core/demo.js';
import { retryableTransaction } from './core/transaction.js';
import { createSource, importRecords, type ImportRow } from './modules/outreach/identity.js';
import { runDedupToEnd } from './modules/outreach/demo.js';
import { recomputeReviews } from './modules/quality/review.js';

/*
 * The "scale" seed: hundreds of obviously made-up experts on top of the core
 * seed, so the ops pages can be shown with realistic volume. No Claude calls:
 * no CVs are uploaded (so nothing is parsed) and every profile is written
 * directly, the way the details step saves it. Pay comes from accepted offers,
 * the same terms path the payouts module reads.
 *
 * Repeat-safe: every expert has a fixed email (`scale-0001.…@example.com`) and
 * only missing numbers are added. It never touches the core seed's accounts.
 */

export const SCALE_EMAIL_PREFIX = 'scale-';
const SCALE_SOURCE_LABEL = 'Scale seed: made-up directory';
const DAY_MS = 86_400_000;

const FIRST = [
  'Aster',
  'Bram',
  'Calla',
  'Dorian',
  'Elva',
  'Fenn',
  'Greer',
  'Hale',
  'Isla',
  'Jory',
  'Kaia',
  'Linus',
  'Mira',
  'Nolan',
  'Orla',
  'Pell',
  'Quinn',
  'Rhea',
  'Silas',
  'Tova',
  'Ulric',
  'Vesna',
  'Wren',
  'Xavi',
  'Yara',
  'Zeno',
] as const;
const LAST = [
  'Ashgrove',
  'Brindle',
  'Corrow',
  'Dunmere',
  'Elsworth',
  'Farrow',
  'Gilder',
  'Hollins',
  'Ingle',
  'Jessop',
  'Kestrel',
  'Larkin',
  'Morrow',
  'Nettle',
  'Oakes',
  'Pember',
  'Quarry',
  'Rook',
  'Stave',
  'Thorne',
  'Umber',
  'Vantry',
  'Wexley',
] as const;

interface Domain {
  key: 'healthcare' | 'finance' | 'legal';
  project: string;
  client: string;
  titles: readonly string[];
  skills: readonly string[];
  fields: readonly string[];
}

const DOMAINS: readonly Domain[] = [
  {
    key: 'healthcare',
    project: 'Scale demo: clinical evidence labelling',
    client: 'Made-up Health Co',
    titles: [
      'Clinical pharmacologist',
      'Oncology nurse lead',
      'Trial data manager',
      'Epidemiologist',
    ],
    skills: [
      'clinical trials',
      'protocol review',
      'pharmacology',
      'biostatistics',
      'good clinical practice',
      'medical writing',
    ],
    fields: ['oncology', 'cardiology', 'neurology', 'public health'],
  },
  {
    key: 'finance',
    project: 'Scale demo: valuation model review',
    client: 'Made-up Capital',
    titles: [
      'Equity research analyst',
      'Credit risk modeller',
      'Corporate finance associate',
      'Actuary',
    ],
    skills: [
      'financial modelling',
      'valuation',
      'excel',
      'credit risk',
      'ifrs reporting',
      'python',
    ],
    fields: ['equities', 'credit', 'insurance', 'private equity'],
  },
  {
    key: 'legal',
    project: 'Scale demo: contract clause annotation',
    client: 'Made-up Legal LLP',
    titles: ['Commercial lawyer', 'Paralegal', 'Compliance counsel', 'Contracts manager'],
    skills: [
      'contract review',
      'due diligence',
      'regulatory compliance',
      'drafting',
      'data privacy',
    ],
    fields: ['commercial', 'employment', 'data protection', 'mergers and acquisitions'],
  },
];

const COUNTRIES = [
  { code: 'GB', tz: 'Europe/London', currency: 'GBP' },
  { code: 'US', tz: 'America/New_York', currency: 'USD' },
  { code: 'DE', tz: 'Europe/Berlin', currency: 'EUR' },
  { code: 'IN', tz: 'Asia/Kolkata', currency: 'USD' },
  { code: 'NG', tz: 'Africa/Lagos', currency: 'USD' },
  { code: 'BR', tz: 'America/Sao_Paulo', currency: 'USD' },
  { code: 'JP', tz: 'Asia/Tokyo', currency: 'JPY' },
  { code: 'FR', tz: 'Europe/Paris', currency: 'EUR' },
  { code: 'CA', tz: 'America/Toronto', currency: 'USD' },
  { code: 'PH', tz: 'Asia/Manila', currency: 'USD' },
] as const;

const pick = <T>(list: readonly T[], n: number): T => list[n % list.length] as T;
const pad = (n: number) => String(n).padStart(4, '0');

export function scaleEmail(index: number): string {
  const first = pick(FIRST, index).toLowerCase();
  const last = pick(LAST, index * 7 + 3).toLowerCase();
  return `${SCALE_EMAIL_PREFIX}${pad(index)}.${first}.${last}@example.com`;
}

function scaleName(index: number): string {
  return `${pick(FIRST, index)} ${pick(LAST, index * 7 + 3)}`;
}

/** `--count 500` or `--count=500`; 500 when absent. */
export function parseCount(argv: readonly string[]): number {
  const flag = argv.findIndex((arg) => arg === '--count' || arg.startsWith('--count='));
  if (flag === -1) return 500;
  const raw = argv[flag]?.includes('=') ? argv[flag]?.split('=')[1] : argv[flag + 1];
  const count = Number(raw);
  if (!Number.isInteger(count) || count < 1 || count > 5_000) {
    throw new Error('--count must be a whole number from 1 to 5000');
  }
  return count;
}

/** Local databases and the approved AWS demo only, like `demo-reset`. */
export function assertScaleSeedAllowed(env: Parameters<typeof demoAllowed>[0]): void {
  if (!demoAllowed(env)) {
    throw new Error('The scale seed runs only locally or on the approved AWS demo');
  }
}

export interface ScaleSeedOptions {
  count: number;
  prospects?: number;
  now?: Date;
}

export interface ScaleSeedSummary {
  expertsAdded: number;
  assignmentsAdded: number;
  payoutProfilesAdded: number;
  prospectRowsAdded: number;
}

/** Adds the missing scale experts (1..count) and, once, the scale prospects. */
export async function seedScale(db: Db, options: ScaleSeedOptions): Promise<ScaleSeedSummary> {
  const count = options.count;
  if (!Number.isInteger(count) || count < 1 || count > 5_000) {
    throw new Error('--count must be a whole number from 1 to 5000');
  }
  const now = options.now ?? new Date();
  const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS);

  const [ops] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.role, 'ops'))
    .orderBy(asc(users.createdAt))
    .limit(1);
  if (ops === undefined) throw new Error('Run the core seed first (pnpm db:seed)');

  // Nobody can sign in as a scale expert: the password is random and thrown away.
  const passwordHash = await hash(randomUUID());
  const [quiz] = await db
    .select({ id: assessments.id, versionId: assessmentVersions.id })
    .from(assessments)
    .innerJoin(assessmentVersions, eq(assessmentVersions.assessmentId, assessments.id))
    .where(eq(assessments.kind, 'quiz'))
    .orderBy(asc(assessments.createdAt))
    .limit(1);

  const domainRefs = await ensureDomainProjects(db, ops.id, daysAgo);

  const existing = new Set(
    (
      await db
        .select({ email: users.email })
        .from(users)
        .where(like(users.email, `${SCALE_EMAIL_PREFIX}%@example.com`))
    ).map(({ email }) => String(email).toLowerCase()),
  );

  const summary: ScaleSeedSummary = {
    expertsAdded: 0,
    assignmentsAdded: 0,
    payoutProfilesAdded: 0,
    prospectRowsAdded: 0,
  };
  const reviewAssignments = new Map<string, string[]>();
  const BATCH = 50;
  const missing: number[] = [];
  for (let index = 1; index <= count; index += 1) {
    if (!existing.has(scaleEmail(index))) missing.push(index);
  }

  for (let start = 0; start < missing.length; start += BATCH) {
    const chunk = missing.slice(start, start + BATCH);
    await db.transaction(async (tx) => {
      const invoiceRows: {
        expertId: string;
        assignmentId: string;
        rate: number;
        currency: string;
        unit: 'hour' | 'day' | 'task';
        status: 'paid' | 'returned';
        daysAgo: number;
        ref: string;
      }[] = [];
      for (const index of chunk) {
        const domain = pick(DOMAINS, index);
        const refs = domainRefs.get(domain.key);
        if (refs === undefined) throw new Error('scale project missing');
        const country = pick(COUNTRIES, index * 3 + 1);
        const expertId = newId();
        const signedUp = daysAgo(5 + (index % 400));
        // The users_create_expert_profile trigger adds the empty profile row.
        await tx.insert(users).values({
          id: expertId,
          role: 'expert',
          email: scaleEmail(index),
          fullName: scaleName(index),
          passwordHash,
          createdAt: signedUp,
        });
        const skills = [
          pick(domain.skills, index),
          pick(domain.skills, index + 2),
          pick(domain.skills, index + 4),
        ];
        const field = pick(domain.fields, index * 5);
        await tx
          .update(expertProfiles)
          .set({
            legalName: scaleName(index),
            countryCode: country.code,
            timezone: country.tz,
            headline: `${pick(domain.titles, index)}, ${field} (made-up)`,
            summary: `Made-up scale-seed profile #${index}. ${pick(domain.titles, index)} working in ${field}.`,
            yearsExperience: 2 + (index % 24),
            skills: [...new Set(skills)],
            domains: [domain.key, field],
            hourlyRateMinor: 4_000 + (index % 16) * 1_000,
            rateCurrency: country.currency,
            weeklyHoursAvailable: index % 9 === 0 ? null : pick([5, 10, 15, 20, 30, 40], index),
            poolStatus: index % 23 === 0 ? 'paused' : 'active',
            detailsCompletedAt: signedUp,
          })
          .where(eq(expertProfiles.userId, expertId));

        const applicationId = newId();
        await tx.insert(applications).values({
          id: applicationId,
          expertId,
          jobId: refs.jobId,
          statusChangedAt: signedUp,
          createdAt: signedUp,
        });

        // Quiz history: about two in three took the quiz; a few failed.
        if (quiz !== undefined && index % 3 !== 0) {
          const score = 45 + ((index * 13) % 55);
          const at = new Date(signedUp.getTime() + DAY_MS);
          await tx.insert(assessmentAttempts).values({
            expertId,
            assessmentId: quiz.id,
            assessmentVersionId: quiz.versionId,
            attemptNumber: 1,
            status: 'graded',
            startedAt: at,
            submittedAt: at,
            gradedAt: at,
            autoScore: score,
            finalScore: score,
            passed: score >= 70,
            responses: { seeded: true },
            grading: { summary: 'Made-up scale-seed result.' },
            createdAt: at,
          });
        }

        // Every other expert is staffed, with pay from an accepted offer.
        if (index % 2 === 0) {
          const unit = pick(['hour', 'hour', 'day', 'task'] as const, index);
          const currency = country.currency;
          const base = unit === 'day' ? 50_000 : unit === 'task' ? 2_500 : 6_000;
          const rate = currency === 'JPY' ? base * 1.5 : base + (index % 10) * 500;
          const assignedAt = daysAgo(3 + (index % 90));
          const [offer] = await tx
            .insert(offers)
            .values({
              applicationId,
              projectId: refs.projectId,
              status: 'accepted',
              rateMinor: Math.round(rate),
              currency,
              rateUnit: unit,
              sentAt: assignedAt,
              respondedAt: assignedAt,
              createdBy: ops.id,
            })
            .returning({ id: offers.id });
          const completed = index % 10 === 0;
          const assignmentId = newId();
          await tx.insert(projectAssignments).values({
            id: assignmentId,
            projectId: refs.projectId,
            expertId,
            applicationId,
            offerId: offer?.id,
            roleTitle: pick(domain.titles, index),
            assignedBy: ops.id,
            assignedAt,
            status: completed ? 'completed' : 'active',
            endedAt: completed ? daysAgo(1) : null,
            createdAt: assignedAt,
          });
          summary.assignmentsAdded += 1;

          // Payout setup: most ready, some pending, a few need attention.
          const setup = (index / 2) % 8;
          if (setup !== 7) {
            const ref = `fake-rcp-${randomUUID()}`;
            const ready = setup !== 6;
            const last2 = String(10 + (index % 90)).slice(-2);
            await tx.insert(fakePayoutRecords).values({
              ref,
              kind: 'recipient',
              expertUserId: expertId,
              idempotencyKey: `aptura:recipient:${expertId}`,
              value: {
                referenceId: expertId,
                payoutMethod: ready
                  ? { country: country.code, currency, last2, simulate: null }
                  : null,
              },
            });
            const attention = index % 40 === 0;
            await tx.insert(payoutProfiles).values({
              expertUserId: expertId,
              providerRecipientRef: ref,
              status: !ready ? 'pending' : attention ? 'needs_attention' : 'ready',
              attentionCode: ready && attention ? 'account_returned' : null,
              country: ready ? country.code : null,
              currency: ready ? currency : null,
              accountLast2: ready ? last2 : null,
            });
            summary.payoutProfilesAdded += 1;
            // Some history: a paid invoice for a third of the ready ones.
            if (ready && index % 3 === 0) {
              invoiceRows.push({
                expertId,
                assignmentId,
                rate: Math.round(rate),
                currency,
                unit,
                status: attention ? 'returned' : 'paid',
                daysAgo: 1 + (index % 30),
                ref: 'scale_history_1',
              });
            }
          }
          if (completed) {
            const list = reviewAssignments.get(refs.projectId) ?? [];
            list.push(assignmentId);
            reviewAssignments.set(refs.projectId, list);
            for (let task = 0; task < 6; task += 1) {
              const handedOut = new Date(assignedAt.getTime() + (task * DAY_MS) / 4);
              const submittedAt = new Date(handedOut.getTime() + (10 + (index % 30)) * 3_600_000);
              await tx.insert(assignmentWorkSamples).values({
                assignmentId,
                taskRef: `scale_task_${task + 1}`,
                assignedAt: handedOut,
                dueAt: new Date(handedOut.getTime() + 48 * 3_600_000),
                submittedAt,
                outputText: 'Made-up scale-seed work sample.',
                reviewerScore: 2 + ((index + task) % 4),
                reviewedAt: submittedAt,
                reviewedBy: ops.id,
                createdAt: submittedAt,
              });
            }
          }
        }
        summary.expertsAdded += 1;
      }

      if (invoiceRows.length > 0) {
        const year = now.getUTCFullYear();
        const [counter] = await tx
          .insert(expertInvoiceCounters)
          .values({ year, lastSeq: invoiceRows.length })
          .onConflictDoUpdate({
            target: expertInvoiceCounters.year,
            set: { lastSeq: sql`${expertInvoiceCounters.lastSeq} + ${invoiceRows.length}` },
          })
          .returning({ lastSeq: expertInvoiceCounters.lastSeq });
        let seq = (counter?.lastSeq ?? invoiceRows.length) - invoiceRows.length;
        for (const row of invoiceRows) {
          seq += 1;
          const priced = priceInvoice([
            {
              description: 'Made-up scale-seed work',
              quantity: row.unit === 'hour' ? 8 : 2,
              unit: row.unit,
              unitAmountMinor: row.rate,
            },
          ]);
          const issuedAt = daysAgo(row.daysAgo);
          const [invoice] = await tx
            .insert(expertInvoices)
            .values({
              number: invoiceNumber(year, seq),
              year,
              seq,
              expertUserId: row.expertId,
              assignmentId: row.assignmentId,
              workRef: row.ref,
              lineItems: priced.lines,
              totalMinor: priced.totalMinor,
              currency: row.currency,
              status: row.status === 'paid' ? 'paid' : 'issued',
              issuedAt,
              paidAt: row.status === 'paid' ? issuedAt : null,
              createdBy: ops.id,
            })
            .returning({ id: expertInvoices.id });
          if (invoice === undefined) continue;
          await tx.insert(payouts).values({
            invoiceId: invoice.id,
            expertUserId: row.expertId,
            providerPaymentRef: `fake-pmt-${randomUUID()}`,
            status: row.status,
            failureCode: row.status === 'returned' ? 'account_returned' : null,
            amountMinor: priced.totalMinor,
            currency: row.currency,
            requestedAt: issuedAt,
            statusChangedAt: issuedAt,
            paidAt: row.status === 'paid' ? issuedAt : null,
          });
        }
      }
    });
  }

  if (reviewAssignments.size > 0) {
    await db.transaction(async (tx) => {
      for (const [projectId, ids] of reviewAssignments) {
        await recomputeReviews(tx, projectId, ids, now);
      }
    });
  }

  summary.prospectRowsAdded = await seedScaleProspects(db, options.prospects ?? 300);
  return summary;
}

async function ensureDomainProjects(
  db: Db,
  opsId: string,
  daysAgo: (days: number) => Date,
): Promise<Map<Domain['key'], { projectId: string; jobId: string }>> {
  const refs = new Map<Domain['key'], { projectId: string; jobId: string }>();
  await db.transaction(async (tx) => {
    const found = await tx
      .select({ id: projects.id, name: projects.name, jobId: jobs.id })
      .from(projects)
      .leftJoin(jobs, eq(jobs.projectId, projects.id))
      .where(
        inArray(
          projects.name,
          DOMAINS.map(({ project }) => project),
        ),
      );
    for (const domain of DOMAINS) {
      const hit = found.find(({ name }) => name === domain.project);
      if (hit?.jobId) {
        refs.set(domain.key, { projectId: hit.id, jobId: hit.jobId });
        continue;
      }
      const projectId = hit?.id ?? newId();
      if (hit === undefined) {
        await tx.insert(projects).values({
          id: projectId,
          name: domain.project,
          clientName: domain.client,
          description: 'Made-up project for the scale seed.',
          status: 'active',
          requiredSkills: domain.skills.slice(0, 2),
          requiredDomains: [domain.key],
          headcountTarget: 400,
          startsOn: daysAgo(120).toISOString().slice(0, 10),
          createdBy: opsId,
          createdAt: daysAgo(130),
        });
      }
      const jobId = newId();
      await tx.insert(jobs).values({
        id: jobId,
        projectId,
        title: `${pick(domain.titles, 0)} (scale demo)`,
        description: 'Made-up job for the scale seed. Not open to applicants.',
        createdBy: opsId,
      });
      refs.set(domain.key, { projectId, jobId });
    }
  });
  return refs;
}

/** About `total` made-up directory rows, one in ten a deliberate duplicate. Once only. */
async function seedScaleProspects(db: Db, total: number): Promise<number> {
  const added = await retryableTransaction(db, async (tx) => {
    const [existing] = await tx
      .select({ id: prospectSources.id })
      .from(prospectSources)
      .where(eq(prospectSources.label, SCALE_SOURCE_LABEL))
      .limit(1);
    if (existing !== undefined) return 0;
    const sourceId = await createSource(tx, {
      kind: 'referral',
      label: SCALE_SOURCE_LABEL,
      createdBy: null,
    });
    const rows: ImportRow[] = [];
    const people = Math.ceil(total * 0.9);
    for (let index = 1; index <= people; index += 1) {
      const domain = pick(DOMAINS, index + 1);
      const first = pick(FIRST, index * 3 + 5);
      const last = pick(LAST, index * 11 + 1);
      rows.push({
        sourceKey: `scale-prospect-${pad(index)}`,
        fullName: `${first} ${last}`,
        email: `prospect-${pad(index)}.${first.toLowerCase()}.${last.toLowerCase()}@example.com`,
        employer: `${pick(LAST, index)} ${domain.key === 'legal' ? 'Chambers' : domain.key === 'finance' ? 'Partners' : 'Clinic'} (made-up)`,
        title: pick(domain.titles, index),
        domains: [domain.key, pick(domain.fields, index)],
      });
    }
    // Deliberate duplicates: same email, a different spelling of the name.
    for (let n = 0; rows.length < total; n += 1) {
      const original = rows[(n * 9) % people];
      if (original === undefined) break;
      rows.push({
        ...original,
        sourceKey: `scale-prospect-dup-${pad(n + 1)}`,
        fullName: `Dr. ${original.fullName}`,
        email: original.email?.toUpperCase() ?? null,
      });
    }
    const { created } = await importRecords(tx, { sourceId, rows, actor: null });
    return created;
  });
  if (added > 0) await runDedupToEnd(db, 60);
  return added;
}

/** Counts for the CLI and the tests. */
export async function scaleCounts(db: Db) {
  const [row] = await db.execute<{ experts: number; assignments: number; profiles: number }>(sql`
    SELECT
      (SELECT count(*)::int FROM users WHERE email LIKE ${`${SCALE_EMAIL_PREFIX}%@example.com`}) AS experts,
      (SELECT count(*)::int FROM project_assignments pa JOIN users u ON u.id = pa.expert_id
        WHERE u.email LIKE ${`${SCALE_EMAIL_PREFIX}%@example.com`}) AS assignments,
      (SELECT count(*)::int FROM payout_profiles pp JOIN users u ON u.id = pp.expert_user_id
        WHERE u.email LIKE ${`${SCALE_EMAIL_PREFIX}%@example.com`}) AS profiles
  `);
  return row ?? { experts: 0, assignments: 0, profiles: 0 };
}
