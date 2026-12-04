import { jobs, type Tx } from '@aptura/db';
import { eq } from 'drizzle-orm';
import { jobPay, readListingDetails } from '../../core/pipeline/listing.js';
import {
  defineEvents,
  withEventChecks,
  type VerifiedEventSubject,
} from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';
import { samePay } from './pay.js';

const subjectType = 'job';

export const JOB_FIELDS = [
  'title',
  'description',
  'project',
  'skills',
  'domains',
  'requirements',
  'pay',
  'steps',
  'estimates',
  'expected_units',
] as const;
export type JobField = (typeof JOB_FIELDS)[number];

const definitions = defineEvents({
  'job.created': { subjectType, payload: { projectId: f.nullable(f.id()) } },
  'job.updated': {
    subjectType,
    payload: {
      changedFields: f.enumList(JOB_FIELDS),
      revision: f.number(),
      /** The whole pay after the edit. */
      pay: f.nullable(f.jobPay()),
    },
  },
  'job.published': {
    subjectType,
    payload: { reopened: f.boolean(), revision: f.number(), pay: f.nullable(f.jobPay()) },
  },
  'job.closed': { subjectType, payload: { cause: f.enum(['ops', 'project_ended']) } },
});

async function savedJob(tx: Tx, event: VerifiedEventSubject) {
  const [saved] = await tx.select().from(jobs).where(eq(jobs.id, event.subjectId));
  if (saved === undefined) return undefined;
  const { revision } = await readListingDetails(tx, saved.id);
  return { job: saved, revision, pay: jobPay(saved) };
}

const byOps = (event: VerifiedEventSubject) => event.actor?.role === 'ops';

/** Each event checks the saved job. Ops causes all of them, except a project ending. */
export const events = withEventChecks(definitions, {
  'job.created': async (tx, event, { projectId }) => {
    const saved = await savedJob(tx, event);
    return (
      byOps(event) &&
      saved !== undefined &&
      saved.job.projectId === projectId &&
      saved.job.createdBy === event.actor?.id &&
      saved.revision === 1
    );
  },
  'job.updated': async (tx, event, { revision, pay }) => {
    const saved = await savedJob(tx, event);
    return (
      byOps(event) &&
      saved !== undefined &&
      revision >= 2 &&
      saved.revision === revision &&
      samePay(saved.pay, pay)
    );
  },
  'job.published': async (tx, event, { revision, pay }) => {
    const saved = await savedJob(tx, event);
    return (
      byOps(event) &&
      saved !== undefined &&
      saved.job.status === 'published' &&
      saved.revision === revision &&
      samePay(saved.pay, pay)
    );
  },
  'job.closed': async (tx, event, { cause }) => {
    const saved = await savedJob(tx, event);
    return (
      saved?.job.status === 'closed' && (cause === 'ops' ? byOps(event) : event.actor === null)
    );
  },
});
