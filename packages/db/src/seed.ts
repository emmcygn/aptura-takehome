import { createHash } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import { and, eq, isNull, like, sql } from 'drizzle-orm';
import { isReservedAccountEmail } from './account-email.js';
import { assessmentResults } from './assessment-results.js';
import type { Db, Tx } from './client.js';
import type {
  ApplicationStatus,
  ApplicationStepState,
  AssessmentKind,
  JobRateUnit,
  StepKind,
} from './enums.js';
import { newId } from './ids.js';
import {
  applicationSteps,
  applications,
  assessmentAttempts,
  assessmentVersions,
  assessments,
  contractTemplateVersions,
  contractTemplates,
  contracts,
  events,
  expertProfiles,
  expertStepResults,
  files,
  identityVerifications,
  integritySignals,
  jobSteps,
  jobs,
  notes,
  notifications,
  offers,
  projectAssignments,
  projects,
  users,
} from './schema/index.js';
import { seedContractPay, type SeedOffer } from './seed-contract-pay.js';
import { fillSeedContract, renderSeedContractPdf } from './seed-contract-pdf.js';

export interface SeedOptions {
  /** Password every seed account signs in with (`SEED_PASSWORD`). */
  password: string;
  /** "Now" for the seeded timeline. Defaults to the current time. */
  now?: Date;
}

export interface SeedSummary {
  /** False when the database already held seed data and nothing was written. */
  seeded: boolean;
  opsUsers: number;
  experts: number;
  projects: number;
  jobs: number;
  assessments: number;
  contractTemplates: number;
  applications: number;
}

type JobKey =
  'clinical' | 'financial' | 'legal' | 'talentPool' | 'clinicalLead' | 'evidenceReviewer';
type ProjectKey = 'trials' | 'models' | 'contracts';

interface ExpertSeed {
  fullName: string;
  email: string;
  phone: string;
  countryCode: string;
  timezone: string;
  headline: string;
  skills: string[];
  domains: string[];
  yearsExperience: number;
  hourlyRateMinor: number;
  /**
   * Never `onboarding`. Only a real Accept can start it, because that saves the
   * exact text the expert agreed to. The seed must not make that text up.
   */
  status: Exclude<ApplicationStatus, 'onboarding'>;
  job: JobKey;
  /** How many days before "now" the expert signed up. */
  signedUpDaysAgo: number;
  /** `in_assessment` only: the attempt is handed in and waits for ops review. */
  awaitingReview?: boolean;
}

const OPS = [
  { fullName: 'Olivia Park', email: 'olivia.park@aptura.test' },
  { fullName: 'Marcus Reid', email: 'marcus.reid@aptura.test' },
] as const;

const EXPERTS: readonly ExpertSeed[] = [
  {
    fullName: 'Amara Okafor',
    email: 'amara.okafor@example.com',
    phone: '+234 803 555 0101',
    countryCode: 'NG',
    timezone: 'Africa/Lagos',
    headline: 'Clinical pharmacologist, oncology trials',
    skills: ['clinical trials', 'pharmacology', 'protocol review'],
    domains: ['healthcare', 'oncology'],
    yearsExperience: 9,
    hourlyRateMinor: 9500,
    status: 'draft',
    job: 'clinical',
    signedUpDaysAgo: 1,
  },
  {
    fullName: 'Benedikt Larsen',
    email: 'benedikt.larsen@example.com',
    phone: '+45 20 55 01 02',
    countryCode: 'DK',
    timezone: 'Europe/Copenhagen',
    headline: 'Equity research analyst turned model auditor',
    skills: ['financial modelling', 'valuation', 'excel'],
    domains: ['finance', 'equities'],
    yearsExperience: 7,
    hourlyRateMinor: 11000,
    status: 'submitted',
    job: 'financial',
    signedUpDaysAgo: 3,
  },
  {
    fullName: 'Chiara Romano',
    email: 'chiara.romano@example.com',
    phone: '+39 347 555 0103',
    countryCode: 'IT',
    timezone: 'Europe/Rome',
    headline: 'Biostatistician, phase II and III studies',
    skills: ['biostatistics', 'clinical trials', 'r'],
    domains: ['healthcare', 'cardiology'],
    yearsExperience: 11,
    hourlyRateMinor: 12000,
    status: 'in_assessment',
    job: 'clinical',
    signedUpDaysAgo: 6,
  },
  {
    fullName: 'Dev Malhotra',
    email: 'dev.malhotra@example.com',
    phone: '+91 98200 55104',
    countryCode: 'IN',
    timezone: 'Asia/Kolkata',
    headline: 'Chartered accountant, credit risk models',
    skills: ['credit risk', 'financial modelling', 'python'],
    domains: ['finance', 'banking'],
    yearsExperience: 12,
    hourlyRateMinor: 8000,
    status: 'in_assessment',
    job: 'financial',
    signedUpDaysAgo: 8,
    awaitingReview: true,
  },
  {
    fullName: 'Elena Petrova',
    email: 'elena.petrova@example.com',
    phone: '+359 88 555 0105',
    countryCode: 'BG',
    timezone: 'Europe/Sofia',
    headline: 'Physician and medical writer',
    skills: ['medical writing', 'clinical trials', 'protocol review'],
    domains: ['healthcare', 'neurology'],
    yearsExperience: 14,
    hourlyRateMinor: 13000,
    status: 'passed',
    job: 'clinical',
    signedUpDaysAgo: 12,
  },
  {
    fullName: 'Farid Haddad',
    email: 'farid.haddad@example.com',
    phone: '+971 50 555 0106',
    countryCode: 'AE',
    timezone: 'Asia/Dubai',
    headline: 'Pharmacy graduate',
    skills: ['pharmacology'],
    domains: ['healthcare'],
    yearsExperience: 2,
    hourlyRateMinor: 6000,
    status: 'declined',
    job: 'clinical',
    signedUpDaysAgo: 20,
  },
  {
    fullName: 'Grace Nakamura',
    email: 'grace.nakamura@example.com',
    phone: '+1 415 555 0107',
    countryCode: 'US',
    timezone: 'America/Los_Angeles',
    headline: 'Former buy-side analyst, LBO and M&A models',
    skills: ['financial modelling', 'valuation', 'm&a'],
    domains: ['finance', 'private equity'],
    yearsExperience: 10,
    hourlyRateMinor: 15000,
    status: 'offered',
    job: 'financial',
    signedUpDaysAgo: 15,
  },
  {
    fullName: 'Hugo Almeida',
    email: 'hugo.almeida@example.com',
    phone: '+351 912 555 108',
    countryCode: 'PT',
    timezone: 'Europe/Lisbon',
    headline: 'Clinical research associate',
    skills: ['clinical trials', 'good clinical practice', 'site monitoring'],
    domains: ['healthcare', 'oncology'],
    yearsExperience: 8,
    hourlyRateMinor: 9000,
    status: 'offered',
    job: 'clinical',
    signedUpDaysAgo: 18,
  },
  {
    fullName: 'Ines Castillo',
    email: 'ines.castillo@example.com',
    phone: '+34 612 555 109',
    countryCode: 'ES',
    timezone: 'Europe/Madrid',
    headline: 'Corporate lawyer and financial analyst',
    skills: ['contract review', 'financial modelling', 'due diligence'],
    domains: ['legal', 'finance'],
    yearsExperience: 13,
    hourlyRateMinor: 14000,
    status: 'ready',
    job: 'talentPool',
    signedUpDaysAgo: 60,
  },
  {
    fullName: 'Jonas Weber',
    email: 'jonas.weber@example.com',
    phone: '+49 151 5550110',
    countryCode: 'DE',
    timezone: 'Europe/Berlin',
    headline: 'Oncologist, trial protocol design',
    skills: ['clinical trials', 'protocol review', 'oncology'],
    domains: ['healthcare', 'oncology'],
    yearsExperience: 16,
    hourlyRateMinor: 16000,
    status: 'staffed',
    job: 'clinical',
    signedUpDaysAgo: 45,
  },
  {
    fullName: 'Keiko Tanaka',
    email: 'keiko.tanaka@example.com',
    phone: '+81 90 5550 0111',
    countryCode: 'JP',
    timezone: 'Asia/Tokyo',
    headline: 'Quantitative analyst, derivatives pricing',
    skills: ['financial modelling', 'python', 'derivatives'],
    domains: ['finance', 'banking'],
    yearsExperience: 9,
    hourlyRateMinor: 14500,
    status: 'staffed',
    job: 'financial',
    signedUpDaysAgo: 40,
  },
  {
    // Same person as Farid Haddad, back under a plus-address alias after a decline.
    // Both accounts normalise to farid.haddad@example.com and share a phone.
    fullName: 'Farid H. Haddad',
    email: 'farid.haddad+apply@example.com',
    phone: '+971 (50) 555-0106',
    countryCode: 'AE',
    timezone: 'Asia/Dubai',
    headline: 'Clinical pharmacist',
    skills: ['pharmacology', 'clinical trials'],
    domains: ['healthcare'],
    yearsExperience: 6,
    hourlyRateMinor: 7000,
    status: 'withdrawn',
    job: 'talentPool',
    signedUpDaysAgo: 4,
  },
];

/** Emails of every seeded account, for docs and tests. */
export const SEED_EMAILS = {
  ops: OPS.map((user) => user.email),
  experts: EXPERTS.map((expert) => expert.email),
} as const;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** A clock that moves forward a few hours each time it is read. */
function makeClock(start: Date, stepHours = 5) {
  let current = start.getTime();
  return {
    tick(): Date {
      current += stepHours * HOUR_MS;
      return new Date(current);
    },
  };
}

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`seed: missing ${what}`);
  return value;
}

/** Statuses in which the application has been handed in. */
const REACHED_SUBMITTED: readonly ApplicationStatus[] = [
  'submitted',
  'in_assessment',
  'passed',
  'declined',
  'offered',
  'ready',
  'staffed',
  'withdrawn',
];
const REACHED_PASSED: readonly ApplicationStatus[] = ['passed', 'offered', 'ready', 'staffed'];
const REACHED_OFFERED: readonly ApplicationStatus[] = ['offered', 'ready', 'staffed'];
const REACHED_READY: readonly ApplicationStatus[] = ['ready', 'staffed'];

/** The longest that Send allows. A demo used for longer needs a newly created database. */
const OPEN_OFFER_DAYS = 30;
/**
 * Late enough to sign and be assigned after accepting on the offer's last day.
 * Both projects with open offers end later than this.
 */
const OPEN_OFFER_STARTS_IN_DAYS = 45;

const isAssessmentKind = (kind: StepKind): boolean =>
  kind === 'assessment' || kind === 'project_test';
const isOnboardingKind = (kind: StepKind): boolean => kind === 'identity' || kind === 'contract';

/**
 * Fill an empty database with a small, coherent story: two ops users, twelve
 * experts with one at (at least) every application status, three projects,
 * five jobs (one evergreen), three assessments and the MSA template.
 *
 * Does nothing when the seed accounts already exist, so running it twice is safe.
 */
export async function seed(db: Db, options: SeedOptions): Promise<SeedSummary> {
  if ([...OPS, ...EXPERTS].some(({ email }) => isReservedAccountEmail(email))) {
    throw new Error('Seed accounts cannot use a reserved email address.');
  }
  const now = options.now ?? new Date();
  const passwordHash = await hash(options.password);

  return db.transaction(async (tx) => {
    const existing = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, OPS[0].email));
    if (existing.length > 0) {
      return {
        seeded: false,
        opsUsers: 0,
        experts: 0,
        projects: 0,
        jobs: 0,
        assessments: 0,
        contractTemplates: 0,
        applications: 0,
      };
    }

    const daysAgo = (days: number): Date => new Date(now.getTime() - days * DAY_MS);

    // --- Ops users -------------------------------------------------------
    const opsIds: string[] = [];
    for (const person of OPS) {
      const id = newId();
      await tx.insert(users).values({
        id,
        role: 'ops',
        email: person.email,
        fullName: person.fullName,
        passwordHash,
        createdAt: daysAgo(90),
      });
      await recordEvent(tx, {
        occurredAt: daysAgo(90),
        actorUserId: null,
        type: 'user.registered',
        subjectType: 'user',
        subjectId: id,
        payload: { role: 'ops' },
      });
      opsIds.push(id);
    }
    const olivia = must(opsIds[0], 'first ops user');
    const marcus = must(opsIds[1], 'second ops user');

    // --- Assessments -----------------------------------------------------
    const assessmentSeeds: {
      kind: AssessmentKind;
      title: string;
      description: string;
      passScore: number;
      maxAttempts: number;
      content: Record<string, unknown>;
    }[] = [
      {
        kind: 'quiz',
        title: 'Clinical research fundamentals',
        description: 'Multiple-choice quiz on trial design and good clinical practice.',
        passScore: 70,
        maxAttempts: 2,
        content: {
          questions: [
            {
              id: 'q1',
              prompt: 'Which phase of a clinical trial first tests efficacy in patients?',
              options: ['Phase I', 'Phase II', 'Phase III', 'Phase IV'],
              answer: 1,
            },
            {
              id: 'q2',
              prompt: 'What does GCP stand for?',
              options: [
                'Good Clinical Practice',
                'General Care Protocol',
                'Global Compliance Program',
                'Guided Clinical Pathway',
              ],
              answer: 0,
            },
          ],
        },
      },
      {
        kind: 'written',
        title: 'Financial model critique',
        description: 'Written analysis of a flawed three-statement model.',
        passScore: 65,
        maxAttempts: 2,
        content: {
          prompts: [
            {
              id: 'p1',
              prompt: 'List the three most serious errors in the attached model and their impact.',
              maxWords: 600,
            },
          ],
          rubric: [
            { criterion: 'Finds the circular reference', weight: 40 },
            { criterion: 'Quantifies the impact on valuation', weight: 40 },
            { criterion: 'Clarity', weight: 20 },
          ],
        },
      },
      {
        kind: 'video_interview',
        title: 'Expert screening interview',
        description: 'Ten-minute AI-led interview about background and communication.',
        passScore: 60,
        maxAttempts: 1,
        content: {
          script: [
            { id: 's1', question: 'Walk me through the project you are most proud of.' },
            { id: 's2', question: 'Explain a concept from your field to a non-specialist.' },
          ],
          followUps: { maxPerQuestion: 1 },
        },
      },
    ];
    const assessmentByKind = new Map<AssessmentKind, { id: string; versionId: string }>();
    for (const item of assessmentSeeds) {
      const id = newId();
      const versionId = newId();
      await tx.insert(assessments).values({
        id,
        kind: item.kind,
        title: item.title,
        description: item.description,
        status: 'active',
        createdBy: olivia,
        createdAt: daysAgo(80),
      });
      await tx.insert(assessmentVersions).values({
        id: versionId,
        assessmentId: id,
        version: 1,
        content: item.content,
        passScore: item.passScore,
        maxAttempts: item.maxAttempts,
        retakeCooldownHours: 72,
        timeLimitSeconds: 45 * 60,
        resultValidDays: 365,
        publishedAt: daysAgo(80),
        createdBy: olivia,
        createdAt: daysAgo(80),
      });
      assessmentByKind.set(item.kind, { id, versionId });
    }
    const quiz = must(assessmentByKind.get('quiz'), 'quiz');
    const written = must(assessmentByKind.get('written'), 'written assessment');
    const interview = must(assessmentByKind.get('video_interview'), 'video interview');
    const assessmentById = new Map(
      [...assessmentByKind].map(([kind, { id, versionId }]) => [id, { kind, versionId }]),
    );

    // --- MSA template ----------------------------------------------------
    const msaTemplateId = newId();
    const msaVersionId = newId();
    await tx.insert(contractTemplates).values({
      id: msaTemplateId,
      key: 'msa',
      name: 'Master Services Agreement',
      createdBy: olivia,
      createdAt: daysAgo(85),
    });
    await tx.insert(contractTemplateVersions).values({
      id: msaVersionId,
      templateId: msaTemplateId,
      version: 1,
      body: [
        '# Master Services Agreement',
        '',
        'This agreement is made on {{effective_date}} between Aptura Ltd ("Aptura") and',
        '{{legal_name}} of {{country}} (the "Expert").',
        '',
        '1. The Expert provides services on projects accepted through the Aptura platform.',
        '2. The Expert keeps all client material confidential.',
        '',
        '{{pay_terms}}',
        '',
        'Signed: {{signer_name}}',
      ].join('\n'),
      publishedAt: daysAgo(85),
      createdBy: olivia,
      createdAt: daysAgo(85),
    });

    // --- Projects --------------------------------------------------------
    const projectIds: Record<ProjectKey, string> = {
      trials: newId(),
      models: newId(),
      contracts: newId(),
    };
    await tx.insert(projects).values([
      {
        id: projectIds.trials,
        name: 'Oncology trial protocol review',
        clientName: 'Meridian Health',
        description: 'Review and score 400 phase II oncology trial protocols.',
        status: 'active',
        requiredSkills: ['clinical trials', 'protocol review'],
        requiredDomains: ['healthcare', 'oncology'],
        headcountTarget: 8,
        startsOn: isoDate(daysAgo(30)),
        endsOn: isoDate(daysAgo(-90)),
        createdBy: olivia,
        createdAt: daysAgo(70),
      },
      {
        id: projectIds.models,
        name: 'Financial model evaluation',
        clientName: 'Northwind Capital',
        description: 'Audit analyst-built valuation models and write corrections.',
        status: 'active',
        requiredSkills: ['financial modelling', 'valuation'],
        requiredDomains: ['finance'],
        headcountTarget: 5,
        startsOn: isoDate(daysAgo(20)),
        endsOn: isoDate(daysAgo(-60)),
        createdBy: marcus,
        createdAt: daysAgo(65),
      },
      {
        id: projectIds.contracts,
        name: 'Commercial contract annotation',
        clientName: 'Hartwell LLP',
        description: 'Label clauses and risks in commercial agreements.',
        status: 'draft',
        requiredSkills: ['contract review'],
        requiredDomains: ['legal'],
        headcountTarget: 6,
        createdBy: marcus,
        createdAt: daysAgo(10),
      },
    ]);

    // --- Jobs and their steps ----------------------------------------------
    // The closed jobs need an interview or a project test, and experts can't take
    // either yet. Their applications stay, but nobody new can apply and get stuck.
    const jobSeeds: Record<
      JobKey,
      {
        project: ProjectKey | null;
        title: string;
        description: string;
        status: 'draft' | 'published' | 'closed';
        skills: string[];
        domains: string[];
        rate: { minMinor: number; maxMinor: number; currency: string; unit: JobRateUnit };
        steps: { kind: StepKind; assessmentId?: string }[];
      }
    > = {
      clinical: {
        project: 'trials',
        title: 'Clinical trial protocol reviewer',
        description: 'Score oncology trial protocols against a client rubric.',
        status: 'closed',
        skills: ['clinical trials', 'protocol review'],
        domains: ['healthcare', 'oncology'],
        rate: { minMinor: 35000, maxMinor: 65000, currency: 'USD', unit: 'case' },
        steps: [
          { kind: 'cv' },
          { kind: 'details' },
          { kind: 'assessment', assessmentId: quiz.id },
          { kind: 'assessment', assessmentId: interview.id },
          { kind: 'identity' },
          { kind: 'contract' },
        ],
      },
      financial: {
        project: 'models',
        title: 'Financial model auditor',
        description: 'Find and document errors in valuation models.',
        status: 'draft',
        skills: ['financial modelling', 'valuation'],
        domains: ['finance'],
        rate: { minMinor: 32000, maxMinor: 58000, currency: 'JPY', unit: 'task' },
        steps: [
          { kind: 'cv' },
          { kind: 'details' },
          { kind: 'assessment', assessmentId: written.id },
          { kind: 'identity' },
          { kind: 'contract' },
        ],
      },
      legal: {
        project: 'contracts',
        title: 'Commercial contract annotator',
        description: 'Annotate clauses in commercial agreements. Opens soon.',
        status: 'draft',
        skills: ['contract review'],
        domains: ['legal'],
        rate: { minMinor: 7000, maxMinor: 14000, currency: 'USD', unit: 'hour' },
        steps: [
          { kind: 'cv' },
          { kind: 'details' },
          { kind: 'assessment', assessmentId: interview.id },
        ],
      },
      talentPool: {
        project: null,
        title: 'Join the Aptura expert pool',
        description: 'Evergreen listing: get vetted once and be matched to future projects.',
        status: 'closed',
        skills: [],
        domains: [],
        rate: { minMinor: 6000, maxMinor: 20000, currency: 'USD', unit: 'hour' },
        steps: [
          { kind: 'cv' },
          { kind: 'details' },
          { kind: 'assessment', assessmentId: interview.id },
          { kind: 'identity' },
          { kind: 'contract' },
        ],
      },
      clinicalLead: {
        project: 'trials',
        title: 'Lead protocol reviewer',
        description: 'Resolve disagreements between reviewers and own final scores.',
        status: 'closed',
        skills: ['clinical trials', 'protocol review', 'oncology'],
        domains: ['healthcare', 'oncology'],
        rate: { minMinor: 14000, maxMinor: 22000, currency: 'USD', unit: 'hour' },
        steps: [
          { kind: 'cv' },
          { kind: 'details' },
          { kind: 'assessment', assessmentId: quiz.id },
          { kind: 'project_test', assessmentId: written.id },
          { kind: 'identity' },
          { kind: 'contract' },
        ],
      },
      // The job to use in the demo. Its steps match the job editor's, and it has one amount.
      evidenceReviewer: {
        project: 'trials',
        title: 'Oncology evidence reviewer',
        description: 'Check the evidence behind oncology trial protocols and explain each score.',
        status: 'published',
        skills: ['clinical trials', 'protocol review'],
        domains: ['healthcare', 'oncology'],
        rate: { minMinor: 45000, maxMinor: 45000, currency: 'USD', unit: 'case' },
        steps: [
          { kind: 'cv' },
          { kind: 'details' },
          { kind: 'assessment', assessmentId: quiz.id },
          { kind: 'identity' },
          { kind: 'contract' },
        ],
      },
    };

    const jobIds = {} as Record<JobKey, string>;
    const stepsByJob = {} as Record<
      JobKey,
      { id: string; kind: StepKind; assessmentId: string | null }[]
    >;
    for (const key of Object.keys(jobSeeds) as JobKey[]) {
      const item = jobSeeds[key];
      const id = newId();
      jobIds[key] = id;
      await tx.insert(jobs).values({
        id,
        projectId: item.project === null ? null : projectIds[item.project],
        title: item.title,
        description: item.description,
        status: item.status,
        skills: item.skills,
        domains: item.domains,
        rateMinMinor: item.rate.minMinor,
        rateMaxMinor: item.rate.maxMinor,
        rateCurrency: item.rate.currency,
        rateUnit: item.rate.unit,
        publishedAt: item.status === 'draft' ? null : daysAgo(62),
        closedAt: item.status === 'closed' ? daysAgo(0) : null,
        createdBy: olivia,
        createdAt: daysAgo(63),
      });
      const stepRows = item.steps.map((step, index) => ({
        id: newId(),
        jobId: id,
        position: index + 1,
        kind: step.kind,
        assessmentId: step.assessmentId ?? null,
      }));
      await tx.insert(jobSteps).values(stepRows);
      stepsByJob[key] = stepRows;
    }

    // --- Experts and their applications ------------------------------------
    // Create IDs oldest first, so their order matches the sign-up times.
    const expertIds = new Map(
      [...EXPERTS]
        .sort((a, b) => b.signedUpDaysAgo - a.signedUpDaysAgo)
        .map(({ email }) => [email, newId()] as const),
    );
    let applicationCount = 0;

    for (const [index, expert] of EXPERTS.entries()) {
      const expertId = must(expertIds.get(expert.email), `expert ${expert.email}`);
      const clock = makeClock(daysAgo(expert.signedUpDaysAgo));
      const signedUpAt = clock.tick();
      const actor = { actorUserId: expertId, expertId } as const;
      const system = { actorUserId: null, expertId } as const;
      const byOps = { actorUserId: index % 2 === 0 ? olivia : marcus, expertId } as const;
      const reached = (group: readonly ApplicationStatus[]): boolean =>
        group.includes(expert.status);

      // The users_create_expert_profile trigger adds the empty profile row.
      await tx.insert(users).values({
        id: expertId,
        role: 'expert',
        email: expert.email,
        fullName: expert.fullName,
        passwordHash,
        createdAt: signedUpAt,
      });
      await recordEvent(tx, {
        ...actor,
        occurredAt: signedUpAt,
        type: 'user.registered',
        subjectType: 'user',
        subjectId: expertId,
        payload: { role: 'expert' },
      });

      const applicationId = newId();
      const createdAt = clock.tick();
      await tx.insert(applications).values({
        id: applicationId,
        expertId,
        jobId: jobIds[expert.job],
        status: 'draft',
        statusChangedAt: createdAt,
        createdAt,
      });
      applicationCount += 1;
      await recordEvent(tx, {
        ...actor,
        occurredAt: createdAt,
        type: 'application.created',
        subjectType: 'application',
        subjectId: applicationId,
        payload: { jobId: jobIds[expert.job], carriedSteps: 0 },
      });

      const update: Partial<typeof applications.$inferInsert> = {};
      let blocked = false;
      let submittedRecorded = false;
      let passedRecorded = false;
      let seededOffer: SeedOffer | null = null;
      const assessmentScore = 74 + ((index * 7) % 22);

      const listingProject = jobSeeds[expert.job].project;
      for (const step of stepsByJob[expert.job]) {
        const stepRow: typeof applicationSteps.$inferInsert = {
          id: newId(),
          applicationId,
          jobId: jobIds[expert.job],
          jobStepId: step.id,
          status: 'locked',
          statusChangedAt: createdAt,
          createdAt,
        };
        const assessment =
          step.assessmentId === null
            ? null
            : must(assessmentById.get(step.assessmentId), 'assessment');
        const versionId = assessment?.versionId;
        const completion = {
          applicationId,
          projectId:
            step.kind === 'project_test' && listingProject !== null
              ? projectIds[listingProject]
              : null,
          stepKind: step.kind,
          assessmentId: step.assessmentId,
          assessmentKind: assessment?.kind ?? null,
          carriedOver: false,
        };

        const stepIsDone =
          !blocked &&
          ((!isAssessmentKind(step.kind) &&
            !isOnboardingKind(step.kind) &&
            reached(REACHED_SUBMITTED)) ||
            (isAssessmentKind(step.kind) && reached(REACHED_PASSED)) ||
            (isOnboardingKind(step.kind) && reached(REACHED_READY)));

        // Status milestones are recorded just before the first step that follows them.
        if (!submittedRecorded && step.kind !== 'cv' && step.kind !== 'details') {
          submittedRecorded = true;
          if (reached(REACHED_SUBMITTED)) {
            const at = clock.tick();
            update.submittedAt = at;
            update.statusChangedAt = at;
            await recordEvent(tx, {
              ...actor,
              occurredAt: at,
              type: 'application.submitted',
              subjectType: 'application',
              subjectId: applicationId,
              payload: {
                jobId: jobIds[expert.job],
                fileId: must(update.cvFileId ?? undefined, 'submitted CV'),
                revision: 1,
                oneClick: false,
              },
            });
          }
        }
        if (!passedRecorded && isOnboardingKind(step.kind)) {
          passedRecorded = true;
          if (reached(REACHED_PASSED)) {
            const at = clock.tick();
            update.decidedAt = at;
            update.decidedBy = byOps.actorUserId;
            update.statusChangedAt = at;
            await recordEvent(tx, {
              ...byOps,
              occurredAt: at,
              type: 'application.passed',
              subjectType: 'application',
              subjectId: applicationId,
              payload: { from: 'in_assessment', to: 'passed', waivedSteps: 0 },
            });
          }
          if (reached(REACHED_OFFERED)) {
            const accepted = reached(REACHED_READY);
            // An open offer is recent, so the expert can still accept it.
            const sentAt = accepted ? clock.tick() : new Date(now.getTime() - HOUR_MS);
            const offerDays = accepted ? 7 : OPEN_OFFER_DAYS;
            const respondedAt = accepted ? clock.tick() : null;
            const { project: projectKey, rate } = jobSeeds[expert.job];
            seededOffer = {
              id: newId(),
              rateMinor: rate.minMinor,
              currency: rate.currency,
              rateUnit: rate.unit,
            };
            const { id: offerId } = seededOffer;
            const offerProjectId = projectKey === null ? null : projectIds[projectKey];
            await tx.insert(offers).values({
              ...seededOffer,
              applicationId,
              projectId: offerProjectId,
              status: accepted ? 'accepted' : 'sent',
              hoursPerWeek: 20,
              startsOn: isoDate(
                accepted
                  ? new Date(sentAt.getTime() + 14 * DAY_MS)
                  : daysAgo(-OPEN_OFFER_STARTS_IN_DAYS),
              ),
              message: 'We would like to bring you onto the project at the rate below.',
              sentAt,
              expiresAt: new Date(sentAt.getTime() + offerDays * DAY_MS),
              respondedAt,
              createdBy: byOps.actorUserId,
              createdAt: sentAt,
            });
            update.statusChangedAt = sentAt;
            const offerEventId = await recordEvent(tx, {
              ...byOps,
              occurredAt: sentAt,
              type: 'offer.sent',
              subjectType: 'offer',
              subjectId: offerId,
              payload: { applicationId, projectId: offerProjectId },
            });
            await tx.insert(notifications).values([
              {
                recipientUserId: expertId,
                eventId: offerEventId,
                type: 'offer.sent',
                channel: 'in_app',
                status: 'sent',
                title: 'You have an offer',
                body: `${jobSeeds[expert.job].title}: review and respond within ${offerDays} days.`,
                data: { offerId, applicationId },
                sentAt,
                readAt: accepted ? new Date(sentAt.getTime() + 2 * HOUR_MS) : null,
                createdAt: sentAt,
              },
              {
                recipientUserId: expertId,
                eventId: offerEventId,
                type: 'offer.sent',
                channel: 'email',
                status: 'sent',
                title: 'You have an offer from Aptura',
                body: `${jobSeeds[expert.job].title}: review and respond within ${offerDays} days.`,
                data: { offerId, applicationId },
                attempts: 1,
                sentAt,
                createdAt: sentAt,
              },
            ]);
            if (respondedAt) {
              update.statusChangedAt = respondedAt;
              await recordEvent(tx, {
                ...actor,
                occurredAt: respondedAt,
                type: 'offer.accepted',
                subjectType: 'offer',
                subjectId: offerId,
                payload: { applicationId },
              });
            }
          }
        }

        if (stepIsDone) {
          const at = clock.tick();
          stepRow.status = 'passed';
          stepRow.statusChangedAt = at;
          stepRow.startedAt = new Date(at.getTime() - HOUR_MS);
          stepRow.completedAt = at;
          let stepScore: number | null = null;
          let sourceAttemptId: string | null = null;
          if (isAssessmentKind(step.kind)) {
            stepScore = assessmentScore;
            stepRow.score = stepScore;
            stepRow.reviewedBy = byOps.actorUserId;
            stepRow.reviewedAt = at;
          }
          await tx.insert(applicationSteps).values(stepRow);

          if (step.kind === 'cv') {
            update.cvFileId = await addCv(tx, { expertId, expert, at, slot: index });
          } else if (step.kind === 'details') {
            await tx
              .update(expertProfiles)
              .set({
                legalName: expert.fullName,
                phone: expert.phone,
                countryCode: expert.countryCode,
                timezone: expert.timezone,
                hourlyRateMinor: expert.hourlyRateMinor,
                rateCurrency: 'USD',
                weeklyHoursAvailable: 20,
                detailsCompletedAt: at,
              })
              .where(eq(expertProfiles.userId, expertId));
          } else if (isAssessmentKind(step.kind)) {
            sourceAttemptId = newId();
            await tx.insert(assessmentAttempts).values({
              id: sourceAttemptId,
              expertId,
              assessmentId: must(step.assessmentId ?? undefined, 'assessment id'),
              assessmentVersionId: must(versionId ?? undefined, 'version id'),
              applicationStepId: stepRow.id,
              applicationId,
              attemptNumber: 1,
              status: 'graded',
              startedAt: stepRow.startedAt,
              submittedAt: at,
              gradedAt: at,
              autoScore: stepScore,
              finalScore: stepScore,
              passed: true,
              responses: { seeded: true },
              grading: { summary: 'Seeded result.' },
              reviewedBy: byOps.actorUserId,
              reviewedAt: at,
              createdAt: stepRow.startedAt,
            });
            await tx
              .update(applicationSteps)
              .set({ resultAttemptId: sourceAttemptId })
              .where(eq(applicationSteps.id, must(stepRow.id, 'step id')));
          } else if (step.kind === 'identity') {
            await tx.insert(identityVerifications).values({
              expertId,
              status: 'approved',
              provider: 'fake',
              providerReference: `seed-${expertId}`,
              documentType: 'passport',
              documentCountry: expert.countryCode,
              resultSummary: { document: 'pass', faceMatch: 'pass' },
              completedAt: at,
              expiresAt: new Date(at.getTime() + 730 * DAY_MS),
              createdAt: stepRow.startedAt,
            });
          } else if (step.kind === 'contract') {
            await addSignedMsa(tx, {
              expertId,
              expert,
              applicationId,
              offer: seededOffer,
              templateId: msaTemplateId,
              templateVersionId: msaVersionId,
              at,
            });
          }

          await tx.insert(expertStepResults).values({
            expertId,
            kind: step.kind,
            assessmentId: step.assessmentId,
            status: 'passed',
            score: stepScore,
            decidedAt: at,
            expiresAt: isAssessmentKind(step.kind) ? new Date(at.getTime() + 365 * DAY_MS) : null,
            sourceAttemptId,
            sourceApplicationId: applicationId,
            createdAt: at,
          });
          await recordEvent(tx, {
            ...system,
            occurredAt: at,
            type: 'step.completed',
            subjectType: 'application_step',
            subjectId: must(stepRow.id, 'step id'),
            payload: {
              ...completion,
              attemptId: sourceAttemptId,
              endReason: sourceAttemptId === null ? null : 'handed_in',
              passed: true,
              score: stepScore,
              cause: sourceAttemptId === null ? 'proof' : 'decision',
            },
          });
          continue;
        }

        if (blocked) {
          await tx.insert(applicationSteps).values(stepRow);
          continue;
        }

        // The first step that is not done is where the application currently sits.
        blocked = true;
        let state: ApplicationStepState = 'available';
        // It became available when the application last moved.
        stepRow.statusChangedAt = update.statusChangedAt ?? createdAt;
        if (expert.status === 'in_assessment' && isAssessmentKind(step.kind)) {
          const at = clock.tick();
          state = 'in_progress';
          stepRow.startedAt = at;
          stepRow.statusChangedAt = at;
          update.statusChangedAt = at;
          const handedIn = expert.awaitingReview === true;
          if (handedIn) stepRow.submittedAt = clock.tick();
          await tx.insert(applicationSteps).values({ ...stepRow, status: state });
          await tx.insert(assessmentAttempts).values({
            expertId,
            assessmentId: must(step.assessmentId ?? undefined, 'assessment id'),
            assessmentVersionId: must(versionId ?? undefined, 'version id'),
            applicationStepId: stepRow.id,
            applicationId,
            attemptNumber: 1,
            status: handedIn ? 'submitted' : 'in_progress',
            startedAt: at,
            dueAt: new Date(at.getTime() + 45 * 60 * 1000),
            submittedAt: stepRow.submittedAt ?? null,
            autoScore: handedIn ? 68 : null,
            responses: handedIn ? { seeded: true } : {},
            createdAt: at,
          });
          await recordEvent(tx, {
            ...actor,
            occurredAt: at,
            type: 'step.started',
            subjectType: 'application_step',
            subjectId: must(stepRow.id, 'step id'),
            payload: { applicationId, kind: step.kind },
          });
          continue;
        }
        if (expert.status === 'declined' && isAssessmentKind(step.kind)) {
          const at = clock.tick();
          state = 'failed';
          stepRow.statusChangedAt = at;
          stepRow.startedAt = new Date(at.getTime() - HOUR_MS);
          stepRow.completedAt = at;
          stepRow.score = 41;
          await tx.insert(applicationSteps).values({ ...stepRow, status: state });
          const sourceAttemptId = newId();
          await tx.insert(assessmentAttempts).values({
            id: sourceAttemptId,
            expertId,
            assessmentId: must(step.assessmentId ?? undefined, 'assessment id'),
            assessmentVersionId: must(versionId ?? undefined, 'version id'),
            applicationStepId: stepRow.id,
            applicationId,
            attemptNumber: 1,
            status: 'graded',
            startedAt: stepRow.startedAt,
            submittedAt: at,
            gradedAt: at,
            autoScore: 41,
            finalScore: 41,
            passed: false,
            responses: { seeded: true },
            grading: { summary: 'Seeded result.' },
            createdAt: stepRow.startedAt,
          });
          await tx
            .update(applicationSteps)
            .set({ resultAttemptId: sourceAttemptId })
            .where(eq(applicationSteps.id, must(stepRow.id, 'step id')));
          await tx.insert(expertStepResults).values({
            expertId,
            kind: step.kind,
            assessmentId: step.assessmentId,
            status: 'failed',
            score: 41,
            decidedAt: at,
            sourceAttemptId,
            sourceApplicationId: applicationId,
            createdAt: at,
          });
          await recordEvent(tx, {
            ...system,
            occurredAt: at,
            type: 'step.completed',
            subjectType: 'application_step',
            subjectId: must(stepRow.id, 'step id'),
            payload: {
              ...completion,
              attemptId: sourceAttemptId,
              endReason: 'handed_in',
              passed: false,
              score: 41,
              cause: 'decision',
            },
          });
          continue;
        }
        await tx.insert(applicationSteps).values({ ...stepRow, status: state });
      }

      // --- Outcome of the application --------------------------------------
      if (expert.status === 'declined') {
        const at = clock.tick();
        update.decidedAt = at;
        update.decidedBy = byOps.actorUserId;
        update.declineReason = 'Did not reach the pass mark on the fundamentals quiz.';
        update.statusChangedAt = at;
        const eventId = await recordEvent(tx, {
          ...byOps,
          occurredAt: at,
          type: 'application.declined',
          subjectType: 'application',
          subjectId: applicationId,
          payload: { from: 'in_assessment', to: 'declined', cause: 'ops_decision' },
        });
        await tx.insert(notifications).values({
          recipientUserId: expertId,
          eventId,
          type: 'application.declined',
          channel: 'email',
          status: 'sent',
          title: 'An update on your application',
          body: 'Thank you for applying. We are not moving forward this time.',
          data: { applicationId },
          attempts: 1,
          sentAt: at,
          createdAt: at,
        });
      }
      if (expert.status === 'withdrawn') {
        const at = clock.tick();
        update.withdrawnAt = at;
        update.statusChangedAt = at;
        await recordEvent(tx, {
          ...actor,
          occurredAt: at,
          type: 'application.withdrawn',
          subjectType: 'application',
          subjectId: applicationId,
          payload: { from: 'submitted', to: 'withdrawn' },
        });
      }
      if (reached(REACHED_READY)) {
        const at = clock.tick();
        update.statusChangedAt = at;
        await recordEvent(tx, {
          ...system,
          occurredAt: at,
          type: 'application.onboarded',
          subjectType: 'application',
          subjectId: applicationId,
          payload: { from: 'onboarding', to: 'ready' },
        });
      }
      if (expert.status === 'staffed') {
        const projectKey = must(jobSeeds[expert.job].project ?? undefined, 'project for staffing');
        const at = clock.tick();
        const assignmentId = newId();
        await tx.insert(projectAssignments).values({
          id: assignmentId,
          projectId: projectIds[projectKey],
          expertId,
          applicationId,
          offerId: must(seededOffer ?? undefined, 'offer for staffing').id,
          status: 'active',
          roleTitle: jobSeeds[expert.job].title,
          assignedBy: byOps.actorUserId,
          assignedAt: at,
          createdAt: at,
        });
        update.statusChangedAt = at;
        await recordEvent(tx, {
          ...byOps,
          occurredAt: at,
          type: 'project_assignment.created',
          subjectType: 'project_assignment',
          subjectId: assignmentId,
          payload: { applicationId, projectId: projectIds[projectKey] },
        });
      }

      await tx
        .update(applications)
        .set({ ...update, status: expert.status })
        .where(eq(applications.id, applicationId));
    }

    const idOf = (email: string): string => must(expertIds.get(email), `expert ${email}`);

    // --- A returning expert: one-click re-apply with every step carried over --
    const jonas = idOf('jonas.weber@example.com');
    applicationCount += await addCarriedOverApplication(tx, {
      expertId: jonas,
      jobId: jobIds.talentPool,
      steps: stepsByJob.talentPool,
      at: daysAgo(2),
    });

    // --- A past stint: staffed, then removed when the work ended -------------
    const ines = idOf('ines.castillo@example.com');
    const pastAssignmentId = newId();
    await tx.insert(projectAssignments).values({
      id: pastAssignmentId,
      projectId: projectIds.models,
      expertId: ines,
      status: 'removed',
      roleTitle: 'Financial model auditor (pilot)',
      assignedBy: marcus,
      assignedAt: daysAgo(19),
      endedAt: daysAgo(5),
      removalReason: 'project_ended',
      removalNote: 'Pilot batch finished; eligible for the next wave.',
      removedBy: marcus,
      createdAt: daysAgo(19),
    });
    await recordEvent(tx, {
      actorUserId: marcus,
      expertId: ines,
      occurredAt: daysAgo(19),
      type: 'project_assignment.created',
      subjectType: 'project_assignment',
      subjectId: pastAssignmentId,
      payload: { projectId: projectIds.models },
    });
    await recordEvent(tx, {
      actorUserId: marcus,
      expertId: ines,
      occurredAt: daysAgo(5),
      type: 'project_assignment.removed',
      subjectType: 'project_assignment',
      subjectId: pastAssignmentId,
      payload: { projectId: projectIds.models, reason: 'project_ended' },
    });

    // --- Notes -------------------------------------------------------------
    const noteSeeds = [
      {
        expertId: jonas,
        authorUserId: olivia,
        projectId: projectIds.trials,
        body: 'Client asked for Jonas by name after the first batch. Keep on this project.',
        createdAt: daysAgo(7),
      },
      {
        expertId: ines,
        authorUserId: marcus,
        projectId: projectIds.models,
        body: 'Strong on the pilot. Prefers mornings CET. Good fit for the contracts project too.',
        createdAt: daysAgo(5),
      },
      {
        expertId: idOf('farid.haddad@example.com'),
        authorUserId: olivia,
        projectId: null,
        body: 'Declined on the quiz. May re-apply after the 72 hour cooldown.',
        createdAt: daysAgo(16),
      },
    ];
    for (const note of noteSeeds) {
      const id = newId();
      await tx.insert(notes).values({ id, ...note });
      await recordEvent(tx, {
        actorUserId: note.authorUserId,
        expertId: note.expertId,
        occurredAt: note.createdAt,
        type: 'note.created',
        subjectType: 'note',
        subjectId: id,
        payload: {},
      });
    }

    // --- Integrity: the declined expert came back under an alias -------------
    const alias = idOf('farid.haddad+apply@example.com');
    const original = idOf('farid.haddad@example.com');
    for (const kind of ['duplicate_email', 'duplicate_phone'] as const) {
      const id = newId();
      await tx.insert(integritySignals).values({
        id,
        expertId: alias,
        kind,
        severity: 'high',
        relatedExpertId: original,
        evidence:
          kind === 'duplicate_email'
            ? { match: 'email_normalized' }
            : { match: 'phone_normalized' },
        detectedAt: daysAgo(4),
        createdAt: daysAgo(4),
      });
      await recordEvent(tx, {
        actorUserId: null,
        expertId: alias,
        occurredAt: daysAgo(4),
        type: 'integrity_signal.raised',
        subjectType: 'integrity_signal',
        subjectId: id,
        payload: { kind },
      });
    }

    return {
      seeded: true,
      opsUsers: OPS.length,
      experts: EXPERTS.length,
      projects: Object.keys(projectIds).length,
      jobs: Object.keys(jobIds).length,
      assessments: assessmentSeeds.length,
      contractTemplates: 1,
      applications: applicationCount,
    };
  });
}

function isoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

interface EventInput {
  occurredAt: Date;
  /** Null means the system did it. */
  actorUserId: string | null;
  /** The expert whose record the event belongs on, if any. */
  expertId?: string;
  type: string;
  subjectType: string;
  subjectId: string;
  payload: Record<string, unknown>;
}

/** The actor's role follows from who it is: nobody, the expert, or otherwise ops staff. */
async function recordEvent(tx: Tx, input: EventInput): Promise<string> {
  const id = newId();
  const actorRole =
    input.actorUserId === null ? 'system' : input.actorUserId === input.expertId ? 'expert' : 'ops';
  await tx.insert(events).values({
    id,
    occurredAt: input.occurredAt,
    actorUserId: input.actorUserId,
    actorRole,
    type: input.type,
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    expertId: input.expertId ?? null,
    payload: input.payload,
  });
  return id;
}

function seedCvBytes(expert: ExpertSeed): Uint8Array {
  return new TextEncoder().encode(
    [
      expert.fullName,
      expert.headline,
      `${expert.yearsExperience} years of experience`,
      `Skills: ${expert.skills.join(', ')}`,
      `Domains: ${expert.domains.join(', ')}`,
    ].join('\n'),
  );
}

/** Actual synthetic CV contents for the reset materializer, including interrupted runs. */
export async function getDemoCvContents(db: Db): Promise<
  readonly {
    fileId: string;
    bytes: Uint8Array;
    contentType: 'text/plain';
  }[]
> {
  const rows = await db
    .select({ fileId: files.id, storageKey: files.storageKey, email: users.email })
    .from(files)
    .innerJoin(users, eq(users.id, files.ownerUserId))
    .where(
      and(
        eq(files.kind, 'cv'),
        like(files.storageKey, 'cv/demo/reset-%'),
        isNull(files.deletedAt),
        isNull(users.anonymizedAt),
      ),
    );
  const demos = new Map(EXPERTS.map((expert, slot) => [expert.email, { expert, slot }]));
  return rows.flatMap(({ fileId, storageKey, email }) => {
    const demo = demos.get(email);
    return demo === undefined || storageKey !== demoCvKey(demo.slot)
      ? []
      : [{ fileId, bytes: seedCvBytes(demo.expert), contentType: 'text/plain' as const }];
  });
}

const demoContractKey = (expertId: string, contractId: string) =>
  `contracts/${expertId}/${contractId}.pdf`;

const sha256Of = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/**
 * Makes each seeded contract's PDF again, only from its own saved data. Stops
 * if one doesn't match its saved size and hash. Skips erased experts, and
 * contracts and files that can't be opened any more.
 */
export async function getDemoContractPdfs(
  db: Db,
): Promise<readonly { storageKey: string; bytes: Uint8Array }[]> {
  const rows = await db
    .select({
      contractId: contracts.id,
      expertId: contracts.expertId,
      mergeData: contracts.mergeData,
      signedSha256: contracts.signedSha256,
      body: contractTemplateVersions.body,
      storageKey: files.storageKey,
      sizeBytes: files.sizeBytes,
      sha256: files.sha256,
    })
    .from(contracts)
    .innerJoin(files, eq(files.id, contracts.signedFileId))
    .innerJoin(users, eq(users.id, contracts.expertId))
    .innerJoin(
      contractTemplateVersions,
      eq(contractTemplateVersions.id, contracts.templateVersionId),
    )
    .where(
      and(
        eq(contracts.status, 'signed'),
        eq(contracts.esignProvider, 'fake'),
        eq(contracts.esignReference, sql`'seed-' || ${contracts.id}::text`),
        isNull(contracts.holdReleasedAt),
        isNull(files.deletedAt),
        isNull(users.anonymizedAt),
      ),
    )
    .orderBy(contracts.id);
  return rows.map((row) => {
    const bytes = renderSeedContractPdf(fillSeedContract(row.body, row.mergeData));
    const sha256 = sha256Of(bytes);
    if (
      row.storageKey !== demoContractKey(row.expertId, row.contractId) ||
      row.sizeBytes !== bytes.byteLength ||
      row.sha256 !== sha256 ||
      row.signedSha256 !== sha256
    ) {
      throw new Error('A demo contract does not match its saved PDF');
    }
    return { storageKey: row.storageKey, bytes };
  });
}

function demoCvKey(slot: number): string {
  return `cv/demo/reset-${slot}.txt`;
}

async function addCv(
  tx: Tx,
  input: { expertId: string; expert: ExpertSeed; at: Date; slot: number },
): Promise<string> {
  const { expertId, expert, at, slot } = input;
  const fileId = newId();

  await tx.insert(files).values({
    id: fileId,
    ownerUserId: expertId,
    kind: 'cv',
    storageKey: demoCvKey(slot),
    contentType: 'text/plain',
    sizeBytes: seedCvBytes(expert).byteLength,
    originalFilename: `${expert.fullName.replaceAll(' ', '_')}_CV.txt`,
    createdAt: at,
  });
  await tx
    .update(expertProfiles)
    .set({
      cvFileId: fileId,
      headline: expert.headline,
      summary: `${expert.headline}. ${expert.yearsExperience} years of experience.`,
      skills: expert.skills,
      domains: expert.domains,
      yearsExperience: expert.yearsExperience,
      parsedCv: {
        headline: expert.headline,
        experience: [
          {
            title: expert.headline,
            years: expert.yearsExperience,
          },
        ],
        skills: expert.skills,
      },
      parsedCvAt: at,
    })
    .where(eq(expertProfiles.userId, expertId));
  return fileId;
}

async function addSignedMsa(
  tx: Tx,
  input: {
    expertId: string;
    expert: ExpertSeed;
    applicationId: string;
    offer: SeedOffer | null;
    templateId: string;
    templateVersionId: string;
    at: Date;
  },
): Promise<void> {
  const { expertId, expert, applicationId, offer, templateId, templateVersionId, at } = input;
  const pay = seedContractPay(offer);
  const fileId = newId();
  const contractId = newId();
  const mergeFields = {
    legal_name: expert.fullName,
    country: expert.countryCode,
    effective_date: isoDate(at),
    signer_name: expert.fullName,
    ...pay.mergeData,
  };
  const [template] = await tx
    .select({ body: contractTemplateVersions.body })
    .from(contractTemplateVersions)
    .where(eq(contractTemplateVersions.id, templateVersionId));
  // A signed contract's hash can't change, so it must be right from the start.
  // Local setup makes this same file again and saves it after the seed commits.
  const pdf = renderSeedContractPdf(
    fillSeedContract(must(template?.body, 'contract template'), mergeFields),
  );
  const sha256 = sha256Of(pdf);
  await tx.insert(files).values({
    id: fileId,
    ownerUserId: expertId,
    kind: 'contract',
    storageKey: demoContractKey(expertId, contractId),
    contentType: 'application/pdf',
    sizeBytes: pdf.byteLength,
    sha256,
    originalFilename: 'Master_Services_Agreement.pdf',
    uploadedAt: at,
    createdAt: at,
  });
  const sentAt = new Date(at.getTime() - 2 * HOUR_MS).toISOString();
  const mergeData = JSON.stringify(mergeFields);
  // Let the hold migration own the release timestamp for newly signed contracts.
  await tx.execute(sql`
    INSERT INTO public.contracts (
      id, expert_id, template_id, template_version_id, application_id, offer_id, status,
      merge_data, esign_provider, esign_reference, sent_at, signed_at, signer_name, signed_file_id,
      signed_sha256, created_at
    ) VALUES (
      ${contractId}, ${expertId}, ${templateId}, ${templateVersionId}, ${applicationId}, ${pay.offerId},
      'signed', ${mergeData}::jsonb, 'fake', ${`seed-${contractId}`}, ${sentAt}::timestamptz,
      ${at.toISOString()}::timestamptz, ${expert.fullName}, ${fileId}, ${sha256},
      ${sentAt}::timestamptz
    )
  `);
}

/**
 * A second application by an expert who already passed every step elsewhere:
 * each step is created as passed and marked carried over.
 */
async function addCarriedOverApplication(
  tx: Tx,
  input: {
    expertId: string;
    jobId: string;
    steps: { id: string; kind: StepKind; assessmentId: string | null }[];
    at: Date;
  },
): Promise<number> {
  const { expertId, jobId, steps, at } = input;
  const [profile] = await tx
    .select({ cvFileId: expertProfiles.cvFileId })
    .from(expertProfiles)
    .where(eq(expertProfiles.userId, expertId));
  const applicationId = newId();
  const current = await assessmentResults.getCurrent(tx, { expertIds: [expertId], asOf: at });
  await tx.insert(applications).values({
    id: applicationId,
    expertId,
    jobId,
    status: 'submitted',
    statusChangedAt: at,
    submittedAt: at,
    cvFileId: profile?.cvFileId,
    createdAt: at,
  });
  await tx.insert(applicationSteps).values(
    steps.map((step) => {
      const result =
        step.assessmentId === null
          ? null
          : must(
              current.find(
                (row) =>
                  row.assessmentId === step.assessmentId &&
                  row.kind === step.kind &&
                  row.status === 'passed',
              ),
              'current carried assessment pass',
            );
      return {
        applicationId,
        jobId,
        jobStepId: step.id,
        status: 'passed' as const,
        statusChangedAt: at,
        carriedOver: true,
        resultAttemptId: result?.source.kind === 'attempt' ? result.source.id : null,
        resultBaselineId: result?.source.kind === 'baseline' ? result.source.id : null,
        score: result?.score ?? null,
        completedAt: at,
        createdAt: at,
      };
    }),
  );
  await recordEvent(tx, {
    actorUserId: expertId,
    expertId,
    occurredAt: at,
    type: 'application.submitted',
    subjectType: 'application',
    subjectId: applicationId,
    payload: {
      jobId,
      fileId: must(profile?.cvFileId ?? undefined, 'submitted CV'),
      revision: 1,
      oneClick: true,
    },
  });
  return 1;
}
