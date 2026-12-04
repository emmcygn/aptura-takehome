import { events, expertProfiles, files, newId, rateLimits } from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';

const database = useTestDatabase();
let target: TestApp;

beforeEach(async () => {
  target = createTestApp(database.db);
  await database.db.delete(rateLimits);
});

type Status = {
  cv: boolean;
  details: boolean;
  complete: boolean;
  done: number;
  nextStep: 'cv' | 'details' | null;
  shouldRedirect: boolean;
};

async function expert() {
  const user = await insertAccount(database.db, 'expert');
  const browser = new TestBrowser(target);
  expect((await browser.signIn('expert', user.email)).status).toBe(200);
  return {
    id: user.id,
    browser,
    status: async () => {
      const reply = await browser.query<Status>('expert', 'onboarding.status');
      expect(reply.error).toBeUndefined();
      return reply.data;
    },
  };
}

/** A checked CV the expert owns, set as their current CV. */
async function giveCv(expertId: string, options: { checked?: boolean } = {}) {
  const id = newId();
  await database.db.insert(files).values({
    id,
    ownerUserId: expertId,
    kind: 'cv',
    storageKey: `test/${id}`,
    contentType: 'text/plain',
    sizeBytes: 8,
    uploadedAt: new Date(),
    checkedAt: options.checked === false ? null : new Date(),
  });
  await database.db
    .update(expertProfiles)
    .set({ cvFileId: id })
    .where(eq(expertProfiles.userId, expertId));
  return id;
}

const welcome = {
  legalName: 'Ada Lovelace',
  phone: '+44 20 7946 0958',
  countryCode: 'GB',
  timezone: 'Europe/London',
  weeklyHoursAvailable: 10,
  headline: 'Clinical pharmacologist, oncology trials',
};

async function addField(expertId: string, domains = ['healthcare']) {
  await database.db
    .update(expertProfiles)
    .set({ domains })
    .where(eq(expertProfiles.userId, expertId));
}

describe('onboarding.status', () => {
  it('refuses signed-out callers and ops users', async () => {
    const signedOut = new TestBrowser(target);
    expect((await signedOut.query('expert', 'onboarding.status')).error?.data.reason).toBe(
      'signed_out',
    );
    const ops = await insertAccount(database.db, 'ops');
    const browser = new TestBrowser(target);
    await browser.signIn('ops', ops.email);
    expect((await browser.query('ops', 'onboarding.status')).error?.data.reason).toBe('wrong_role');
  });

  it('starts a new expert at the CV step with nothing done', async () => {
    const who = await expert();
    expect(await who.status()).toEqual({
      cv: false,
      details: false,
      complete: false,
      done: 0,
      nextStep: 'cv',
      shouldRedirect: true,
    });
  });

  it('resumes at the details step once a checked CV is saved', async () => {
    const who = await expert();
    await giveCv(who.id, { checked: false });
    expect((await who.status())?.cv).toBe(false);
    await giveCv(who.id);
    expect(await who.status()).toEqual({
      cv: true,
      details: false,
      complete: false,
      done: 1,
      nextStep: 'details',
      shouldRedirect: true,
    });
  });

  it('needs every setup detail, including a headline and a field', async () => {
    const who = await expert();
    await giveCv(who.id);
    const saved = await who.browser.mutate('expert', 'experts.saveWelcomeDetails', welcome);
    expect(saved.error).toBeUndefined();
    // Saved details and a headline, but no field yet.
    expect(await who.status()).toMatchObject({ details: false, complete: false, done: 1 });
    await addField(who.id);
    expect(await who.status()).toEqual({
      cv: true,
      details: true,
      complete: true,
      done: 2,
      nextStep: null,
      shouldRedirect: false,
    });
    const [event] = await database.db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.expertId, who.id), eq(events.type, 'expert.details_updated')));
    expect(event?.payload).toEqual({ firstCompletion: true });
  });

  it('counts details without a CV as one of two and sends the expert back to the CV', async () => {
    const who = await expert();
    await addField(who.id);
    await who.browser.mutate('expert', 'experts.saveWelcomeDetails', welcome);
    expect(await who.status()).toEqual({
      cv: false,
      details: true,
      complete: false,
      done: 1,
      nextStep: 'cv',
      shouldRedirect: false,
    });
  });

  it('persists finish later so another visit is not redirected', async () => {
    const who = await expert();
    expect((await who.status())?.shouldRedirect).toBe(true);
    const dismissed = await who.browser.mutate('expert', 'experts.dismissWelcome');
    expect(dismissed.error).toBeUndefined();
    expect(await who.status()).toMatchObject({ complete: false, shouldRedirect: false });
  });

  it('keeps the LinkedIn link and rate the expert saved before', async () => {
    const who = await expert();
    await database.db
      .update(expertProfiles)
      .set({
        linkedinUrl: 'https://www.linkedin.com/in/ada',
        hourlyRateMinor: 9500,
        rateCurrency: 'GBP',
      })
      .where(eq(expertProfiles.userId, who.id));
    await who.browser.mutate('expert', 'experts.saveWelcomeDetails', welcome);
    const [row] = await database.db
      .select()
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, who.id));
    expect(row).toMatchObject({
      linkedinUrl: 'https://www.linkedin.com/in/ada',
      hourlyRateMinor: 9500,
      headline: welcome.headline,
      legalName: welcome.legalName,
    });
  });

  it('refuses a headline that is blank after trimming', async () => {
    const who = await expert();
    const reply = await who.browser.mutate('expert', 'experts.saveWelcomeDetails', {
      ...welcome,
      headline: '   ',
    });
    expect(reply.status).toBe(400);
  });

  it('reports only the signed-in expert', async () => {
    const done = await expert();
    await giveCv(done.id);
    await addField(done.id);
    await done.browser.mutate('expert', 'experts.saveWelcomeDetails', welcome);
    const other = await expert();
    expect((await done.status())?.complete).toBe(true);
    expect((await other.status())?.complete).toBe(false);
  });
});
