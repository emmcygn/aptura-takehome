import { applications, events, notifications, projects } from '@aptura/db';
import { MemoryEmail } from '@aptura/ports';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  makeApplication,
  makeApplicationStep,
  makeJob,
  makeJobStep,
  makeProject,
  makeUser,
} from '../../../packages/db/src/testing/fixtures.js';
import { ignoreTermsChanged } from './contracts/agreements.js';
import { createTestApp, type TestApp } from './testing/app.js';
import { useTestDatabase } from './testing/database.js';
import { silentLogger } from './testing/logger.js';
import { sendOffer } from './modules/onboarding/offers.js';
import { deliverEmail } from './modules/notifications/deliver-email.js';
import { dispatchOfferEmail } from './modules/notifications/offer-email.js';

const database = useTestDatabase();
let target: TestApp;

beforeAll(() => {
  target = createTestApp(database.db);
});
afterAll(() => target.app.close());

it('emails the expert their offer and contract once, from the saved offer', async () => {
  const { db } = database;
  const ops = await makeUser(db, 'ops');
  const expert = await makeUser(db, 'expert', 'Lena Ortiz');
  const project = await makeProject(db, ops.id);
  await db.update(projects).set({ status: 'active' }).where(eq(projects.id, project.id));
  const job = await makeJob(db, ops.id, project.id);
  const identity = await makeJobStep(db, job.id, 1, 'identity');
  const application = await makeApplication(db, expert.id, job.id);
  await makeApplicationStep(db, application, identity.id);
  await db
    .update(applications)
    .set({ status: 'passed', submittedAt: new Date() })
    .where(eq(applications.id, application.id));

  const { offerId } = await sendOffer(
    db,
    {
      lifecycle: target.deps.seams.applicationLifecycle,
      agreements: target.deps.seams.projectAgreements,
      termsChanged: ignoreTermsChanged,
    },
    {
      opsId: ops.id,
      applicationId: application.id,
      terms: {
        rateMinor: 5_000,
        currency: 'GBP',
        rateUnit: 'hour',
        hoursPerWeek: 10,
        startsOn: null,
        message: 'Welcome.',
        expiresInDays: 7,
      },
    },
  );
  const [event] = await db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.type, 'offer.sent'), eq(events.subjectId, offerId)));
  if (event === undefined) throw new Error('no offer.sent event');

  const jobContext = { db, env: target.deps.env };
  await dispatchOfferEmail({ eventId: event.id }, jobContext);
  await dispatchOfferEmail({ eventId: event.id }, jobContext);
  const saved = await db
    .select()
    .from(notifications)
    .where(and(eq(notifications.recipientUserId, expert.id), eq(notifications.channel, 'email')));
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ type: 'offer.sent', status: 'pending' });

  const email = new MemoryEmail();
  await deliverEmail(
    { notificationId: saved[0]?.id ?? '' },
    { db, ports: { ...target.deps.ports, email }, log: silentLogger },
  );
  expect(email.sent).toHaveLength(1);
  expect(email.sent[0]?.to).toBe(expert.email);
  expect(email.sent[0]?.subject).toMatch(/^Your offer for /);
  expect(email.sent[0]?.text).toContain('Hi Lena,');
  expect(email.sent[0]?.text).toContain('Pay: £50 per hour');
  expect(email.sent[0]?.text).toContain(`/applications/${application.id}`);
});
