import { users } from '@aptura/db';
import { seed } from '@aptura/db/seed';
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDatabase } from '../../testing/database.js';
import { eligibleJobs } from '../../core/eligible-jobs.js';
import { readMyEarnings } from './earnings.js';
import { readMySetup } from './setup.js';

const database = useTestDatabase();
let theo: string;
let ines: string;

beforeAll(async () => {
  await seed(database.db, {
    password: 'final-demo-test-password',
    now: new Date('2026-12-04T12:00:00Z'),
  });
  const rows = await database.db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(sqlEmail());
  theo = rows.find((row) => row.email === 'theo.marsh@example.com')?.id ?? '';
  ines = rows.find((row) => row.email === 'ines.castillo@example.com')?.id ?? '';
  if (theo === '' || ines === '') throw new Error('final demo experts were not seeded');
});

function sqlEmail() {
  return eq(users.role, 'expert');
}

describe('final demo expert reads', () => {
  it('reports Ines paid earnings and the confirmed potential figures', async () => {
    const inesEarnings = await readMyEarnings(database.db, ines);
    const theoEarnings = await readMyEarnings(database.db, theo);
    expect(inesEarnings.earned).toEqual([{ currency: 'GBP', minor: 124_000 }]);
    expect(inesEarnings.potential).toEqual([{ currency: 'GBP', minor: 261_000 }]);
    expect(theoEarnings.earned).toEqual([]);
    expect(theoEarnings.potential).toEqual([{ currency: 'GBP', minor: 135_000 }]);
  });

  it('distinguishes Theo from returning, stale Ines', async () => {
    expect(await readMySetup(database.db, theo)).toMatchObject({
      returning: false,
      availability: { state: 'missing' },
      identity: { state: 'missing' },
      bank: { state: 'not_started' },
      details: { done: false },
      cv: { done: false },
    });
    expect(await readMySetup(database.db, ines)).toMatchObject({
      returning: true,
      availability: { state: 'stale' },
      identity: { state: 'expired' },
      bank: { state: 'ready' },
      terms: { state: 'signed' },
    });
  });

  it('puts invitations first, uses domain overlap and excludes applied jobs', async () => {
    const theoJobs = (await eligibleJobs(database.db, theo)).jobs;
    expect(theoJobs.map((job) => [job.title, job.tag])).toEqual([
      ['DCF model task author', 'invited'],
    ]);
    const inesJobs = (await eligibleJobs(database.db, ines)).jobs;
    expect(inesJobs[0]).toMatchObject({ title: 'DCF model task author', tag: 'invited' });
    expect(inesJobs).toContainEqual(
      expect.objectContaining({ title: 'Financial model auditor', tag: 'open' }),
    );
    expect(inesJobs.some((job) => job.title.includes('Oncology'))).toBe(false);
  });
});
