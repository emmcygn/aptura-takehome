import { createHash } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import { and, eq, inArray, isNull, like, sql } from 'drizzle-orm';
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
  agreementAddenda,
  applicationSteps,
  applications,
  assessmentAttempts,
  assessmentVersions,
  assessments,
  contractTemplateVersions,
  contractTemplates,
  contracts,
  events,
  expertAvailability,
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
  projectAssignmentTerms,
  projectAssignments,
  projectConsents,
  projects,
  users,
} from './schema/index.js';
import { seedContractPay, type SeedOffer } from './seed-contract-pay.js';
import { fillSeedContract, renderSeedContractPdf } from './seed-contract-pdf.js';
import { FINAL_DEMO_RECORDS, seedFinalDemo } from './seed-final-demo.js';
export { seedFinalDemo };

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
  /** Weekly availability shown on the expert profile. Defaults to 20. */
  weeklyHours?: number | null;
  /** Assessment score for completed seeded assessments. */
  score?: number;
  /** A removed assignment on the financial models project. */
  pastStint?: { outcome: 'project_ended' | 'performance' };
  /** An optional final line in the synthetic CV. */
  cvNote?: string;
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
  {
    fullName: 'Liora Venn',
    email: 'liora.venn@example.com',
    phone: '+1 202 555 0201',
    countryCode: 'US',
    timezone: 'America/New_York',
    headline: 'Oncology protocol reviewer and trial scientist',
    skills: ['clinical trials', 'protocol review', 'clinical research'],
    domains: ['healthcare', 'oncology'],
    yearsExperience: 13,
    hourlyRateMinor: 15500,
    status: 'ready',
    job: 'clinical',
    signedUpDaysAgo: 5,
    weeklyHours: 40,
    score: 97,
    cvNote: 'Recent work includes clinical trials and protocol review for oncology studies.',
  },
  {
    fullName: 'Niko Arlen',
    email: 'niko.arlen@example.com',
    phone: '+1 202 555 0202',
    countryCode: 'US',
    timezone: 'America/Chicago',
    headline: 'Clinical research coordinator focused on protocol quality',
    skills: ['clinical research', 'protocol review', 'site monitoring'],
    domains: ['healthcare'],
    yearsExperience: 7,
    hourlyRateMinor: 9800,
    status: 'ready',
    job: 'clinical',
    signedUpDaysAgo: 7,
    weeklyHours: 15,
    score: 84,
  },
  {
    fullName: 'Tamsin Vale',
    email: 'tamsin.vale@example.com',
    phone: '+44 7700 555 203',
    countryCode: 'GB',
    timezone: 'Europe/London',
    headline: 'Lead reviewer for complex oncology study protocols',
    skills: ['clinical trials', 'protocol review', 'oncology'],
    domains: ['healthcare', 'oncology'],
    yearsExperience: 15,
    hourlyRateMinor: 17000,
    status: 'ready',
    job: 'clinicalLead',
    signedUpDaysAgo: 9,
    weeklyHours: 0,
    score: 90,
    cvNote: 'Led clinical trials and protocol review work across oncology programmes.',
  },
  {
    fullName: 'Rowan Mire',
    email: 'rowan.mire@example.com',
    phone: '+353 85 555 0204',
    countryCode: 'IE',
    timezone: 'Europe/Dublin',
    headline: 'Clinical operations specialist for multicentre studies',
    skills: ['clinical trial management', 'site monitoring', 'project management'],
    domains: ['healthcare', 'pharmaceuticals'],
    yearsExperience: 8,
    hourlyRateMinor: 10500,
    status: 'submitted',
    job: 'clinical',
    signedUpDaysAgo: 10,
    weeklyHours: 20,
    score: 75,
  },
  {
    fullName: 'Esme Calder',
    email: 'esme.calder@example.com',
    phone: '+44 7700 555 205',
    countryCode: 'GB',
    timezone: 'Europe/London',
    headline: 'Biostatistician for cardiovascular outcome studies',
    skills: ['biostatistics', 'survival analysis', 'r'],
    domains: ['healthcare', 'cardiology'],
    yearsExperience: 10,
    hourlyRateMinor: 12500,
    status: 'in_assessment',
    job: 'clinical',
    signedUpDaysAgo: 11,
    weeklyHours: 10,
    score: 82,
  },
  {
    fullName: 'Dario Quin',
    email: 'dario.quin@example.com',
    phone: '+34 610 555 206',
    countryCode: 'ES',
    timezone: 'Europe/Madrid',
    headline: 'Clinical site monitor for late-stage trials',
    skills: ['clinical trials', 'site monitoring', 'clinical data management'],
    domains: ['healthcare', 'infectious disease'],
    yearsExperience: 9,
    hourlyRateMinor: 11200,
    status: 'passed',
    job: 'clinical',
    signedUpDaysAgo: 13,
    weeklyHours: null,
    score: 88,
  },
  {
    fullName: 'Selah North',
    email: 'selah.north@example.com',
    phone: '+1 416 555 0207',
    countryCode: 'CA',
    timezone: 'America/Toronto',
    headline: 'Drug safety analyst in post-market surveillance',
    skills: ['pharmacovigilance', 'pharmacology', 'regulatory affairs'],
    domains: ['pharmaceuticals', 'healthcare'],
    yearsExperience: 6,
    hourlyRateMinor: 8800,
    status: 'declined',
    job: 'clinical',
    signedUpDaysAgo: 14,
    weeklyHours: 5,
    score: 71,
  },
  {
    fullName: 'Milo Fen',
    email: 'milo.fen@example.com',
    phone: '+61 490 555 208',
    countryCode: 'AU',
    timezone: 'Australia/Sydney',
    headline: 'Patient recruitment and trial delivery coordinator',
    skills: ['patient recruitment', 'clinical trial management', 'stakeholder management'],
    domains: ['healthcare', 'public health'],
    yearsExperience: 7,
    hourlyRateMinor: 9200,
    status: 'withdrawn',
    job: 'clinical',
    signedUpDaysAgo: 16,
    weeklyHours: 30,
    score: 79,
  },
  {
    fullName: 'Anya Sol',
    email: 'anya.sol@example.com',
    phone: '+1 617 555 0209',
    countryCode: 'US',
    timezone: 'America/New_York',
    headline: 'Medical writer for oncology submissions',
    skills: ['medical writing', 'regulatory writing', 'protocol review'],
    domains: ['healthcare', 'oncology'],
    yearsExperience: 11,
    hourlyRateMinor: 13200,
    status: 'submitted',
    job: 'clinical',
    signedUpDaysAgo: 17,
    weeklyHours: 20,
    score: 93,
  },
  {
    fullName: 'Cato Wynn',
    email: 'cato.wynn@example.com',
    phone: '+1 206 555 0210',
    countryCode: 'US',
    timezone: 'America/Los_Angeles',
    headline: 'Clinical data manager and SAS programmer',
    skills: ['clinical data management', 'sas', 'data analysis'],
    domains: ['healthcare', 'medical devices'],
    yearsExperience: 8,
    hourlyRateMinor: 10800,
    status: 'in_assessment',
    job: 'clinical',
    signedUpDaysAgo: 19,
    awaitingReview: true,
    weeklyHours: 15,
    score: 76,
  },
  {
    fullName: 'Bria Lorne',
    email: 'bria.lorne@example.com',
    phone: '+44 7700 555 211',
    countryCode: 'GB',
    timezone: 'Europe/London',
    headline: 'Senior oncology evidence and protocol specialist',
    skills: ['protocol review', 'oncology', 'clinical research'],
    domains: ['healthcare', 'oncology'],
    yearsExperience: 14,
    hourlyRateMinor: 16200,
    status: 'passed',
    job: 'clinicalLead',
    signedUpDaysAgo: 21,
    weeklyHours: 40,
    score: 86,
  },
  {
    fullName: 'Oren Pike',
    email: 'oren.pike@example.com',
    phone: '+1 604 555 0212',
    countryCode: 'CA',
    timezone: 'America/Vancouver',
    headline: 'Epidemiologist studying population health programmes',
    skills: ['epidemiology', 'statistical analysis', 'stata'],
    domains: ['public health', 'healthcare'],
    yearsExperience: 12,
    hourlyRateMinor: 11800,
    status: 'withdrawn',
    job: 'clinical',
    signedUpDaysAgo: 22,
    weeklyHours: null,
    score: 70,
  },
  {
    fullName: 'Zella March',
    email: 'zella.march@example.com',
    phone: '+1 312 555 0213',
    countryCode: 'US',
    timezone: 'America/Chicago',
    headline: 'Pharmacokinetics analyst for early development',
    skills: ['pharmacology', 'pharmacokinetics', 'data analysis'],
    domains: ['pharmaceuticals', 'biotechnology'],
    yearsExperience: 8,
    hourlyRateMinor: 11400,
    status: 'declined',
    job: 'clinical',
    signedUpDaysAgo: 23,
    weeklyHours: 10,
    score: 81,
  },
  {
    fullName: 'Ivo Dalen',
    email: 'ivo.dalen@example.com',
    phone: '+31 6 5550 0214',
    countryCode: 'NL',
    timezone: 'Europe/Amsterdam',
    headline: 'Clinical research reviewer for device studies',
    skills: ['clinical research', 'protocol review'],
    domains: ['healthcare', 'medical devices'],
    yearsExperience: 9,
    hourlyRateMinor: 12100,
    status: 'submitted',
    job: 'clinical',
    signedUpDaysAgo: 24,
    weeklyHours: 5,
    score: 89,
  },
  {
    fullName: 'Nara Bell',
    email: 'nara.bell@example.com',
    phone: '+64 21 555 0215',
    countryCode: 'NZ',
    timezone: 'Pacific/Auckland',
    headline: 'Junior oncology research coordinator',
    skills: ['clinical research', 'medical writing'],
    domains: ['healthcare', 'oncology'],
    yearsExperience: 3,
    hourlyRateMinor: 7200,
    status: 'draft',
    job: 'clinical',
    signedUpDaysAgo: 25,
    weeklyHours: 20,
    score: 74,
  },
  {
    fullName: 'Soren Quill',
    email: 'soren.quill@example.com',
    phone: '+45 20 55 02 16',
    countryCode: 'DK',
    timezone: 'Europe/Copenhagen',
    headline: 'Valuation specialist for investment models',
    skills: ['financial modelling', 'valuation', 'discounted cash flow'],
    domains: ['finance', 'private equity'],
    yearsExperience: 12,
    hourlyRateMinor: 15800,
    status: 'ready',
    job: 'financial',
    signedUpDaysAgo: 26,
    weeklyHours: 30,
    score: 96,
    pastStint: { outcome: 'project_ended' },
    cvNote: 'Built financial modelling and valuation reviews using discounted cash flow.',
  },
  {
    fullName: 'Priya Noll',
    email: 'priya.noll@example.com',
    phone: '+1 646 555 0217',
    countryCode: 'US',
    timezone: 'America/New_York',
    headline: 'Financial analyst specialising in valuation review',
    skills: ['valuation', 'financial analysis', 'excel'],
    domains: ['finance', 'banking'],
    yearsExperience: 8,
    hourlyRateMinor: 11700,
    status: 'ready',
    job: 'financial',
    signedUpDaysAgo: 27,
    weeklyHours: 10,
    score: 83,
    pastStint: { outcome: 'performance' },
  },
  {
    fullName: 'Ewan Cress',
    email: 'ewan.cress@example.com',
    phone: '+44 7700 555 218',
    countryCode: 'GB',
    timezone: 'Europe/London',
    headline: 'Model auditor for leveraged acquisitions',
    skills: ['financial modelling', 'lbo modelling', 'audit'],
    domains: ['finance', 'private equity'],
    yearsExperience: 10,
    hourlyRateMinor: 14600,
    status: 'passed',
    job: 'financial',
    signedUpDaysAgo: 28,
    weeklyHours: 20,
    score: 91,
    pastStint: { outcome: 'project_ended' },
  },
  {
    fullName: 'Mara Voss',
    email: 'mara.voss@example.com',
    phone: '+49 151 555 0219',
    countryCode: 'DE',
    timezone: 'Europe/Berlin',
    headline: 'Equity research analyst covering industrial firms',
    skills: ['equity research', 'financial analysis', 'valuation'],
    domains: ['finance', 'equities'],
    yearsExperience: 9,
    hourlyRateMinor: 12600,
    status: 'submitted',
    job: 'financial',
    signedUpDaysAgo: 29,
    weeklyHours: 15,
    score: 85,
  },
  {
    fullName: 'Tobin Hale',
    email: 'tobin.hale@example.com',
    phone: '+1 212 555 0220',
    countryCode: 'US',
    timezone: 'America/New_York',
    headline: 'Credit portfolio modeller for commercial banks',
    skills: ['credit risk', 'financial modelling', 'python'],
    domains: ['finance', 'banking'],
    yearsExperience: 11,
    hourlyRateMinor: 13700,
    status: 'in_assessment',
    job: 'financial',
    signedUpDaysAgo: 30,
    weeklyHours: 40,
    score: 72,
  },
  {
    fullName: 'Leonie Fisk',
    email: 'leonie.fisk@example.com',
    phone: '+33 6 55 50 22 21',
    countryCode: 'FR',
    timezone: 'Europe/Paris',
    headline: 'Infrastructure valuation and reporting analyst',
    skills: ['valuation', 'financial reporting', 'excel'],
    domains: ['finance', 'asset management'],
    yearsExperience: 8,
    hourlyRateMinor: 11900,
    status: 'passed',
    job: 'financial',
    signedUpDaysAgo: 31,
    weeklyHours: 5,
    score: 78,
  },
  {
    fullName: 'Arlo Penn',
    email: 'arlo.penn@example.com',
    phone: '+1 647 555 0222',
    countryCode: 'CA',
    timezone: 'America/Toronto',
    headline: 'Market risk reporting associate',
    skills: ['market risk', 'risk management', 'data analysis'],
    domains: ['finance', 'banking'],
    yearsExperience: 5,
    hourlyRateMinor: 8300,
    status: 'declined',
    job: 'financial',
    signedUpDaysAgo: 32,
    weeklyHours: 10,
    score: 73,
  },
  {
    fullName: 'Zuri Kade',
    email: 'zuri.kade@example.com',
    phone: '+27 71 555 0223',
    countryCode: 'ZA',
    timezone: 'Africa/Johannesburg',
    headline: 'Management accountant and model reviewer',
    skills: ['management accounting', 'financial analysis', 'excel'],
    domains: ['finance', 'professional services'],
    yearsExperience: 9,
    hourlyRateMinor: 9700,
    status: 'withdrawn',
    job: 'financial',
    signedUpDaysAgo: 33,
    weeklyHours: null,
    score: 80,
  },
  {
    fullName: 'Noemi Rusk',
    email: 'noemi.rusk@example.com',
    phone: '+39 347 555 0224',
    countryCode: 'IT',
    timezone: 'Europe/Rome',
    headline: 'Cash flow modeller for growth companies',
    skills: ['discounted cash flow', 'financial modelling', 'business analysis'],
    domains: ['finance', 'venture capital'],
    yearsExperience: 7,
    hourlyRateMinor: 10900,
    status: 'submitted',
    job: 'financial',
    signedUpDaysAgo: 34,
    weeklyHours: 20,
    score: 87,
  },
  {
    fullName: 'Pavel Dorn',
    email: 'pavel.dorn@example.com',
    phone: '+420 601 555 225',
    countryCode: 'CZ',
    timezone: 'Europe/Prague',
    headline: 'Fixed-income and derivatives model analyst',
    skills: ['derivatives', 'financial modelling', 'python'],
    domains: ['finance', 'fixed income'],
    yearsExperience: 10,
    hourlyRateMinor: 13100,
    status: 'in_assessment',
    job: 'financial',
    signedUpDaysAgo: 35,
    awaitingReview: true,
    weeklyHours: 30,
    score: 92,
  },
  {
    fullName: 'Yara Flint',
    email: 'yara.flint@example.com',
    phone: '+971 50 555 0226',
    countryCode: 'AE',
    timezone: 'Asia/Dubai',
    headline: 'Investment banking model quality reviewer',
    skills: ['financial modelling', 'm&a', 'due diligence'],
    domains: ['finance', 'investment banking'],
    yearsExperience: 13,
    hourlyRateMinor: 15100,
    status: 'passed',
    job: 'financial',
    signedUpDaysAgo: 36,
    weeklyHours: 15,
    score: 95,
  },
  {
    fullName: 'Kian Moss',
    email: 'kian.moss@example.com',
    phone: '+353 86 555 0227',
    countryCode: 'IE',
    timezone: 'Europe/Dublin',
    headline: 'Insurance risk and actuarial analyst',
    skills: ['actuarial', 'risk management', 'statistical analysis'],
    domains: ['finance', 'insurance'],
    yearsExperience: 8,
    hourlyRateMinor: 11600,
    status: 'withdrawn',
    job: 'financial',
    signedUpDaysAgo: 37,
    weeklyHours: 20,
    score: 76,
  },
  {
    fullName: 'Elva Shore',
    email: 'elva.shore@example.com',
    phone: '+1 415 555 0228',
    countryCode: 'US',
    timezone: 'America/Los_Angeles',
    headline: 'Portfolio analytics and reporting consultant',
    skills: ['portfolio management', 'financial reporting', 'data visualisation'],
    domains: ['finance', 'asset management'],
    yearsExperience: 9,
    hourlyRateMinor: 12800,
    status: 'submitted',
    job: 'financial',
    signedUpDaysAgo: 38,
    weeklyHours: 10,
    score: 88,
  },
  {
    fullName: 'Rafi Bloom',
    email: 'rafi.bloom@example.com',
    phone: '+972 52 555 0229',
    countryCode: 'IL',
    timezone: 'Asia/Jerusalem',
    headline: 'Internal audit and controls analyst',
    skills: ['internal audit', 'accounting', 'regulatory compliance'],
    domains: ['finance', 'banking'],
    yearsExperience: 7,
    hourlyRateMinor: 9900,
    status: 'declined',
    job: 'financial',
    signedUpDaysAgo: 39,
    weeklyHours: 5,
    score: 70,
  },
  {
    fullName: 'Mirela Stone',
    email: 'mirela.stone@example.com',
    phone: '+40 721 555 230',
    countryCode: 'RO',
    timezone: 'Europe/Bucharest',
    headline: 'Commercial contracts lawyer and annotation lead',
    skills: ['contract review', 'contract drafting', 'legal research'],
    domains: ['legal', 'corporate law'],
    yearsExperience: 12,
    hourlyRateMinor: 14200,
    status: 'ready',
    job: 'talentPool',
    signedUpDaysAgo: 41,
    weeklyHours: 20,
    score: 94,
    cvNote: 'Reviewed and drafted commercial contracts for corporate law teams.',
  },
  {
    fullName: 'Cassian Roe',
    email: 'cassian.roe@example.com',
    phone: '+44 7700 555 231',
    countryCode: 'GB',
    timezone: 'Europe/London',
    headline: 'Corporate counsel for transaction documents',
    skills: ['contract review', 'due diligence', 'legal drafting'],
    domains: ['legal', 'corporate law'],
    yearsExperience: 10,
    hourlyRateMinor: 13600,
    status: 'passed',
    job: 'legal',
    signedUpDaysAgo: 42,
    weeklyHours: 15,
    score: 82,
  },
  {
    fullName: 'Fenna Lake',
    email: 'fenna.lake@example.com',
    phone: '+31 6 5550 0232',
    countryCode: 'NL',
    timezone: 'Europe/Amsterdam',
    headline: 'Privacy contract analyst for technology vendors',
    skills: ['contract review', 'privacy', 'gdpr'],
    domains: ['legal', 'technology'],
    yearsExperience: 8,
    hourlyRateMinor: 12100,
    status: 'submitted',
    job: 'legal',
    signedUpDaysAgo: 43,
    weeklyHours: 30,
    score: 86,
  },
  {
    fullName: 'Jory Ash',
    email: 'jory.ash@example.com',
    phone: '+1 503 555 0233',
    countryCode: 'US',
    timezone: 'America/Los_Angeles',
    headline: 'Employment agreements and policy reviewer',
    skills: ['contract review', 'legal research', 'regulatory compliance'],
    domains: ['legal', 'employment law'],
    yearsExperience: 7,
    hourlyRateMinor: 10600,
    status: 'in_assessment',
    job: 'legal',
    signedUpDaysAgo: 44,
    weeklyHours: 10,
    score: 79,
  },
  {
    fullName: 'Veda Cross',
    email: 'veda.cross@example.com',
    phone: '+1 613 555 0234',
    countryCode: 'CA',
    timezone: 'America/Toronto',
    headline: 'Legal researcher for commercial disputes',
    skills: ['legal research', 'litigation', 'qualitative research'],
    domains: ['legal', 'professional services'],
    yearsExperience: 6,
    hourlyRateMinor: 9400,
    status: 'declined',
    job: 'legal',
    signedUpDaysAgo: 46,
    weeklyHours: 5,
    score: 71,
  },
  {
    fullName: 'Lucan Grey',
    email: 'lucan.grey@example.com',
    phone: '+353 87 555 0235',
    countryCode: 'IE',
    timezone: 'Europe/Dublin',
    headline: 'Technology contracts and privacy consultant',
    skills: ['contract drafting', 'privacy', 'regulatory compliance'],
    domains: ['legal', 'technology'],
    yearsExperience: 9,
    hourlyRateMinor: 12400,
    status: 'withdrawn',
    job: 'talentPool',
    signedUpDaysAgo: 47,
    weeklyHours: null,
    score: 85,
  },
  {
    fullName: 'Sia Hart',
    email: 'sia.hart@example.com',
    phone: '+61 490 555 236',
    countryCode: 'AU',
    timezone: 'Australia/Sydney',
    headline: 'Commercial agreement reviewer for service firms',
    skills: ['contract review', 'legal drafting', 'stakeholder management'],
    domains: ['legal', 'professional services'],
    yearsExperience: 11,
    hourlyRateMinor: 13300,
    status: 'passed',
    job: 'legal',
    signedUpDaysAgo: 48,
    weeklyHours: 40,
    score: 77,
  },
  {
    fullName: 'Bram Cole',
    email: 'bram.cole@example.com',
    phone: '+32 470 555 237',
    countryCode: 'BE',
    timezone: 'Europe/Brussels',
    headline: 'Regulatory contracts analyst for financial services',
    skills: ['contract review', 'regulatory compliance', 'anti-money laundering'],
    domains: ['legal', 'financial regulation'],
    yearsExperience: 8,
    hourlyRateMinor: 11800,
    status: 'submitted',
    job: 'legal',
    signedUpDaysAgo: 49,
    weeklyHours: 20,
    score: 90,
  },
  {
    fullName: 'Elara Wren',
    email: 'elara.wren@example.com',
    phone: '+1 202 555 0238',
    countryCode: 'US',
    timezone: 'America/New_York',
    headline: 'Intellectual property agreement analyst',
    skills: ['contract drafting', 'legal research', 'due diligence'],
    domains: ['legal', 'intellectual property'],
    yearsExperience: 7,
    hourlyRateMinor: 11100,
    status: 'in_assessment',
    job: 'legal',
    signedUpDaysAgo: 50,
    awaitingReview: true,
    weeklyHours: 15,
    score: 74,
  },
  {
    fullName: 'Tavi Knox',
    email: 'tavi.knox@example.com',
    phone: '+64 21 555 0239',
    countryCode: 'NZ',
    timezone: 'Pacific/Auckland',
    headline: 'Contract annotation quality specialist',
    skills: ['contract review', 'legal drafting', 'project management'],
    domains: ['legal', 'corporate law'],
    yearsExperience: 10,
    hourlyRateMinor: 12900,
    status: 'passed',
    job: 'legal',
    signedUpDaysAgo: 51,
    weeklyHours: 30,
    score: 89,
  },
  {
    fullName: 'Mina Faye',
    email: 'mina.faye@example.com',
    phone: '+1 305 555 0240',
    countryCode: 'US',
    timezone: 'America/New_York',
    headline: 'Bilingual legal document reviewer',
    skills: ['contract review', 'legal research', 'qualitative research'],
    domains: ['legal', 'corporate law'],
    yearsExperience: 6,
    hourlyRateMinor: 9600,
    status: 'withdrawn',
    job: 'legal',
    signedUpDaysAgo: 52,
    weeklyHours: 10,
    score: 80,
  },
  {
    fullName: 'Ronan Blue',
    email: 'ronan.blue@example.com',
    phone: '+44 7700 555 241',
    countryCode: 'GB',
    timezone: 'Europe/London',
    headline: 'Data protection and vendor contract adviser',
    skills: ['privacy', 'gdpr', 'contract drafting'],
    domains: ['legal', 'technology'],
    yearsExperience: 9,
    hourlyRateMinor: 12700,
    status: 'submitted',
    job: 'legal',
    signedUpDaysAgo: 53,
    weeklyHours: 5,
    score: 92,
  },
  {
    fullName: 'Cleo Ward',
    email: 'cleo.ward@example.com',
    phone: '+1 778 555 0242',
    countryCode: 'CA',
    timezone: 'America/Vancouver',
    headline: 'Employment policy and contract researcher',
    skills: ['legal research', 'contract review', 'regulatory compliance'],
    domains: ['legal', 'employment law'],
    yearsExperience: 5,
    hourlyRateMinor: 8700,
    status: 'declined',
    job: 'legal',
    signedUpDaysAgo: 54,
    weeklyHours: 20,
    score: 72,
  },
  {
    fullName: 'Ari Sable',
    email: 'ari.sable@example.com',
    phone: '+1 404 555 0243',
    countryCode: 'US',
    timezone: 'America/New_York',
    headline: 'Junior commercial law researcher',
    skills: ['legal research', 'contract review'],
    domains: ['legal', 'corporate law'],
    yearsExperience: 3,
    hourlyRateMinor: 7400,
    status: 'draft',
    job: 'legal',
    signedUpDaysAgo: 55,
    weeklyHours: 20,
    score: 75,
  },
];

/** Emails of every seeded account, for docs and tests. */
export const SEED_EMAILS = {
  ops: OPS.map((user) => user.email),
  experts: EXPERTS.map((expert) => expert.email),
} as const;

/** Seeded project names, by key. The inserts below read them from here. */
const PROJECT_NAMES: Record<ProjectKey, string> = {
  trials: 'Oncology trial protocol review',
  models: 'Financial model evaluation',
  contracts: 'Commercial contract annotation',
};

/** Seeded job titles, by key. The inserts below read them from here. */
const JOB_TITLES: Record<JobKey, string> = {
  clinical: 'Clinical trial protocol reviewer',
  financial: 'Financial model auditor',
  legal: 'Commercial contract annotator',
  talentPool: 'Join the Aptura expert pool',
  clinicalLead: 'Lead protocol reviewer',
  evidenceReviewer: 'Oncology evidence reviewer',
};

/** Names of the projects and titles of the jobs the core seed creates, so cleanup tools can skip them. */
export const SEED_RECORDS = {
  projects: [...Object.values(PROJECT_NAMES), ...FINAL_DEMO_RECORDS.projects],
  jobs: [...Object.values(JOB_TITLES), ...FINAL_DEMO_RECORDS.jobs],
} as const;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** A clock that keeps one expert's signup and application milestones in order. */
function makeClock(start: Date, stepMinutes = 30) {
  let current = start.getTime();
  return {
    tick(): Date {
      current += stepMinutes * 60 * 1000;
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
/** A Ready expert's start date is at least this far ahead, so ops can still assign them. */
const READY_STARTS_IN_DAYS = 14;
/** As in the staffing module: an agreement to a project's terms lasts 30 days. */
const CONSENT_DAYS = 30;

const isAssessmentKind = (kind: StepKind): boolean =>
  kind === 'assessment' || kind === 'project_test';
const isOnboardingKind = (kind: StepKind): boolean => kind === 'identity' || kind === 'contract';

/**
 * Fill an empty database with a coherent demo story. Together with `seedFinalDemo`,
 * a reset creates two ops users, 59 experts, four projects, seven jobs (one evergreen),
 * three assessments and the MSA template.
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
      await seedFinalDemo(tx, { now, reset: false });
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
      /** Sized to the work: about 2.5 minutes per quiz question, longer for written answers. */
      timeLimitMinutes: number;
      content: Record<string, unknown>;
    }[] = [
      {
        kind: 'quiz',
        title: 'Clinical research fundamentals',
        description: 'Multiple-choice quiz on trial design and good clinical practice.',
        passScore: 70,
        maxAttempts: 2,
        // Two multiple-choice questions.
        timeLimitMinutes: 5,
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
        // One short written answer.
        timeLimitMinutes: 20,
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
        // Two spoken answers of about 3 minutes each.
        timeLimitMinutes: 6,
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
        timeLimitSeconds: item.timeLimitMinutes * 60,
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
        '# PRACTICE ONLY - Demo Master Services Agreement',
        '',
        'This is a non-binding demo document. It is not a real services agreement.',
        '',
        'This practice agreement is made on {{effective_date}} between Aptura Ltd (placeholder),',
        'company no. TBC ("Aptura"), and',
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
        name: PROJECT_NAMES.trials,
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
        name: PROJECT_NAMES.models,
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
        name: PROJECT_NAMES.contracts,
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
        title: JOB_TITLES.clinical,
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
        title: JOB_TITLES.financial,
        description: 'Find and document errors in valuation models.',
        status: 'draft',
        skills: ['financial modelling', 'valuation'],
        domains: ['finance'],
        rate: { minMinor: 8000, maxMinor: 12000, currency: 'GBP', unit: 'hour' },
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
        title: JOB_TITLES.legal,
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
        title: JOB_TITLES.talentPool,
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
        title: JOB_TITLES.clinicalLead,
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
        title: JOB_TITLES.evidenceReviewer,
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
      let acceptedOffer: AcceptedSeedOffer | null = null;
      const assessmentScore = expert.score ?? 74 + ((index * 7) % 22);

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
            // A Ready expert is waiting to be placed, so their start date is still ahead.
            const startsOn = isoDate(
              accepted
                ? new Date(
                    Math.max(
                      sentAt.getTime() + 14 * DAY_MS,
                      expert.status === 'ready' ? daysAgo(-READY_STARTS_IN_DAYS).getTime() : 0,
                    ),
                  )
                : daysAgo(-OPEN_OFFER_STARTS_IN_DAYS),
            );
            if (accepted && respondedAt !== null && offerProjectId !== null) {
              acceptedOffer = {
                ...seededOffer,
                projectId: offerProjectId,
                hoursPerWeek: 20,
                startsOn,
                respondedAt,
              };
            }
            await tx.insert(offers).values({
              ...seededOffer,
              applicationId,
              projectId: offerProjectId,
              status: accepted ? 'accepted' : 'sent',
              hoursPerWeek: 20,
              startsOn,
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
                weeklyHoursAvailable: expert.weeklyHours === undefined ? 20 : expert.weeklyHours,
                detailsCompletedAt: at,
              })
              .where(eq(expertProfiles.userId, expertId));
            await tx
              .insert(expertAvailability)
              .values({ expertId, ...seedAvailability(expert.fullName, index) })
              .onConflictDoNothing();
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
      // Accepting an offer for a project is agreeing to its terms (offers.respond
      // calls agreements.give). Seed that agreement too, or ops can't assign them.
      const consent =
        acceptedOffer === null
          ? null
          : await addSeedConsent(tx, {
              expertId,
              applicationId,
              offer: acceptedOffer,
              now,
              // A staffed expert's agreement was used when they were assigned.
              refresh: expert.status === 'ready',
            });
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
        const used = must(consent ?? undefined, 'agreement for staffing');
        // Assigning uses the agreement up and keeps its terms with the assignment.
        await tx
          .update(projectConsents)
          .set({ status: 'used', endedAt: at })
          .where(eq(projectConsents.id, used.id));
        await tx
          .insert(projectAssignmentTerms)
          .values({ assignmentId, consentId: used.id, ...used.terms, createdAt: at });
        await recordEvent(tx, {
          ...byOps,
          occurredAt: at,
          type: 'project_consent.used',
          subjectType: 'project_consent',
          subjectId: used.id,
          payload: { projectId: projectIds[projectKey] },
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

    for (const expert of EXPERTS.filter(({ pastStint }) => pastStint !== undefined)) {
      const expertId = idOf(expert.email);
      const outcome = must(expert.pastStint, 'past stint').outcome;
      const assignmentId = newId();
      await tx.insert(projectAssignments).values({
        id: assignmentId,
        projectId: projectIds.models,
        expertId,
        status: 'removed',
        roleTitle: 'Financial model auditor (review batch)',
        assignedBy: marcus,
        assignedAt: daysAgo(18),
        endedAt: daysAgo(4),
        removalReason: outcome,
        removalNote:
          outcome === 'project_ended'
            ? 'Review batch finished; eligible for future work.'
            : 'Removed after the review batch missed its quality target.',
        removedBy: marcus,
        createdAt: daysAgo(18),
      });
      await recordEvent(tx, {
        actorUserId: marcus,
        expertId,
        occurredAt: daysAgo(18),
        type: 'project_assignment.created',
        subjectType: 'project_assignment',
        subjectId: assignmentId,
        payload: { projectId: projectIds.models },
      });
      await recordEvent(tx, {
        actorUserId: marcus,
        expertId,
        occurredAt: daysAgo(4),
        type: 'project_assignment.removed',
        subjectType: 'project_assignment',
        subjectId: assignmentId,
        payload: { projectId: projectIds.models, reason: outcome },
      });
    }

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
        detectedAt: daysAgo(3),
        createdAt: daysAgo(3),
      });
      await recordEvent(tx, {
        actorUserId: null,
        expertId: alias,
        occurredAt: daysAgo(3),
        type: 'integrity_signal.raised',
        subjectType: 'integrity_signal',
        subjectId: id,
        payload: { kind },
      });
    }

    await seedFinalDemo(tx, { now, reset: false });
    // The final-build listing uses the current demo rate. Historical offers and contracts keep
    // the terms that were accepted at the time.
    await tx
      .update(jobs)
      .set({
        rateMinMinor: 7500,
        rateMaxMinor: 9000,
        rateCurrency: 'GBP',
        rateUnit: 'hour',
        expectedUnits: 14,
      })
      .where(eq(jobs.id, jobIds.financial));
    // A project cannot begin after its seeded work began. Some assignments are booked
    // before work starts, so prefer the offer's start date where one exists.
    await tx.execute(sql`
      UPDATE projects p
      SET starts_on = seeded.first_work_date
      FROM (
        SELECT pa.project_id,
          min(COALESCE(o.starts_on, pa.assigned_at::date)) AS first_work_date
        FROM project_assignments pa
        LEFT JOIN offers o ON o.id = pa.offer_id
        GROUP BY pa.project_id
      ) seeded
      WHERE p.id = seeded.project_id AND p.starts_on > seeded.first_work_date
    `);
    return {
      seeded: true,
      opsUsers: OPS.length,
      experts: EXPERTS.length + 4,
      projects: Object.keys(projectIds).length + 1,
      jobs: Object.keys(jobIds).length + 1,
      assessments: assessmentSeeds.length,
      contractTemplates: 1,
      applications: applicationCount + 8,
    };
  });
}

interface AcceptedSeedOffer extends SeedOffer {
  projectId: string;
  hoursPerWeek: number;
  startsOn: string;
  respondedAt: Date;
}

const seedUnitLabels = {
  hour: 'per hour',
  day: 'per day',
  task: 'per task',
  case: 'per case',
  fixed: 'fixed fee',
} as const;

const seedCalendarDate = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

/**
 * The expert's agreement to the project terms of the offer they accepted, as
 * `agreements.give` saves it: one active `project_consents` row and the exact
 * text in `agreement_addenda`, in the same shape the staffing module writes.
 * An agreement lasts 30 days, so a Ready expert's acceptance over two weeks
 * old is saved as reconfirmed a day ago (experts can reconfirm in the app).
 * Staffed experts' agreements are then marked used by their assignment.
 */
async function addSeedConsent(
  tx: Tx,
  input: {
    expertId: string;
    applicationId: string;
    offer: AcceptedSeedOffer;
    now: Date;
    refresh: boolean;
  },
): Promise<{
  id: string;
  terms: Pick<
    AcceptedSeedOffer,
    'rateMinor' | 'currency' | 'rateUnit' | 'hoursPerWeek' | 'startsOn'
  >;
}> {
  const { expertId, applicationId, offer, now } = input;
  // Leave at least two weeks of the 30 days, so the demo can still assign them.
  const freshest = new Date(now.getTime() - (CONSENT_DAYS - 16) * DAY_MS);
  const acceptedAt =
    input.refresh && offer.respondedAt < freshest
      ? new Date(now.getTime() - DAY_MS)
      : offer.respondedAt;
  const terms = {
    rateMinor: offer.rateMinor,
    currency: offer.currency,
    rateUnit: offer.rateUnit,
    hoursPerWeek: offer.hoursPerWeek,
    startsOn: offer.startsOn,
  };
  const [project] = await tx
    .select({ name: projects.name })
    .from(projects)
    .where(eq(projects.id, offer.projectId));
  // The same tests readRequiredProjectTests finds: the job's project tests.
  const tests = await tx
    .select({ id: assessments.id, title: assessments.title })
    .from(applications)
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .innerJoin(jobSteps, eq(jobSteps.jobId, jobs.id))
    .innerJoin(assessments, eq(assessments.id, jobSteps.assessmentId))
    .where(
      and(
        eq(applications.id, applicationId),
        eq(jobs.projectId, offer.projectId),
        eq(jobSteps.kind, 'project_test'),
      ),
    );
  tests.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const amount = new Intl.NumberFormat('en-GB', {
    style: 'currency',
    currency: offer.currency,
    minimumFractionDigits: offer.rateMinor % 100 === 0 ? 0 : 2,
  }).format(offer.rateMinor / 100);
  const text = [
    `Project: ${must(project, 'project').name}`,
    `Pay: ${amount} ${seedUnitLabels[offer.rateUnit]} (${offer.currency})`,
    `Estimated hours per week: ${offer.hoursPerWeek}`,
    `Start date: ${seedCalendarDate.format(new Date(`${offer.startsOn}T00:00:00Z`))}`,
    ...(offer.rateUnit === 'task' || offer.rateUnit === 'case'
      ? ['A rate per task or case is not a promise of how much work there will be.']
      : []),
    tests.length === 0
      ? 'Required tests: None'
      : ['Required tests:', ...tests.map(({ title }) => `- ${title}`)].join('\n'),
  ].join('\n');
  const id = newId();
  await tx.insert(projectConsents).values({
    ...terms,
    id,
    expertId,
    projectId: offer.projectId,
    offerId: offer.id,
    consentGeneration: 1,
    requirementsRevision: 1,
    acceptedAt,
    expiresAt: new Date(acceptedAt.getTime() + CONSENT_DAYS * DAY_MS),
    createdAt: acceptedAt,
  });
  await tx.insert(agreementAddenda).values({
    expertId,
    offerId: offer.id,
    consentId: id,
    projectId: offer.projectId,
    consentGeneration: 1,
    requirementsRevision: 1,
    testAssessmentIds: tests.map((test) => test.id),
    termsText: text,
    acceptedAt,
    createdAt: acceptedAt,
  });
  await recordEvent(tx, {
    actorUserId: expertId,
    expertId,
    occurredAt: acceptedAt,
    type: 'project_consent.given',
    subjectType: 'project_consent',
    subjectId: id,
    payload: {
      projectId: offer.projectId,
      source: 'offer',
      sourceId: offer.id,
      renewed: acceptedAt !== offer.respondedAt,
    },
  });
  return { id, terms };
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
      ...(expert.cvNote === undefined ? [] : [expert.cvNote]),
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

/*
 * Realistic availability for the named experts: most confirmed recently, some stale
 * (the home page asks "Is your availability still right?"), a few with an end date,
 * and one away on leave so ranking and Bring back show the "not available" rule.
 */
function seedAvailability(
  fullName: string,
  index: number,
): Omit<typeof expertAvailability.$inferInsert, 'expertId'> {
  const now = Date.now();
  const daysAgo = (days: number) => new Date(now - days * 86_400_000);
  const inDays = (days: number) => new Date(now + days * 86_400_000).toISOString().slice(0, 10);
  if (fullName === 'Keiko Tanaka') {
    return { unavailable: true, returnsOn: inDays(21), confirmedAt: daysAgo(3) };
  }
  switch (index % 5) {
    case 0:
      return { confirmedAt: daysAgo(4) };
    case 1:
      return { confirmedAt: daysAgo(45) };
    case 2:
      return { availableUntil: inDays(90), confirmedAt: daysAgo(12) };
    case 3:
      return { availableFrom: inDays(-30), confirmedAt: daysAgo(20) };
    default:
      return { confirmedAt: daysAgo(8) };
  }
}

/**
 * Writes the project-terms agreements a seeded database is missing. The seed
 * now saves one for every seeded expert who accepted an offer for a project
 * (see `addSeedConsent`), but a database seeded before that has none, and the
 * seed skips a seeded database, so those experts can't be assigned.
 *
 * Repeat-safe: it touches only seeded experts (`EXPERTS`), only accepted
 * offers with a project, and only offers with no agreement row at all; a
 * second run adds 0. Offers already used by an assignment are left alone.
 */
export async function backfillSeedAgreements(
  db: Db,
  options: { now?: Date } = {},
): Promise<{ added: number; experts: string[] }> {
  const now = options.now ?? new Date();
  const emails = EXPERTS.map((expert) => expert.email.toLowerCase());
  return db.transaction(
    async (tx) => {
      const missing = await tx
        .select({
          expertId: users.id,
          email: users.email,
          applicationId: offers.applicationId,
          id: offers.id,
          projectId: offers.projectId,
          rateMinor: offers.rateMinor,
          currency: offers.currency,
          rateUnit: offers.rateUnit,
          hoursPerWeek: offers.hoursPerWeek,
          startsOn: offers.startsOn,
          respondedAt: offers.respondedAt,
        })
        .from(offers)
        .innerJoin(applications, eq(applications.id, offers.applicationId))
        .innerJoin(users, eq(users.id, applications.expertId))
        .where(
          and(
            eq(offers.status, 'accepted'),
            sql`${offers.projectId} IS NOT NULL`,
            sql`${offers.respondedAt} IS NOT NULL`,
            inArray(sql`lower(${users.email})`, emails),
            sql`NOT EXISTS (SELECT 1 FROM ${projectConsents} WHERE ${projectConsents.offerId} = ${offers.id})`,
            sql`NOT EXISTS (SELECT 1 FROM ${projectAssignments} WHERE ${projectAssignments.offerId} = ${offers.id})`,
          ),
        )
        .orderBy(offers.id);
      for (const row of missing) {
        await addSeedConsent(tx, {
          expertId: row.expertId,
          applicationId: row.applicationId,
          offer: {
            id: row.id,
            rateMinor: row.rateMinor,
            currency: row.currency,
            rateUnit: row.rateUnit,
            projectId: must(row.projectId ?? undefined, 'offer project'),
            hoursPerWeek: row.hoursPerWeek ?? 20,
            startsOn: row.startsOn ?? now.toISOString().slice(0, 10),
            respondedAt: must(row.respondedAt ?? undefined, 'offer response'),
          },
          now,
          // Not assigned, so like a Ready expert: keep at least two weeks to assign them.
          refresh: true,
        });
      }
      return { added: missing.length, experts: [...new Set(missing.map((row) => row.email))] };
    },
    { isolationLevel: 'serializable' },
  );
}
