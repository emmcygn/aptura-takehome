import { randomUUID } from 'node:crypto';
import {
  fakeProviderStates,
  jobDedupeKeys,
  outboxMessages,
  processedJobs,
  rateLimits,
  sessions,
} from '@aptura/db';
import { expect, it } from 'vitest';
import { insertUser, useTestDatabase } from '../testing/database.js';
import { cleanUp } from './cleanup.js';

const database = useTestDatabase();
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

it('deletes exactly what is past its retention, and never an unsent job', async () => {
  const { db } = database;
  const expert = await insertUser(db, 'expert');
  const hash = (char: string) => char.repeat(64);
  const job = { jobName: 'notification.dispatch', payload: {} };
  const sentRecently = randomUUID();
  const lost = randomUUID();
  const neverSent = randomUUID();
  await db.insert(outboxMessages).values([
    { ...job, id: randomUUID(), sentAt: daysAgo(31), completedAt: daysAgo(31) },
    { ...job, id: lost, sentAt: daysAgo(60) },
    { ...job, id: sentRecently, sentAt: daysAgo(29) },
    { ...job, id: neverSent, createdAt: daysAgo(400), nextAttemptAt: daysAgo(400) },
  ]);
  await db.insert(processedJobs).values([
    { effect: 'a.effect', jobId: 'old', processedAt: daysAgo(31) },
    { effect: 'a.effect', jobId: 'recent', processedAt: daysAgo(29) },
    // Old, but the job could still be sent again.
    { effect: 'a.effect', jobId: neverSent, processedAt: daysAgo(400) },
    { effect: 'a.effect', jobId: sentRecently, processedAt: daysAgo(400) },
  ]);
  await db.insert(jobDedupeKeys).values([
    { keyHash: hash('a'), expiresAt: daysAgo(1) },
    { keyHash: hash('b'), expiresAt: daysAgo(-1) },
  ]);
  await db.insert(rateLimits).values([
    { keyHash: hash('a'), hits: [daysAgo(1)], expiresAt: daysAgo(1) },
    { keyHash: hash('b'), hits: [daysAgo(0)], expiresAt: daysAgo(-1) },
  ]);
  const state = { expertId: expert.id, createdAt: daysAgo(91) };
  await db.insert(fakeProviderStates).values([
    { ...state, ref: 'old', value: {} },
    { ...state, ref: 'signed', value: { signedPdfKey: 'document/x.pdf' } },
    { ...state, ref: 'recent', value: {}, createdAt: daysAgo(89) },
  ]);
  await db.insert(sessions).values([
    { userId: expert.id, tokenHash: hash('a'), expiresAt: daysAgo(31) },
    { userId: expert.id, tokenHash: hash('b'), expiresAt: daysAgo(29) },
  ]);

  expect(await cleanUp(db)).toEqual({
    processed_jobs: 1,
    outbox_messages: 1,
    job_dedupe_keys: 1,
    rate_limits: 1,
    fake_provider_states: 1,
    sessions: 1,
  });
  expect(await cleanUp(db)).toEqual({});

  const outbox = await db.select({ id: outboxMessages.id }).from(outboxMessages);
  expect(outbox.map((row) => row.id).sort()).toEqual([neverSent, sentRecently, lost].sort());
  const processed = await db.select({ jobId: processedJobs.jobId }).from(processedJobs);
  expect(processed.map((row) => row.jobId).sort()).toEqual(
    ['recent', neverSent, sentRecently].sort(),
  );
});

it('works through more rows than fit in one batch, with two workers at once', async () => {
  const { db } = database;
  await db.insert(processedJobs).values(
    Array.from({ length: 2_500 }, (_, index) => ({
      effect: 'bulk.effect',
      jobId: `bulk-${index}`,
      processedAt: daysAgo(40),
    })),
  );

  const [first, second] = await Promise.all([cleanUp(db), cleanUp(db)]);
  const rest = await cleanUp(db);

  const total = [first, second, rest].reduce((sum, run) => sum + (run.processed_jobs ?? 0), 0);
  expect(total).toBe(2_500);
});
