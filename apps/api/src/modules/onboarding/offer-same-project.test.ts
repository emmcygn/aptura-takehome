import {
  agreementAddenda,
  applications,
  events,
  offers,
  outboxMessages,
  projectAssignments,
  projectConsents,
  projects,
  type Db,
} from '@aptura/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  makeApplication,
  makeApplicationStep,
  makeJob,
  makeJobStep,
  makeProject,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { ignoreTermsChanged } from '../../contracts/agreements.js';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { lockRace, userForUpdate } from '../../testing/lock-race.js';
import { respondToOffer, sendOffer, type MyOffer } from './offers.js';

const database = useTestDatabase();
let target: TestApp;

beforeAll(() => {
  target = createTestApp(database.db);
});
afterAll(() => target.app.close());

const DAY_MS = 24 * 60 * 60 * 1000;
const terms = {
  rateMinor: 5_000,
  currency: 'GBP',
  rateUnit: 'hour' as const,
  hoursPerWeek: 10,
  startsOn: null,
  message: 'Welcome.',
  expiresInDays: 7,
};
const services = () => ({
  lifecycle: target.deps.seams.applicationLifecycle,
  agreements: target.deps.seams.projectAgreements,
  termsChanged: ignoreTermsChanged,
});

async function makeActiveProject(opsId: string) {
  const { db } = database;
  const project = await makeProject(db, opsId);
  await db.update(projects).set({ status: 'active' }).where(eq(projects.id, project.id));
  return project;
}

/** One expert with two passed applications, for different jobs. */
async function twoPassed(kind: 'same' | 'different' | 'none' = 'same') {
  const { db } = database;
  const ops = await insertAccount(db, 'ops');
  const expert = await insertAccount(db, 'expert');
  const first = kind === 'none' ? null : (await makeActiveProject(ops.id)).id;
  const second = kind === 'different' ? (await makeActiveProject(ops.id)).id : first;
  const passed = async (projectId: string | null) => {
    const job = await makeJob(db, ops.id, projectId);
    const identity = await makeJobStep(db, job.id, 1, 'identity');
    const application = await makeApplication(db, expert.id, job.id);
    await makeApplicationStep(db, application, identity.id);
    await db
      .update(applications)
      .set({ status: 'passed', submittedAt: new Date() })
      .where(eq(applications.id, application.id));
    return application.id;
  };
  const a = await passed(first);
  const b = await passed(second);
  const opsBrowser = new TestBrowser(target);
  const expertBrowser = new TestBrowser(target);
  expect((await opsBrowser.signIn('ops', ops.email)).status).toBe(200);
  expect((await expertBrowser.signIn('expert', expert.email)).status).toBe(200);

  const send = (applicationId: string, input: typeof terms = terms) =>
    opsBrowser.mutate<{ offerId: string }>('ops', 'onboarding.sendOffer', {
      applicationId,
      terms: input,
    });
  const read = async (offerId: string) => {
    const list = await expertBrowser.query<MyOffer[]>('expert', 'onboarding.myOffers');
    const offer = list.data?.find(({ id }) => id === offerId);
    if (offer === undefined) throw new Error('The expert cannot see the offer');
    return offer;
  };
  const answerTo = (offer: MyOffer) => {
    if (offer.agreement === null) throw new Error('The offer has no agreement to accept');
    const { requirementsRevision, agreementHash } = offer.agreement;
    return { offerId: offer.id, response: 'accept' as const, requirementsRevision, agreementHash };
  };
  const accept = async (offerId: string) =>
    expertBrowser.mutate('expert', 'onboarding.respondToOffer', answerTo(await read(offerId)));
  const decline = (offerId: string) =>
    expertBrowser.mutate('expert', 'onboarding.respondToOffer', {
      offerId,
      response: 'decline',
      requirementsRevision: 1,
    });
  const sendOk = async (applicationId: string) => {
    const sent = await send(applicationId);
    expect(sent.status).toBe(200);
    if (sent.data === undefined) throw new Error('Send returned no offer');
    return sent.data.offerId;
  };
  return { a, b, accept, answerTo, decline, expert, first, ops, read, send, sendOk };
}

type Scene = Awaited<ReturnType<typeof twoPassed>>;

/** Everything a send, accept or expiry could change for this expert. */
async function rows(expertId: string, db: Pick<Db, 'select'> = database.db) {
  const mine = await db
    .select()
    .from(applications)
    .where(eq(applications.expertId, expertId))
    .orderBy(applications.id);
  return {
    applications: mine,
    offers: await db
      .select()
      .from(offers)
      .where(
        sql`${offers.applicationId} IN (SELECT id FROM applications WHERE expert_id = ${expertId})`,
      )
      .orderBy(offers.id),
    consents: await db
      .select()
      .from(projectConsents)
      .where(eq(projectConsents.expertId, expertId))
      .orderBy(projectConsents.id),
    addenda: await db
      .select()
      .from(agreementAddenda)
      .where(eq(agreementAddenda.expertId, expertId))
      .orderBy(agreementAddenda.id),
    assignments: await db
      .select()
      .from(projectAssignments)
      .where(eq(projectAssignments.expertId, expertId))
      .orderBy(projectAssignments.id),
    events: await db.select().from(events).where(eq(events.expertId, expertId)).orderBy(events.id),
    jobs: await db
      .select()
      .from(outboxMessages)
      .where(
        sql`${outboxMessages.payload}->>'eventId' IN
          (SELECT id::text FROM events WHERE expert_id = ${expertId})`,
      )
      .orderBy(outboxMessages.id),
  };
}

/** Ops gets a clear refusal, and nothing is saved. */
async function expectRefused(scene: Scene, applicationId = scene.b) {
  const before = await rows(scene.expert.id);
  const refused = await scene.send(applicationId);
  expect(refused).toMatchObject({
    status: 412,
    error: { data: { reason: 'project_offer_exists' } },
  });
  expect(refused.data).toBeUndefined();
  expect(await rows(scene.expert.id)).toEqual(before);
}

describe('a second offer for the same project', () => {
  it('is refused while the first is open, and repeating the first send is still safe', async () => {
    const scene = await twoPassed();
    const offerId = await scene.sendOk(scene.a);
    await expectRefused(scene);
    const before = await rows(scene.expert.id);
    expect((await scene.send(scene.a)).data).toEqual({ offerId });
    expect(await rows(scene.expert.id)).toEqual(before);
  });

  it('is refused after the first is accepted', async () => {
    const scene = await twoPassed();
    expect((await scene.accept(await scene.sendOk(scene.a))).status).toBe(200);
    await expectRefused(scene);
  });

  it.each(['onboarding', 'ready', 'staffed'] as const)(
    'is refused if the first application is %s, even after its agreement expires',
    async (status) => {
      const scene = await twoPassed();
      expect((await scene.accept(await scene.sendOk(scene.a))).status).toBe(200);
      // Replacing this agreement would leave the first application without one,
      // and the expert can't agree to it again.
      await database.db
        .update(projectConsents)
        .set({ status: 'expired', endedAt: new Date() })
        .where(eq(projectConsents.expertId, scene.expert.id));
      await database.db.update(applications).set({ status }).where(eq(applications.id, scene.a));
      await expectRefused(scene);
    },
  );

  it('is refused if they already work on the project, even with no offer', async () => {
    const scene = await twoPassed();
    if (scene.first === null) throw new Error('Missing project');
    await database.db.insert(projectAssignments).values({
      projectId: scene.first,
      expertId: scene.expert.id,
      status: 'active',
      assignedBy: scene.ops.id,
    });
    await expectRefused(scene);
  });

  it('can be sent and accepted after the first is declined', async () => {
    const scene = await twoPassed();
    expect((await scene.decline(await scene.sendOk(scene.a))).status).toBe(200);
    expect((await scene.accept(await scene.sendOk(scene.b))).status).toBe(200);
  });

  it('can be sent and accepted after the first expires unanswered', async () => {
    const scene = await twoPassed();
    // A sent offer's dates can't change, so this one starts out expired. Nothing
    // has saved its expiry yet, so its status is still `sent`.
    const { message, rateMinor, currency, rateUnit, hoursPerWeek } = terms;
    await database.db.insert(offers).values({
      applicationId: scene.a,
      projectId: scene.first,
      status: 'sent',
      rateMinor,
      currency,
      rateUnit,
      hoursPerWeek,
      message,
      sentAt: new Date(Date.now() - 8 * DAY_MS),
      expiresAt: new Date(Date.now() - DAY_MS),
      createdBy: scene.ops.id,
    });
    await database.db
      .update(applications)
      .set({ status: 'offered' })
      .where(eq(applications.id, scene.a));
    expect((await scene.accept(await scene.sendOk(scene.b))).status).toBe(200);
  });

  it.each(['different', 'none'] as const)(
    'does not stop offers whose projects are: %s',
    async (kind) => {
      const scene = await twoPassed(kind);
      const first = await scene.sendOk(scene.a);
      const second = await scene.sendOk(scene.b);
      expect((await scene.accept(first)).status).toBe(200);
      expect((await scene.accept(second)).status).toBe(200);
    },
  );

  const sendFor = (scene: Scene, applicationId: string) => (db: Db) =>
    sendOffer(db, services(), { opsId: scene.ops.id, applicationId, terms }).then(
      () => 'sent',
      (error: { reason?: string }) => error.reason,
    );

  it.each(['a', 'b'] as const)(
    'is refused when both are sent at once and %s locks first',
    async (winner) => {
      const scene = await twoPassed();
      const loser = winner === 'a' ? 'b' : 'a';
      const result = await lockRace(database, {
        first: sendFor(scene, scene[winner]),
        pauseAfter: userForUpdate,
        userId: scene.expert.id,
        second: sendFor(scene, scene[loser]),
        waitsOn: userForUpdate,
      });
      expect(result).toEqual(['sent', 'project_offer_exists']);
      const saved = await rows(scene.expert.id);
      expect(saved.offers).toMatchObject([{ applicationId: scene[winner], status: 'sent' }]);
      expect(saved.events.filter(({ type }) => type === 'offer.sent')).toHaveLength(1);
      expect(saved.applications.find(({ id }) => id === scene[loser])?.status).toBe('passed');
    },
  );

  it.each(['accept', 'send'] as const)(
    'is refused when the first is accepted at the same time and %s locks first',
    async (winner) => {
      const scene = await twoPassed();
      const answer = scene.answerTo(await scene.read(await scene.sendOk(scene.a)));
      const accept = (db: Db) =>
        respondToOffer(db, services(), { ...answer, expertId: scene.expert.id }).then(
          ({ status }) => status,
        );
      const send = sendFor(scene, scene.b);
      const race = <A, B>(first: (db: Db) => Promise<A>, second: (db: Db) => Promise<B>) =>
        lockRace(database, {
          first,
          pauseAfter: userForUpdate,
          userId: scene.expert.id,
          second,
          waitsOn: userForUpdate,
        });
      if (winner === 'accept') {
        expect(await race(accept, send)).toEqual(['accepted', 'project_offer_exists']);
      } else {
        expect(await race(send, accept)).toEqual(['project_offer_exists', 'accepted']);
      }
      const saved = await rows(scene.expert.id);
      expect(saved.offers).toMatchObject([{ applicationId: scene.a, status: 'accepted' }]);
      expect(saved.consents).toMatchObject([{ status: 'active' }]);
      expect(saved.addenda).toHaveLength(1);
      expect(saved.applications.find(({ id }) => id === scene.b)?.status).toBe('passed');
    },
  );
});
