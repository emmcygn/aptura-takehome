import {
  applications,
  events,
  lockUserRows,
  newId,
  outboxMessages,
  type ApplicationStatus,
} from '@aptura/db';
import { APPLICATION_STATUSES } from '@aptura/db/enums';
import { asc, eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  makeApplication,
  makeJob,
  makeUser,
} from '../../../../../packages/db/src/testing/fixtures.js';
import type { LifecycleChange } from '../../contracts/application-lifecycle.js';
import { useTestDatabase } from '../../testing/database.js';
import { applicationLifecycle } from './lifecycle.js';

const database = useTestDatabase();

const CHANGES: Record<
  LifecycleChange['kind'],
  { from: ApplicationStatus; to: ApplicationStatus; event: string | null }
> = {
  offer_sent: { from: 'passed', to: 'offered', event: null },
  offer_accepted: { from: 'offered', to: 'onboarding', event: null },
  offer_declined: { from: 'offered', to: 'declined', event: 'application.declined' },
  staffed: { from: 'ready', to: 'staffed', event: 'application.staffed' },
  unstaffed: { from: 'staffed', to: 'ready', event: 'application.unstaffed' },
};
const KINDS = Object.keys(CHANGES) as LifecycleChange['kind'][];
const cases = KINDS.flatMap((kind) => APPLICATION_STATUSES.map((status) => ({ kind, status })));

it.each(cases)('$kind from $status', async ({ kind, status }) => {
  const { db } = database;
  const ops = await makeUser(db, 'ops');
  const expert = await makeUser(db, 'expert');
  const job = await makeJob(db, ops.id);
  const { id } = await makeApplication(db, expert.id, job.id);
  const now = new Date();
  await db
    .update(applications)
    .set({
      status,
      submittedAt: status === 'draft' ? null : now,
      decidedAt: status === 'declined' ? now : null,
      withdrawnAt: status === 'withdrawn' ? now : null,
    })
    .where(eq(applications.id, id));
  const snapshot = async () => ({
    application: await db.select().from(applications).where(eq(applications.id, id)),
    events: await db.select().from(events).where(eq(events.expertId, expert.id)),
    jobs: await db.select().from(outboxMessages).orderBy(asc(outboxMessages.id)),
  });
  const change = (): LifecycleChange => {
    if (kind === 'staffed' || kind === 'unstaffed') {
      return { kind, opsId: ops.id, assignmentId: newId() };
    }
    return { kind };
  };
  const run = () =>
    db.transaction(
      async (tx) => {
        await lockUserRows(tx, [expert.id], [], [ops.id]);
        await applicationLifecycle.lock(tx, expert.id, [id]);
        await applicationLifecycle.change(tx, { id, expertId: expert.id, status }, change());
      },
      { isolationLevel: 'read committed' },
    );

  const before = await snapshot();
  const expected = CHANGES[kind];
  if (status !== expected.from) {
    await expect(run()).rejects.toMatchObject({ code: 'CONFLICT', reason: 'stale_state' });
    expect(await snapshot()).toEqual(before);
    return;
  }
  await run();
  const after = await snapshot();
  expect(after.application).toMatchObject([{ status: expected.to }]);
  expect(after.events.map(({ type }) => type)).toEqual(
    expected.event === null ? [] : [expected.event],
  );
  // The caller's copy is now out of date, so a repeat changes nothing.
  await expect(run()).rejects.toMatchObject({ code: 'CONFLICT', reason: 'stale_state' });
  expect(await snapshot()).toEqual(after);
});
