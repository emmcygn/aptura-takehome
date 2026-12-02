import { formatPay, type OfferPay } from '@aptura/ui';
import type { ApiScope } from '../../trpc';

/*
 * The only place this app calls `staffing.myAssignments`. Replies are checked
 * against `assignment-schemas.ts` in the API. TEMPORARY: `Routes` stands in for
 * the real router type until that route is connected.
 */

type Rpc = ApiScope['rpc'];
type Routes = {
  myAssignments: { query(input: unknown, options: { signal: AbortSignal }): Promise<unknown> };
};

const LIMIT_MS = 30_000;

export type Terms = OfferPay & { hoursPerWeek: number | null; startsOn: string | null };
export type Cursor = { assignedAt: string; id: string };

const UNITS = ['hour', 'day', 'task', 'case', 'fixed'] as const;

function invalid(): never {
  throw new Error('The assignments reply is not valid');
}

/** Exactly these fields: no more, no fewer. So nothing only for ops can get in. */
function fields<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid();
  if (Object.keys(value).length !== keys.length) invalid();
  if (!keys.every((key) => Object.hasOwn(value, key))) invalid();
  return value as Record<K, unknown>;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : invalid());
const nullable = <T>(value: unknown, read: (value: unknown) => T): T | null =>
  value === null ? null : read(value);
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
/** Exact text to the microsecond. Never turn it into a Date for a cursor. */
function readTime(value: unknown): string {
  const time = matching(value, /^(?!0000)\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
  return Number.isNaN(Date.parse(time)) ? invalid() : time;
}
function readInt(value: unknown, min: number, max: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : invalid();
}

function readTerms(value: unknown): Terms {
  const row = fields(value, ['rateMinor', 'currency', 'rateUnit', 'hoursPerWeek', 'startsOn']);
  const terms = {
    rateMinor: readInt(row.rateMinor, 0, 2_147_483_647),
    currency: matching(row.currency, /^[A-Z]{3}$/),
    rateUnit: UNITS.find((unit) => unit === row.rateUnit) ?? invalid(),
    hoursPerWeek: nullable(row.hoursPerWeek, (hours) => readInt(hours, 1, 168)),
    startsOn: nullable(row.startsOn, readDay),
  };
  formatPay(terms); // Throws if this pay can't be shown exactly.
  return terms;
}

export async function readMyAssignments(rpc: Rpc, cursor: Cursor | null, signal: AbortSignal) {
  const { staffing } = rpc as unknown as { staffing: Routes };
  const reply = fields(
    await staffing.myAssignments.query(cursor === null ? {} : { cursor }, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(LIMIT_MS)]),
    }),
    ['items', 'nextCursor'],
  );
  if (!Array.isArray(reply.items) || reply.items.length > 25) invalid();
  return {
    items: reply.items.map((item: unknown) => {
      const row = fields(item, ['assignmentId', 'jobTitle', 'terms', 'assignedAt', 'projectName']);
      return {
        assignmentId: readId(row.assignmentId),
        projectName: text(row.projectName),
        jobTitle: nullable(row.jobTitle, text),
        terms: nullable(row.terms, readTerms),
        assignedAt: nullable(row.assignedAt, readTime),
      };
    }),
    nextCursor: nullable(reply.nextCursor, (value): Cursor => {
      const row = fields(value, ['assignedAt', 'id']);
      return { assignedAt: readTime(row.assignedAt), id: readId(row.id) };
    }),
  };
}
