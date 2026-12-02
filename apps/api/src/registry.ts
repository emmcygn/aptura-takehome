import { checkedCoreEvents } from './core/events/foundation-checks.js';
import type { EventDefinition } from './core/registry/define-events.js';
import type { JobDefinition } from './core/registry/define-jobs.js';
import { mergeUnique } from './core/registry/merge.js';
import { events as applicationsEvents } from './modules/applications/events.js';
import { jobs as applicationsJobs } from './modules/applications/jobs.js';
import { events as assessmentsEvents } from './modules/assessments/events.js';
import { jobs as assessmentsJobs } from './modules/assessments/jobs.js';
import { events as expertsEvents } from './modules/experts/events.js';
import { jobs as expertsJobs } from './modules/experts/jobs.js';
import { events as integrityEvents } from './modules/integrity/events.js';
import { jobs as integrityJobs } from './modules/integrity/jobs.js';
import { events as jobsEvents } from './modules/jobs/events.js';
import { jobs as jobsJobs } from './modules/jobs/jobs.js';
import { events as matchingEvents } from './modules/matching/events.js';
import { jobs as matchingJobs } from './modules/matching/jobs.js';
import { events as notificationsEvents } from './modules/notifications/events.js';
import { jobs as notificationsJobs } from './modules/notifications/jobs.js';
import { events as onboardingEvents } from './modules/onboarding/events.js';
import { jobs as onboardingJobs } from './modules/onboarding/jobs.js';
import { events as outreachEvents } from './modules/outreach/events.js';
import { jobs as outreachJobs } from './modules/outreach/jobs.js';
import { events as payoutsEvents } from './modules/payouts/events.js';
import { jobs as payoutsJobs } from './modules/payouts/jobs.js';
import { events as profilesEvents } from './modules/profiles/events.js';
import { jobs as profilesJobs } from './modules/profiles/jobs.js';
import { events as projectsEvents } from './modules/projects/events.js';
import { jobs as projectsJobs } from './modules/projects/jobs.js';
import { events as qualityEvents } from './modules/quality/events.js';
import { jobs as qualityJobs } from './modules/quality/jobs.js';
import { events as searchEvents } from './modules/search/events.js';
import { jobs as searchJobs } from './modules/search/jobs.js';
import { events as staffingEvents } from './modules/staffing/events.js';
import { jobs as staffingJobs } from './modules/staffing/jobs.js';

/*
 * Every event type and background job in the system. Each module declares its
 * own in its `events.ts` and `jobs.ts`; all of them are already listed here.
 */

const eventParts = [
  checkedCoreEvents,
  applicationsEvents,
  assessmentsEvents,
  expertsEvents,
  integrityEvents,
  jobsEvents,
  matchingEvents,
  notificationsEvents,
  onboardingEvents,
  outreachEvents,
  payoutsEvents,
  profilesEvents,
  projectsEvents,
  qualityEvents,
  searchEvents,
  staffingEvents,
] as const;

export const moduleJobs = {
  applications: applicationsJobs,
  assessments: assessmentsJobs,
  experts: expertsJobs,
  integrity: integrityJobs,
  jobs: jobsJobs,
  matching: matchingJobs,
  notifications: notificationsJobs,
  onboarding: onboardingJobs,
  outreach: outreachJobs,
  payouts: payoutsJobs,
  profiles: profilesJobs,
  projects: projectsJobs,
  quality: qualityJobs,
  search: searchJobs,
  staffing: staffingJobs,
} as const;

type Intersect<Union> = (Union extends unknown ? (part: Union) => void : never) extends (
  all: infer All,
) => void
  ? All
  : never;

export type EventDefinitions = Intersect<(typeof eventParts)[number]>;
export type JobDefinitions = Intersect<(typeof moduleJobs)[keyof typeof moduleJobs]>;

export const eventRegistry: ReadonlyMap<string, EventDefinition> = mergeUnique<EventDefinition>(
  'event type',
  [...eventParts],
);

for (const definition of eventRegistry.values()) {
  if (definition.check === undefined) throw new Error('registered event has no subject check');
}

export const jobRegistry: ReadonlyMap<string, JobDefinition> = mergeUnique<JobDefinition>('job', [
  ...Object.values(moduleJobs),
]);
