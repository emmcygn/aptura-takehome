import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createDb } from './client.js';
import { newId } from './ids.js';
import { makeApplication, makeJob, makeUser, rejectionOf, SQLSTATE } from './testing/fixtures.js';

const allowedJobUnits = ['hour', 'task', 'case'];
const offerUnits = ['hour', 'day', 'task', 'case', 'fixed'];
const unknownUnit = 'week';

const bounds = [
  { min: null, max: null },
  { min: 0, max: null },
  { min: null, max: 200 },
  { min: 100, max: 200 },
  { min: 100, max: 100 },
  { min: 200, max: 100 },
  { min: -1, max: null },
  { min: null, max: -1 },
];

const jobCases = bounds.flatMap(({ min, max }) =>
  [null, 'USD', 'usd'].flatMap((currency) =>
    [null, ...offerUnits, unknownUnit].map((unit) => ({ min, max, currency, unit })),
  ),
);

let db: ReturnType<typeof createDb>;
let opsId: string;

beforeAll(async () => {
  db = createDb(inject('databaseUrl'));
  opsId = (await makeUser(db, 'ops')).id;
});

afterAll(async () => {
  await db?.$client.end();
});

describe('listing pay', () => {
  it.each(jobCases)('checks min=$min max=$max currency=$currency unit=$unit', async (pay) => {
    const { min, max, currency, unit } = pay;
    const hasRate = min !== null || max !== null;
    // PostgreSQL checks CHECK constraints in name order when several fail.
    const failures = [
      currency === 'usd' && 'jobs_rate_currency_check',
      hasRate !== (currency !== null) && 'jobs_rate_pair_check',
      ((min !== null && min < 0) ||
        (max !== null && max < 0) ||
        (min !== null && max !== null && min > max)) &&
        'jobs_rate_range_check',
      unit !== null && !allowedJobUnits.includes(unit) && 'jobs_rate_unit_check',
      hasRate !== (unit !== null) && 'jobs_rate_unit_pair_check',
    ];
    const constraint = failures.find(Boolean);
    const insert = db.execute<typeof pay>(sql`
      INSERT INTO public.jobs
        (id, title, description, created_by, rate_min_minor, rate_max_minor, rate_currency, rate_unit)
      VALUES (${newId()}, 'Pay test', 'Pay test listing', ${opsId}, ${min}, ${max}, ${currency}, ${unit})
      RETURNING rate_min_minor AS min, rate_max_minor AS max, rate_currency AS currency, rate_unit AS unit
    `);

    if (constraint) {
      expect(await rejectionOf(insert)).toEqual({ code: SQLSTATE.checkViolation, constraint });
    } else {
      expect(await insert).toEqual([pay]);
    }
  });
});

describe('offer pay', () => {
  it.each([...offerUnits, unknownUnit])('checks unit %s', async (unit) => {
    const expert = await makeUser(db, 'expert');
    const job = await makeJob(db, opsId);
    const application = await makeApplication(db, expert.id, job.id);
    const insert = db.execute<{ unit: string }>(sql`
      INSERT INTO public.offers (id, application_id, rate_minor, currency, rate_unit, created_by)
      VALUES (${newId()}, ${application.id}, 100, 'USD', ${unit}, ${opsId})
      RETURNING rate_unit AS unit
    `);

    if (unit === unknownUnit) {
      expect(await rejectionOf(insert)).toEqual({
        code: SQLSTATE.checkViolation,
        constraint: 'offers_rate_unit_check',
      });
    } else {
      expect(await insert).toEqual([{ unit }]);
    }
  });
});
