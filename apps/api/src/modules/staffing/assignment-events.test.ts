import {
  appendEventRow,
  applications,
  events as savedEvents,
  jobs,
  newId,
  notifications,
  offers,
  outboxMessages,
  processedJobs,
  projectAssignments,
  projectAssignmentTerms,
  projectConsents,
  projects,
  users,
  type Tx,
} from '@aptura/db';
import { seed } from '@aptura/db/seed';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { readEvent } from '../../core/events/read-event.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { InvalidPayloadError } from '../../core/registry/fields.js';
import { buildJobHandlers } from '../../job-handlers.js';
import { eventRegistry } from '../../registry.js';
import { createTestApp } from '../../testing/app.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { assignmentEvents } from './assignment-events.js';
import { events } from './events.js';

const type = 'project_assignment.created';
const database = useTestDatabase();
const at = new Date('2026-03-10T12:00:00Z');
const terms = {
  rateMinor: 12_500,
  currency: 'EUR',
  rateUnit: 'hour',
  hoursPerWeek: 10,
  startsOn: null,
} as const;

const ids = {
  ops: '',
  otherOps: '',
  expert: '',
  otherExpert: '',
  project: newId(),
  otherProject: newId(),
  job: newId(),
  otherJob: newId(),
  application: newId(),
  otherApplication: newId(),
  offer: newId(),
  otherOffer: newId(),
  consent: newId(),
  otherConsent: newId(),
  assignment: newId(),
};

/** Everything the action will have saved by the time it records this event. */
beforeAll(async () => {
  const { db } = database;
  ids.ops = (await insertUser(db, 'ops')).id;
  ids.otherOps = (await insertUser(db, 'ops')).id;
  ids.expert = (await insertUser(db, 'expert')).id;
  ids.otherExpert = (await insertUser(db, 'expert')).id;
  const project = { name: 'Test project', status: 'active', createdBy: ids.ops } as const;
  await db.insert(projects).values([
    { ...project, id: ids.project },
    { ...project, id: ids.otherProject },
  ]);
  const job = { title: 'Test job', description: 'Test description', createdBy: ids.ops };
  await db.insert(jobs).values([
    { ...job, id: ids.job, projectId: ids.project },
    { ...job, id: ids.otherJob, projectId: ids.project },
  ]);
  const application = {
    expertId: ids.expert,
    status: 'staffed',
    submittedAt: at,
    statusChangedAt: at,
  } as const;
  await db.insert(applications).values([
    { ...application, id: ids.application, jobId: ids.job },
    { ...application, id: ids.otherApplication, jobId: ids.otherJob },
  ]);
  const offer = {
    ...terms,
    projectId: ids.project,
    status: 'accepted',
    sentAt: at,
    respondedAt: at,
    createdBy: ids.ops,
  } as const;
  await db.insert(offers).values([
    { ...offer, id: ids.offer, applicationId: ids.application },
    { ...offer, id: ids.otherOffer, applicationId: ids.otherApplication },
  ]);
  const consent = {
    ...terms,
    expertId: ids.expert,
    projectId: ids.project,
    consentGeneration: 1,
    requirementsRevision: 1,
    status: 'used',
    acceptedAt: at,
    expiresAt: new Date('2026-04-10T12:00:00Z'),
    endedAt: at,
  } as const;
  await db.insert(projectConsents).values([
    { ...consent, id: ids.consent, offerId: ids.offer },
    { ...consent, id: ids.otherConsent, offerId: ids.otherOffer },
  ]);
  await db.insert(projectAssignments).values({
    id: ids.assignment,
    projectId: ids.project,
    expertId: ids.expert,
    applicationId: ids.application,
    offerId: ids.offer,
    assignedBy: ids.ops,
    assignedAt: at,
  });
  await db
    .insert(projectAssignmentTerms)
    .values({ ...terms, assignmentId: ids.assignment, consentId: ids.consent });
});

class Undo extends Error {}

/** Runs in a transaction that is always undone, so every test starts from the same rows. */
async function undone<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
  const results: T[] = [];
  try {
    await database.db.transaction(async (tx) => {
      results.push(await run(tx));
      throw new Undo();
    });
  } catch (error) {
    if (!(error instanceof Undo)) throw error;
  }
  const [result] = results;
  if (result === undefined) throw new Error('Nothing was returned');
  return result;
}

const validPayload = () => ({
  projectId: ids.project,
  applicationId: ids.application,
  consentId: ids.consent,
  overTarget: false,
});
type Actor = { id: string; role: 'ops' | 'expert' } | null;
const validEvent = () => {
  const actor: Actor = { id: ids.ops, role: 'ops' };
  return {
    type,
    subjectType: 'project_assignment',
    subjectId: ids.assignment,
    expertId: ids.expert,
    actor,
    payload: validPayload(),
  } as const;
};
type Event = ReturnType<typeof validEvent>;

/** Each change can break the types, as a caller with a bug or an old release could. */
function changed(change: object, payloadChange: object = {}, removed?: string): Event {
  const event = validEvent();
  Object.assign(event, change);
  Object.assign(event.payload, payloadChange);
  if (removed !== undefined) Reflect.deleteProperty(event.payload, removed);
  return event;
}

const nothing = () => Promise.resolve();
async function attempt(event: Event, before: (tx: Tx) => Promise<unknown> = nothing) {
  return undone(async (tx) => {
    await before(tx);
    const count = async () => [
      await tx.$count(savedEvents),
      await tx.$count(outboxMessages),
      await tx.$count(notifications),
    ];
    const start = await count();
    const error = await recordModuleEvent(tx, events, event).then(
      () => null,
      (failure: unknown) => failure,
    );
    return { error, added: (await count()).map((total, index) => total - (start[index] ?? NaN)) };
  });
}

async function expectRefused(
  event: Event,
  message: RegExp | string,
  before?: (tx: Tx) => Promise<unknown>,
) {
  const { error, added } = await attempt(event, before);
  expect(error).toBeInstanceOf(InvalidPayloadError);
  expect(error).toMatchObject({ message: expect.stringMatching(message) });
  expect(added).toEqual([0, 0, 0]);
  return String(error);
}
const unmatched = /^invalid event subject or attribution$/;

describe('new events', () => {
  it('saves exact IDs, no private details, and one job', async () => {
    await undone(async (tx) => {
      const id = await recordModuleEvent(tx, events, validEvent());
      const saved = await readEvent(tx, id, type);
      expect(saved).toEqual({
        id,
        occurredAt: expect.any(Date),
        actorUserId: ids.ops,
        actorRole: 'ops',
        type,
        subjectType: 'project_assignment',
        subjectId: ids.assignment,
        expertId: ids.expert,
        payload: validPayload(),
        requestId: null,
      });
      const queued = await tx
        .select({ name: outboxMessages.jobName, payload: outboxMessages.payload })
        .from(outboxMessages);
      expect(queued).toEqual([{ name: 'notification.dispatch', payload: { eventId: id } }]);
      return id;
    });
  });

  it.each(['applicationId', 'consentId', 'overTarget'])(
    'refuses a new event without %s before its check runs a query',
    async (field) => {
      const event = changed({}, {}, field);
      await expectRefused(event, unmatched);
      const queried = await undone(async (tx) => {
        const select = vi.spyOn(tx, 'select');
        const execute = vi.spyOn(tx, 'execute');
        const { check } = assignmentEvents[type];
        const allowed = await check?.(tx, event, event.payload);
        return { allowed, queries: select.mock.calls.length + execute.mock.calls.length };
      });
      expect(queried).toEqual({ allowed: false, queries: 0 });
    },
  );

  it('refuses over-target events before its check runs a query', async () => {
    const event = changed({}, { overTarget: true });
    await expectRefused(event, unmatched);
    const queries = await undone(async (tx) => {
      const select = vi.spyOn(tx, 'select');
      expect(await assignmentEvents[type].check?.(tx, event, event.payload)).toBe(false);
      return select.mock.calls.length;
    });
    expect(queries).toBe(0);
  });

  it('needs a project, even on old events', async () => {
    await expectRefused(changed({}, {}, 'projectId'), /projectId: invalid_type/);
  });

  it.each([
    ['projectId', 'Private Project'],
    ['applicationId', 'private-person@example.test'],
    ['consentId', null],
    ['overTarget', 'private reason'],
    ['fullName', 'Private Person'],
    ['email', 'private-person@example.test'],
    ['terms', { rateMinor: 12_500 }],
    ['rateMinor', 12_500],
    ['overTargetReason', 'private reason'],
    ['offerId', newId()],
    ['expertId', newId()],
  ])('refuses %s with %j, without repeating its value', async (field, value) => {
    const message = await expectRefused(changed({}, { [field]: value }), /invalid payload/);
    expect(message).not.toMatch(/private|12500|example\.test/i);
  });

  it.each([{ payload: null }, { payload: [] }, { payload: 'private reason' }])(
    'refuses $payload as the details',
    async ({ payload }) => {
      const event = validEvent();
      expect(Reflect.set(event, 'payload', payload)).toBe(true);
      const message = await expectRefused(event, /invalid payload/);
      expect(message).not.toContain('private');
    },
  );

  it.each<[string, () => Event]>([
    ['another assignment', () => changed({ subjectId: newId() })],
    ['another expert', () => changed({ expertId: ids.otherExpert })],
    ['no expert', () => changed({ expertId: undefined })],
    ['another ops user', () => changed({ actor: { id: ids.otherOps, role: 'ops' } })],
    ['the expert as the actor', () => changed({ actor: { id: ids.expert, role: 'expert' } })],
    ['the system as the actor', () => changed({ actor: null })],
    ['another project', () => changed({}, { projectId: ids.otherProject })],
    ['another application', () => changed({}, { applicationId: ids.otherApplication })],
    ['an unknown application', () => changed({}, { applicationId: newId() })],
    ['another consent', () => changed({}, { consentId: ids.otherConsent })],
    ['an unknown consent', () => changed({}, { consentId: newId() })],
  ])('refuses %s', async (_, event) => {
    await expectRefused(event(), unmatched);
  });

  it('refuses the wrong subject type, or a role the actor does not have', async () => {
    await expectRefused(changed({ subjectType: 'application' }), /invalid subject type/);
    await expectRefused(
      changed({ actor: { id: ids.otherExpert, role: 'ops' } }),
      /^invalid event actor$/,
    );
  });
});

describe('the saved rows must match', () => {
  const setAssignment = (values: Partial<typeof projectAssignments.$inferInsert>) => (tx: Tx) =>
    tx.update(projectAssignments).set(values).where(eq(projectAssignments.id, ids.assignment));
  const replaceConsent = (values: Partial<typeof projectConsents.$inferInsert>) => (tx: Tx) =>
    withoutFreeze(tx, 'project_consents', () =>
      tx.update(projectConsents).set(values).where(eq(projectConsents.id, ids.consent)),
    );
  const replaceTerms = (values: Partial<typeof projectAssignmentTerms.$inferInsert>) => (tx: Tx) =>
    withoutFreeze(tx, 'project_assignment_terms', () =>
      tx
        .update(projectAssignmentTerms)
        .set(values)
        .where(eq(projectAssignmentTerms.assignmentId, ids.assignment)),
    );
  const replaceOffer = (values: Partial<typeof offers.$inferInsert>) => (tx: Tx) =>
    withoutFreeze(tx, 'offers', () =>
      tx.update(offers).set(values).where(eq(offers.id, ids.offer)),
    );

  /**
   * Forced: the database refuses these changes, so only this always-undone
   * transaction, in this file's own temporary database, turns its triggers off.
   */
  async function withoutFreeze(
    tx: Tx,
    table: 'offers' | 'project_consents' | 'project_assignment_terms',
    change: () => Promise<unknown>,
  ) {
    await tx.execute(sql`ALTER TABLE ${sql.identifier(table)} DISABLE TRIGGER USER`);
    await change();
  }

  it.each<[string, (tx: Tx) => Promise<unknown>]>([
    ['the assignment was completed', setAssignment({ status: 'completed', endedAt: at })],
    [
      'the assignment was removed',
      setAssignment({ status: 'removed', endedAt: at, removalReason: 'other' }),
    ],
    ['the assignment has no application', setAssignment({ applicationId: null })],
    ['the assignment has no offer', setAssignment({ offerId: null })],
    ['the assignment has another offer', setAssignment({ offerId: ids.otherOffer })],
    [
      // Saved terms are kept as evidence, so the database refuses to delete them.
      'forced: the assignment has no terms',
      (tx) =>
        withoutFreeze(tx, 'project_assignment_terms', () =>
          tx
            .delete(projectAssignmentTerms)
            .where(eq(projectAssignmentTerms.assignmentId, ids.assignment)),
        ),
    ],
    [
      'the offer was withdrawn',
      (tx) => tx.update(offers).set({ status: 'withdrawn' }).where(eq(offers.id, ids.offer)),
    ],
    [
      'forced: the job is for another project',
      (tx) => tx.update(jobs).set({ projectId: ids.otherProject }).where(eq(jobs.id, ids.job)),
    ],
    ['forced: there is an over-target reason', replaceTerms({ overTargetReason: 'Test reason' })],
    ['forced: the consent is still active', replaceConsent({ status: 'active', endedAt: null })],
    ['forced: the consent was withdrawn', replaceConsent({ status: 'withdrawn' })],
    ['forced: the consent has another offer', replaceConsent({ offerId: ids.otherOffer })],
    ['forced: the consent is for another project', replaceConsent({ projectId: ids.otherProject })],
    [
      "forced: the consent is another expert's",
      (tx) => replaceConsent({ expertId: ids.otherExpert })(tx),
    ],
    [
      'forced: the offer is for another application',
      (tx) =>
        withoutFreeze(tx, 'offers', async () => {
          // Only one offer on each application can be open or accepted.
          await tx.update(offers).set({ status: 'withdrawn' }).where(eq(offers.id, ids.otherOffer));
          await replaceOffer({ applicationId: ids.otherApplication })(tx);
        }),
    ],
    ['forced: the offer has no project', replaceOffer({ projectId: null })],
    ['forced: the saved terms differ', replaceTerms({ rateMinor: 1 })],
    ['forced: the saved start date differs', replaceTerms({ startsOn: '2026-03-15' })],
    ['forced: the consent terms differ', replaceConsent({ currency: 'GBP' })],
    ['forced: the offer terms differ', replaceOffer({ hoursPerWeek: null })],
  ])('refuses if %s', async (_, before) => {
    await expectRefused(validEvent(), unmatched, before);
  });

  it('refuses once the expert has been erased', async () => {
    const { error, added } = await attempt(validEvent(), (tx) =>
      tx.update(users).set({ anonymizedAt: at }).where(eq(users.id, ids.expert)),
    );
    expect(error).toMatchObject({ name: 'ExpertErasedError' });
    expect(added).toEqual([0, 0, 0]);
  });
});

/** Saves a row without the writer's checks, as an older release would have. */
const readSaved = (payload: object) =>
  undone(async (tx) => {
    const id = newId();
    await appendEventRow(tx, {
      id,
      type,
      subjectType: 'project_assignment',
      subjectId: ids.assignment,
      expertId: ids.expert,
      actorRole: 'ops',
      actorUserId: ids.ops,
      payload,
    });
    return readEvent(tx, id, type).then(
      (event) => ({ payload: event.payload, error: null }),
      (error: unknown) => ({ payload: null, error: String(error) }),
    );
  });

describe('old events', () => {
  const optional = ['applicationId', 'consentId', 'overTarget'] as const;
  const missing = Array.from({ length: 2 ** optional.length }, (_, bits) =>
    optional.filter((_field, index) => (bits & (1 << index)) !== 0),
  );

  it.each(missing.map((fields) => ({ fields })))('can be read without $fields', async (item) => {
    const payload: Record<string, unknown> = validPayload();
    for (const field of item.fields) delete payload[field];
    expect(await readSaved(payload)).toEqual({ payload, error: null });
  });

  it.each([
    ['no project', {}],
    ['a name', { projectId: newId(), fullName: 'Private Person' }],
    ['a reason', { projectId: newId(), overTargetReason: 'private reason' }],
    ['a null application', { projectId: newId(), applicationId: null }],
    ['text for a true or false value', { projectId: newId(), overTarget: 'private reason' }],
  ])("can't be read with %s, and the error doesn't repeat it", async (_, payload) => {
    const saved = await readSaved(payload);
    expect(saved).toEqual({ payload: null, error: expect.stringContaining('invalid payload') });
    expect(saved.error).not.toMatch(/private/i);
  });

  describe('from the seed', () => {
    const seeded = useTestDatabase();

    it('can all be read, with and without an application', async () => {
      const { db } = seeded;
      await seed(db, { password: 'seed-test-only' });
      const rows = await db
        .select({ id: savedEvents.id })
        .from(savedEvents)
        .where(eq(savedEvents.type, type));
      const formats = new Set<string>();
      for (const { id } of rows) {
        const saved = await readEvent(db, id, type);
        const [assignment] = await db
          .select({
            projectId: projectAssignments.projectId,
            applicationId: projectAssignments.applicationId,
          })
          .from(projectAssignments)
          .where(eq(projectAssignments.id, saved.subjectId));
        expect(assignment).toEqual({
          projectId: saved.payload.projectId,
          applicationId: saved.payload.applicationId ?? null,
        });
        formats.add(Object.keys(saved.payload).sort().join());
      }
      expect([...formats].sort()).toEqual(['applicationId,projectId', 'projectId']);
    });
  });
});

describe('registration and notifications', () => {
  it('registers only the assignment and removal events', () => {
    expect([...eventRegistry.keys()].filter((name) => name.startsWith('project_assign'))).toEqual([
      type,
      'project_assignment.removed',
    ]);
    expect(eventRegistry.get(type)).toBe(assignmentEvents[type]);
  });

  it('runs its job without notifying anyone', async () => {
    const { db } = database;
    const id = await db.transaction((tx) => recordModuleEvent(tx, events, validEvent()));
    const [job] = await db.select().from(outboxMessages);
    if (job === undefined) throw new Error('The job was not queued');
    const payload = { eventId: id };
    expect(job).toMatchObject({ jobName: 'notification.dispatch', payload });
    const target = createTestApp(db);
    try {
      const handlers = buildJobHandlers(target.deps);
      await handlers['notification.dispatch']?.(payload, {
        jobId: job.id,
        messageId: newId(),
        attempt: 1,
      });
    } finally {
      await target.app.close();
    }
    expect(await db.$count(notifications)).toBe(0);
    expect(await db.select({ id: savedEvents.id }).from(savedEvents)).toEqual([{ id }]);
    const queued = await db
      .select({ id: outboxMessages.id, completedAt: outboxMessages.completedAt })
      .from(outboxMessages);
    expect(queued).toEqual([{ id: job.id, completedAt: expect.any(Date) }]);
    expect(await db.select({ effect: processedJobs.effect }).from(processedJobs)).toEqual([
      { effect: '@delivery' },
    ]);
  });
});

/** This event was already here. These show what the action must send after it uses the consent. */
describe('project_consent.used, unchanged', () => {
  const usedEvent = (actor: Actor, expertId = ids.expert, projectId = ids.project) =>
    ({
      type: 'project_consent.used',
      subjectType: 'project_consent',
      subjectId: ids.consent,
      expertId,
      actor,
      payload: { projectId },
    }) as const;
  const recordUsed = (event: ReturnType<typeof usedEvent>) =>
    undone((tx) =>
      recordModuleEvent(tx, events, event).then(
        () => 'recorded',
        (error: unknown) => String(error),
      ),
    );

  it('needs an ops user, the expert, the project and a used consent', async () => {
    expect(await recordUsed(usedEvent({ id: ids.ops, role: 'ops' }))).toBe('recorded');
    for (const event of [
      usedEvent(null),
      usedEvent({ id: ids.expert, role: 'expert' }),
      usedEvent({ id: ids.ops, role: 'ops' }, ids.otherExpert),
      usedEvent({ id: ids.ops, role: 'ops' }, ids.expert, ids.otherProject),
    ]) {
      expect(await recordUsed(event)).toMatch(/invalid event subject or attribution/);
    }
  });

  it('refuses extra fields, or a consent that is still active', async () => {
    const event = usedEvent({ id: ids.ops, role: 'ops' });
    const withExtra = { ...event, payload: { ...event.payload, assignmentId: ids.assignment } };
    expect(await recordUsed(withExtra)).toMatch(/1 unknown field/);
    const early = await undone(async (tx) => {
      const id = newId();
      const [consent] = await tx
        .select()
        .from(projectConsents)
        .where(eq(projectConsents.id, ids.consent));
      if (consent === undefined) throw new Error('Missing consent');
      await tx.insert(projectConsents).values({ ...consent, id, status: 'active', endedAt: null });
      const attemptUsed = () =>
        recordModuleEvent(tx, events, { ...event, subjectId: id }).then(
          () => 'recorded',
          (error: unknown) => String(error),
        );
      const before = await attemptUsed();
      await tx
        .update(projectConsents)
        .set({ status: 'used', endedAt: at })
        .where(eq(projectConsents.id, id));
      return [before, await attemptUsed()];
    });
    expect(early).toEqual([
      expect.stringContaining('invalid event subject or attribution'),
      'recorded',
    ]);
  });
});
