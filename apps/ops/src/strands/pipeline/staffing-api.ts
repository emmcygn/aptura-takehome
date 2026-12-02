import { formatPay, type OfferPay } from '@aptura/ui';
import type { ApiScope } from '../../trpc';

/*
 * The only place this page calls the assignment routes. Replies are checked
 * against `assignment-schemas.ts` in the API. TEMPORARY: `Routes` stands in for
 * the real router types until those routes are connected.
 */

type Rpc = ApiScope['rpc'];
type Options = { signal: AbortSignal };
type Read = { query(input: unknown, options: Options): Promise<unknown> };
type Routes = {
  readyExperts: Read;
  preview: Read;
  assignments: Read;
  assign: { mutate(input: unknown, options: Options): Promise<unknown> };
};
const routes = (rpc: Rpc) => (rpc as unknown as { staffing: Routes }).staffing;

/** Stops waiting after this long. The server may still finish the work. */
const LIMIT_MS = 30_000;
const limited = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(LIMIT_MS)]);

export type Terms = OfferPay & { hoursPerWeek: number | null; startsOn: string | null };
export type Expected = { applicationId: string; consentId: string; terms: Terms };
export type Saved = {
  assignmentId: string;
  jobTitle: string | null;
  terms: Terms | null;
  /** Exact text to the microsecond. Never turn it into a Date for a cursor. */
  assignedAt: string | null;
};
export type Cursor = { assignedAt: string; id: string };

const REASONS = [
  'account_inactive',
  'pool_paused',
  'pool_blocked',
  'project_not_active',
  'no_ready_application',
  'selection_changed',
  'terms_unavailable',
  'result_updating',
  'hours_unavailable',
  'terms_changed',
  'project_full',
] as const;
const PROJECT_STATUSES = ['draft', 'active', 'paused', 'completed', 'archived'] as const;
const UNITS = ['hour', 'day', 'task', 'case', 'fixed'] as const;

export type Refusal =
  | { status: 'needs_consent' }
  | { status: 'needs_renewal'; steps: ('identity' | 'contract')[] }
  | { status: 'needs_test'; assessmentIds: string[] }
  | { status: 'not_eligible'; reason: (typeof REASONS)[number] };

function invalid(): never {
  throw new Error('The staffing reply is not valid');
}

/** Exactly these fields: no more, no fewer. */
function fields<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid();
  if (Object.keys(value).length !== keys.length) invalid();
  if (!keys.every((key) => Object.hasOwn(value, key))) invalid();
  return value as Record<K, unknown>;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : invalid());
const nullable = <T>(value: unknown, read: (value: unknown) => T): T | null =>
  value === null ? null : read(value);
function oneOf<const T extends string>(value: unknown, allowed: readonly T[]): T {
  return allowed.find((item) => item === value) ?? invalid();
}
function matching(value: unknown, pattern: RegExp): string {
  const found = text(value);
  return pattern.test(found) ? found : invalid();
}
const readId = (value: unknown) => matching(value, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
function readDay(value: unknown): string {
  const day = matching(value, /^\d{4}-\d\d-\d\d$/);
  const date = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day) ? day : invalid();
}
function readTime(value: unknown): string {
  const time = matching(value, /^(?!0000)\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
  return Number.isNaN(Date.parse(time)) ? invalid() : time;
}
function readInt(value: unknown, min: number, max: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : invalid();
}
function readList<T>(value: unknown, read: (value: unknown) => T): T[] {
  return Array.isArray(value) && value.length <= 25 ? value.map(read) : invalid();
}

function readTerms(value: unknown): Terms {
  const row = fields(value, ['rateMinor', 'currency', 'rateUnit', 'hoursPerWeek', 'startsOn']);
  const terms = {
    rateMinor: readInt(row.rateMinor, 0, 2_147_483_647),
    currency: matching(row.currency, /^[A-Z]{3}$/),
    rateUnit: oneOf(row.rateUnit, UNITS),
    hoursPerWeek: nullable(row.hoursPerWeek, (hours) => readInt(hours, 1, 168)),
    startsOn: nullable(row.startsOn, readDay),
  };
  formatPay(terms); // Throws if this pay can't be shown exactly.
  return terms;
}

const SAVED = ['assignmentId', 'jobTitle', 'terms', 'assignedAt'] as const;
function readSaved(row: Record<(typeof SAVED)[number], unknown>): Saved {
  return {
    assignmentId: readId(row.assignmentId),
    jobTitle: nullable(row.jobTitle, text),
    terms: nullable(row.terms, readTerms),
    assignedAt: nullable(row.assignedAt, readTime),
  };
}

const statusOf = (value: unknown): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, 'status') : undefined;

/** `extra` is `expertId` in an assign reply. */
function readRefusal(value: unknown, extra: readonly 'expertId'[] = []): Refusal {
  switch (statusOf(value)) {
    case 'needs_consent':
      fields(value, ['status', ...extra]);
      return { status: 'needs_consent' };
    case 'needs_renewal': {
      const row = fields(value, ['status', 'steps', ...extra]);
      const steps = readList(row.steps, (step) => oneOf(step, ['identity', 'contract']));
      if (!['identity', 'contract', 'identity,contract'].includes(steps.join())) invalid();
      return { status: 'needs_renewal', steps };
    }
    case 'needs_test': {
      const { assessmentIds } = fields(value, ['status', 'assessmentIds', ...extra]);
      const ids = Array.isArray(assessmentIds) ? assessmentIds.map(readId) : invalid();
      if (ids.length === 0 || new Set(ids).size !== ids.length) invalid();
      return { status: 'needs_test', assessmentIds: ids };
    }
    case 'not_eligible': {
      const row = fields(value, ['status', 'reason', ...extra]);
      return { status: 'not_eligible', reason: oneOf(row.reason, REASONS) };
    }
    default:
      return invalid();
  }
}

function readProject(value: unknown, projectId: string) {
  const project = fields(value, ['id', 'name']);
  if (readId(project.id) !== projectId) invalid();
  return { name: text(project.name) };
}

export async function readReadyExperts(
  rpc: Rpc,
  { projectId, cursor }: { projectId: string; cursor: string | null },
  signal: AbortSignal,
) {
  const reply = fields(
    await routes(rpc).readyExperts.query(cursor === null ? { projectId } : { projectId, cursor }, {
      signal: limited(signal),
    }),
    ['project', 'items', 'nextCursor'],
  );
  const project = fields(reply.project, ['id', 'name', 'status']);
  if (readId(project.id) !== projectId) invalid();
  return {
    project: { name: text(project.name), status: oneOf(project.status, PROJECT_STATUSES) },
    items: readList(reply.items, (item) => {
      const row = fields(item, ['expertId', 'fullName', 'jobTitle']);
      return {
        expertId: readId(row.expertId),
        fullName: text(row.fullName),
        jobTitle: text(row.jobTitle),
      };
    }),
    nextCursor: nullable(reply.nextCursor, readId),
  };
}

export async function readAssignments(
  rpc: Rpc,
  { projectId, cursor }: { projectId: string; cursor: Cursor | null },
  signal: AbortSignal,
) {
  const reply = fields(
    await routes(rpc).assignments.query(cursor === null ? { projectId } : { projectId, cursor }, {
      signal: limited(signal),
    }),
    ['project', 'items', 'nextCursor'],
  );
  readProject(reply.project, projectId);
  return {
    items: readList(reply.items, (item) => {
      const row = fields(item, [...SAVED, 'expertId', 'fullName']);
      return { ...readSaved(row), expertId: readId(row.expertId), fullName: text(row.fullName) };
    }),
    nextCursor: nullable(reply.nextCursor, (value): Cursor => {
      const row = fields(value, ['assignedAt', 'id']);
      return { assignedAt: readTime(row.assignedAt), id: readId(row.id) };
    }),
  };
}

export type PreviewResult =
  | { status: 'can_assign'; jobTitle: string; expected: Expected }
  | { status: 'saved'; assignment: Saved }
  | Refusal;

function readPreviewResult(value: unknown): PreviewResult {
  if (statusOf(value) === 'can_assign') {
    const row = fields(value, ['status', 'jobTitle', 'expected']);
    const expected = fields(row.expected, ['applicationId', 'consentId', 'terms']);
    return {
      status: 'can_assign',
      jobTitle: text(row.jobTitle),
      expected: {
        applicationId: readId(expected.applicationId),
        consentId: readId(expected.consentId),
        terms: readTerms(expected.terms),
      },
    };
  }
  if (statusOf(value) === 'saved') {
    const { assignment } = fields(value, ['status', 'assignment']);
    return { status: 'saved', assignment: readSaved(fields(assignment, SAVED)) };
  }
  return readRefusal(value);
}

/** An erased expert has no name. Only a saved assignment's ID can be shown. */
function checkErased(result: PreviewResult): void {
  if (result.status === 'saved') {
    const { jobTitle, terms, assignedAt } = result.assignment;
    if (jobTitle !== null || terms !== null || assignedAt !== null) invalid();
  } else if (result.status !== 'not_eligible' || result.reason !== 'account_inactive') {
    invalid();
  }
}

export async function readPreview(
  rpc: Rpc,
  { projectId, expertId }: { projectId: string; expertId: string },
  signal: AbortSignal,
) {
  const reply = fields(
    await routes(rpc).preview.query({ projectId, expertId }, { signal: limited(signal) }),
    ['project', 'person', 'result'],
  );
  const result = readPreviewResult(reply.result);
  const person = nullable(reply.person, (value) => {
    const row = fields(value, ['id', 'fullName']);
    if (readId(row.id) !== expertId) invalid();
    return { fullName: text(row.fullName) };
  });
  if (person === null) checkErased(result);
  return { project: readProject(reply.project, projectId), person, result };
}

/** Sends one request and never repeats it. Any error, even a bad reply, means "unclear". */
export async function assignExpert(
  rpc: Rpc,
  input: { projectId: string; expertId: string; expected: Expected },
): Promise<{ status: 'assigned' | 'already_assigned'; assignmentId: string } | Refusal> {
  const reply = await routes(rpc).assign.mutate(input, {
    signal: AbortSignal.timeout(LIMIT_MS),
  });
  const status = statusOf(reply);
  if (status === 'assigned' || status === 'already_assigned') {
    const row = fields(reply, ['expertId', 'status', 'assignmentId']);
    if (readId(row.expertId) !== input.expertId) invalid();
    return { status, assignmentId: readId(row.assignmentId) };
  }
  const refusal = readRefusal(reply, ['expertId']);
  if (readId(Reflect.get(reply as object, 'expertId')) !== input.expertId) invalid();
  return refusal;
}
