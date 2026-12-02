import {
  agreementAddenda,
  applications,
  offers,
  projectConsents,
  projects,
  rateLimits,
} from '@aptura/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  makeApplication,
  makeApplicationStep,
  makeJob,
  makeJobStep,
  makeProject,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import type { MyOffer } from './offers.js';
import { readOfferTermsForContract } from './offers.js';

const database = useTestDatabase();
let target: TestApp;

beforeAll(() => {
  target = createTestApp(database.db);
});
afterAll(() => target.app.close());

const terms = {
  rateMinor: 5_000,
  currency: 'GBP',
  rateUnit: 'hour',
  hoursPerWeek: 10,
  startsOn: null,
  message: 'Welcome.',
  expiresInDays: 7,
};

/** A passed application for a real project job. Passing itself belongs to the ops review. */
async function passed() {
  const { db } = database;
  const ops = await insertAccount(db, 'ops');
  const expert = await insertAccount(db, 'expert');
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
  const opsBrowser = new TestBrowser(target);
  const expertBrowser = new TestBrowser(target);
  expect((await opsBrowser.signIn('ops', ops.email)).status).toBe(200);
  expect((await expertBrowser.signIn('expert', expert.email)).status).toBe(200);
  return { application, expert, expertBrowser, job, opsBrowser, project };
}

async function saved(applicationId: string, expertId: string) {
  const { db } = database;
  const [application] = await db
    .select({ status: applications.status })
    .from(applications)
    .where(eq(applications.id, applicationId));
  return {
    status: application?.status,
    offers: await db.select().from(offers).where(eq(offers.applicationId, applicationId)),
    consents: await db.select().from(projectConsents).where(eq(projectConsents.expertId, expertId)),
    addenda: await db
      .select()
      .from(agreementAddenda)
      .where(eq(agreementAddenda.expertId, expertId)),
  };
}

describe('the offer journey, over HTTP on the final router', () => {
  it('goes from a passed application to onboarding with the exact agreed text', async () => {
    const s = await passed();
    const applicationId = s.application.id;
    const shownToOps = await s.opsBrowser.query('ops', 'onboarding.offerDefaults', {
      applicationId,
    });
    expect(shownToOps.data).toMatchObject({
      applicationStatus: 'passed',
      offerStatus: null,
      projectName: s.project.name,
    });

    const send = (input = terms) =>
      s.opsBrowser.mutate<{ offerId: string }>('ops', 'onboarding.sendOffer', {
        applicationId,
        terms: input,
      });
    const sent = await send();
    expect(sent.status).toBe(200);
    // The same request again is safe. Different terms are refused.
    expect((await send()).data).toEqual(sent.data);
    expect((await send({ ...terms, rateMinor: 6_000 })).error?.data.reason).toBe('offer_live');
    expect(await saved(applicationId, s.expert.id)).toMatchObject({
      status: 'offered',
      offers: [{ id: sent.data?.offerId, status: 'sent', rateMinor: 5_000 }],
    });

    const read = async () => {
      const result = await s.expertBrowser.query<MyOffer[]>('expert', 'onboarding.myOffers');
      const [offer] = result.data ?? [];
      if (offer === undefined) throw new Error('The expert cannot see the offer');
      return offer;
    };
    const accept = (offer: MyOffer) =>
      s.expertBrowser.mutate('expert', 'onboarding.respondToOffer', {
        offerId: offer.id,
        response: 'accept',
        requirementsRevision: offer.agreement?.requirementsRevision ?? null,
        agreementHash: offer.agreement?.agreementHash,
      });

    // The project was renamed after the expert read the offer. Its revision is the same.
    const old = await read();
    expect(old.agreement?.text).toContain('Pay: £50 per hour (GBP)');
    await database.db
      .update(projects)
      .set({ name: 'Renamed project' })
      .where(eq(projects.id, s.project.id));
    const before = await saved(applicationId, s.expert.id);
    const refused = await accept(old);
    expect(refused).toMatchObject({ status: 409, error: { data: { reason: 'stale_state' } } });
    expect(await saved(applicationId, s.expert.id)).toEqual(before);

    const current = await read();
    expect(current.agreement?.text).toContain('Project: Renamed project');
    expect((await accept(current)).data).toEqual({ status: 'accepted' });
    const accepted = await saved(applicationId, s.expert.id);
    expect(accepted).toMatchObject({
      status: 'onboarding',
      offers: [{ status: 'accepted' }],
      consents: [{ status: 'active', offerId: current.id, rateMinor: 5_000 }],
      addenda: [{ offerId: current.id, termsText: current.agreement?.text }],
    });

    // An exact repeat changes nothing. A repeat with other text is never called accepted.
    expect((await accept(current)).data).toEqual({ status: 'accepted' });
    expect((await accept(old)).error?.data.reason).toBe('stale_state');
    expect(await saved(applicationId, s.expert.id)).toEqual(accepted);
    expect((await read()).agreedText).toBe(current.agreement?.text);

    // What signing will read: the exact saved text.
    const forContract = await database.db.transaction((tx) =>
      readOfferTermsForContract(tx, s.expert.id),
    );
    expect(forContract).toMatchObject([
      { offerId: current.id, text: current.agreement?.text, terms: { rateMinor: 5_000 } },
    ]);
  });

  it("hides another expert's offer, and keeps experts out of the ops routes", async () => {
    const s = await passed();
    const other = await passed();
    const sent = await s.opsBrowser.mutate<{ offerId: string }>('ops', 'onboarding.sendOffer', {
      applicationId: s.application.id,
      terms,
    });
    const answer = await other.expertBrowser.mutate('expert', 'onboarding.respondToOffer', {
      offerId: sent.data?.offerId,
      response: 'decline',
      requirementsRevision: 1,
    });
    expect(answer).toMatchObject({ status: 404, error: { data: { reason: 'not_found' } } });
    const denied = await s.expertBrowser.mutate('expert', 'onboarding.sendOffer', {
      applicationId: s.application.id,
      terms,
    });
    expect(denied).toMatchObject({ status: 403, error: { data: { reason: 'wrong_role' } } });
  });

  it('has no routes to withdraw or replace an offer', async () => {
    const s = await passed();
    for (const path of ['onboarding.withdrawOffer', 'onboarding.replaceOffer']) {
      expect((await s.opsBrowser.mutate('ops', path)).status).toBe(404);
    }
  });

  it('refuses every consent change before any work, and never runs out of tries', async () => {
    const s = await passed();
    const limits = () => database.db.select().from(rateLimits).orderBy(rateLimits.keyHash);
    const before = { saved: await saved(s.application.id, s.expert.id), limits: await limits() };
    for (const path of ['staffing.withdrawConsent', 'staffing.reconfirmConsent']) {
      for (let call = 0; call < 61; call += 1) {
        expect(await s.expertBrowser.mutate('expert', path, { wrong: true })).toMatchObject({
          status: 412,
          error: { data: { reason: 'consent_changes_off' } },
        });
      }
      expect(await s.opsBrowser.mutate('ops', path)).toMatchObject({
        status: 403,
        error: { data: { reason: 'wrong_role' } },
      });
      expect(await new TestBrowser(target).mutate('expert', path)).toMatchObject({
        status: 401,
        error: { data: { reason: 'signed_out' } },
      });
    }
    expect({
      saved: await saved(s.application.id, s.expert.id),
      limits: await limits(),
    }).toEqual(before);
  });
});
