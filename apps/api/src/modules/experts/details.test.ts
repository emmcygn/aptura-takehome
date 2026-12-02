import {
  eraseExpertPersonalData,
  events,
  expertProfiles,
  files,
  newId,
  rateLimits,
  users,
} from '@aptura/db';
import { and, eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../../testing/app.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { readApplyProof } from '../../core/pipeline/apply-proof.js';
import { saveDetails } from './details.js';

const database = useTestDatabase();

const validDetails = {
  legalName: 'Ada Lovelace',
  phone: '+44 20 7946 0958',
  countryCode: 'GB',
  timezone: 'Europe/London',
  weeklyHoursAvailable: 10,
  detailsCompletedAt: new Date(),
};

async function insertFile(
  ownerUserId: string,
  options: { kind?: 'cv' | 'document'; checked?: boolean; deleted?: boolean } = {},
) {
  const id = newId();
  await database.db.insert(files).values({
    id,
    ownerUserId,
    kind: options.kind ?? 'cv',
    storageKey: `test/${id}`,
    contentType: 'text/plain',
    sizeBytes: 8,
    uploadedAt: new Date(),
    checkedAt: options.checked === false ? null : new Date(),
  });
  if (options.deleted) {
    await database.db.update(files).set({ deletedAt: new Date() }).where(eq(files.id, id));
  }
  return id;
}

const proof = (expertId: string) =>
  database.db.transaction((tx) => readApplyProof(tx, expertId), {
    isolationLevel: 'read committed',
  });

describe('readApplyProof', () => {
  it('reports nothing for a new expert and for a missing profile', async () => {
    const expert = await insertUser(database.db, 'expert');
    expect(await proof(expert.id)).toEqual({ cvFileId: null, detailsComplete: false });
    expect(await proof(newId())).toEqual({ cvFileId: null, detailsComplete: false });
  });

  it('returns the current CV only when it is the expert’s own, checked, live CV', async () => {
    const expert = await insertUser(database.db, 'expert');
    const other = await insertUser(database.db, 'expert');
    const setCv = (cvFileId: string | null) =>
      database.db
        .update(expertProfiles)
        .set({ cvFileId })
        .where(eq(expertProfiles.userId, expert.id));

    const good = await insertFile(expert.id);
    await setCv(good);
    expect(await proof(expert.id)).toMatchObject({ cvFileId: good });

    // The database refuses some of these links. Bypass its triggers, as a restore or a
    // manual fix could, to prove the reader does not trust the pointer alone.
    for (const bad of [
      await insertFile(expert.id, { checked: false }),
      await insertFile(expert.id, { deleted: true }),
      await insertFile(expert.id, { kind: 'document' }),
    ]) {
      await database.db.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx
          .update(expertProfiles)
          .set({ cvFileId: bad })
          .where(eq(expertProfiles.userId, expert.id));
      });
      expect(await proof(expert.id)).toMatchObject({ cvFileId: null });
    }
    // A foreign file cannot be a current CV: the profile's foreign key forbids it.
    await expect(setCv(await insertFile(other.id))).rejects.toThrow();
  });

  it('needs the first-save time and every required field to be valid', async () => {
    const expert = await insertUser(database.db, 'expert');
    const set = (values: Partial<typeof expertProfiles.$inferInsert>) =>
      database.db.update(expertProfiles).set(values).where(eq(expertProfiles.userId, expert.id));

    await set(validDetails);
    expect(await proof(expert.id)).toMatchObject({ detailsComplete: true });

    const broken: Parameters<typeof set>[0][] = [
      { detailsCompletedAt: null },
      { legalName: '  ' },
      { phone: '12' },
      { countryCode: 'ZZ' },
      { timezone: 'Mars/Base' },
      { weeklyHoursAvailable: null },
    ];
    for (const change of broken) {
      await set(validDetails);
      await set(change);
      expect(await proof(expert.id), JSON.stringify(change)).toMatchObject({
        detailsComplete: false,
      });
    }
  });
});

const input = {
  legalName: 'Ada Lovelace',
  phone: '+44 20 7946 0958',
  countryCode: 'GB',
  timezone: 'Europe/London',
  linkedinUrl: 'https://www.linkedin.com/in/ada',
  weeklyHoursAvailable: 12,
  hourlyRate: { minor: 9500, currency: 'GBP' },
};

let target: TestApp;

beforeEach(async () => {
  target = createTestApp(database.db);
  await database.db.delete(rateLimits);
});

async function expert() {
  const user = await insertAccount(database.db, 'expert');
  const browser = new TestBrowser(target);
  expect((await browser.signIn('expert', user.email)).status).toBe(200);
  return { id: user.id, browser };
}

type Expert = Awaited<ReturnType<typeof expert>>;
const save = (who: Expert, body: unknown = input) =>
  who.browser.mutate('expert', 'experts.saveMyDetails', body);
const mine = (who: Expert) =>
  who.browser.query<{
    details: Record<string, unknown>;
    complete: boolean;
    cv: { state: string; fileId: string | null; uploadedAt: string | null };
  }>('expert', 'experts.myDetails');
const detailEvents = (expertId: string) =>
  database.db
    .select()
    .from(events)
    .where(and(eq(events.expertId, expertId), eq(events.type, 'expert.details_updated')))
    .orderBy(events.occurredAt, events.id);
const profileOf = async (expertId: string) => {
  const [row] = await database.db
    .select()
    .from(expertProfiles)
    .where(eq(expertProfiles.userId, expertId));
  if (row === undefined) throw new Error('no profile');
  return row;
};

describe('experts.myDetails and experts.saveMyDetails access', () => {
  it('refuses signed-out callers and ops users', async () => {
    const signedOut = new TestBrowser(target);
    expect((await signedOut.query('expert', 'experts.myDetails')).error?.data.reason).toBe(
      'signed_out',
    );
    expect((await signedOut.mutate('expert', 'experts.saveMyDetails', input)).status).toBe(401);
    const ops = await insertAccount(database.db, 'ops');
    const browser = new TestBrowser(target);
    await browser.signIn('ops', ops.email);
    expect((await browser.query('ops', 'experts.myDetails')).error?.data.reason).toBe('wrong_role');
    expect((await browser.mutate('ops', 'experts.saveMyDetails', input)).error?.data.reason).toBe(
      'wrong_role',
    );
  });

  it('reads and writes only the signed-in expert, never one named in the input', async () => {
    const [one, two] = [await expert(), await expert()];
    expect((await save(one)).status).toBe(200);
    expect((await mine(two)).data).toEqual({
      details: {
        legalName: null,
        phone: null,
        countryCode: null,
        timezone: null,
        linkedinUrl: null,
        weeklyHoursAvailable: null,
        hourlyRate: null,
      },
      complete: false,
      cv: { state: 'none', fileId: null, uploadedAt: null },
    });
    const result = await save(two, { ...input, expertId: one.id });
    expect(result.error?.data.reason).toBe('invalid_input');
    expect((await profileOf(two.id)).legalName).toBeNull();
  });
});

describe('experts.saveMyDetails', () => {
  it('saves a whole form once, then reads it back', async () => {
    const who = await expert();
    const result = await save(who, { ...input, legalName: '  Ada Lovelace  ' });
    expect(result.data).toEqual({ complete: true });
    expect(await profileOf(who.id)).toMatchObject({
      legalName: 'Ada Lovelace',
      phone: '+44 20 7946 0958',
      phoneNormalized: '442079460958',
      countryCode: 'GB',
      timezone: 'Europe/London',
      linkedinUrl: 'https://www.linkedin.com/in/ada',
      weeklyHoursAvailable: 12,
      hourlyRateMinor: 9500,
      rateCurrency: 'GBP',
      poolStatus: 'active',
      cvFileId: null,
    });
    expect((await profileOf(who.id)).detailsCompletedAt).toBeInstanceOf(Date);
    expect((await detailEvents(who.id)).map(({ payload }) => payload)).toEqual([
      { firstCompletion: true },
    ]);
    expect((await mine(who)).data).toMatchObject({
      details: { ...input, legalName: 'Ada Lovelace' },
      complete: true,
    });
  });

  it('writes nothing when the same values are saved again, even at the same time', async () => {
    const who = await expert();
    await save(who);
    const before = await profileOf(who.id);
    const results = await Promise.all([save(who), save(who), save(who)]);
    expect(results.map(({ data }) => data)).toEqual([
      { complete: true },
      { complete: true },
      { complete: true },
    ]);
    expect(await profileOf(who.id)).toEqual(before);
    expect(await detailEvents(who.id)).toHaveLength(1);
  });

  it('records one change event per change and keeps the first completion time', async () => {
    const who = await expert();
    await save(who);
    const first = (await profileOf(who.id)).detailsCompletedAt;
    expect((await save(who, { ...input, weeklyHoursAvailable: 20 })).data).toEqual({
      complete: true,
    });
    const after = await profileOf(who.id);
    expect(after.weeklyHoursAvailable).toBe(20);
    expect(after.detailsCompletedAt).toEqual(first);
    expect((await detailEvents(who.id)).map(({ payload }) => payload)).toEqual([
      { firstCompletion: true },
      { firstCompletion: false },
    ]);
  });

  it('clears blank optional fields and leaves other owners’ columns alone', async () => {
    const who = await expert();
    await database.db
      .update(expertProfiles)
      .set({ headline: 'Anaesthetist', skills: ['icu'], yearsExperience: 9, poolStatus: 'paused' })
      .where(eq(expertProfiles.userId, who.id));
    await save(who);
    expect((await save(who, { ...input, linkedinUrl: null, hourlyRate: null })).status).toBe(200);
    expect(await profileOf(who.id)).toMatchObject({
      linkedinUrl: null,
      hourlyRateMinor: null,
      rateCurrency: null,
      headline: 'Anaesthetist',
      skills: ['icu'],
      yearsExperience: 9,
      poolStatus: 'paused',
    });
  });

  it('completes a profile that has saved values but no completion time', async () => {
    const who = await expert();
    await database.db
      .update(expertProfiles)
      .set({
        legalName: input.legalName,
        phone: input.phone,
        countryCode: input.countryCode,
        timezone: input.timezone,
        weeklyHoursAvailable: input.weeklyHoursAvailable,
      })
      .where(eq(expertProfiles.userId, who.id));
    expect((await mine(who)).data?.complete).toBe(false);
    await save(who);
    expect((await profileOf(who.id)).detailsCompletedAt).not.toBeNull();
    expect((await mine(who)).data?.complete).toBe(true);
    expect((await detailEvents(who.id)).map(({ payload }) => payload)).toEqual([
      { firstCompletion: true },
    ]);
  });

  it.each([
    ['an empty name', { legalName: '   ' }],
    ['a name over 160 characters', { legalName: 'x'.repeat(161) }],
    ['a short phone', { phone: '1234' }],
    ['a phone with fewer than 5 digits', { phone: '+(12) ab cd' }],
    ['a phone over 40 characters', { phone: '1'.repeat(41) }],
    ['an unassigned country', { countryCode: 'ZZ' }],
    ['a lower-case country', { countryCode: 'gb' }],
    ['a fake time zone', { timezone: 'Mars/Base' }],
    ['a plain offset', { timezone: '+01:00' }],
    ['an http LinkedIn link', { linkedinUrl: 'http://www.linkedin.com/in/ada' }],
    ['a look-alike host', { linkedinUrl: 'https://linkedin.com.evil.test/in/ada' }],
    ['a link with credentials', { linkedinUrl: 'https://linkedin.com@evil.test/in/ada' }],
    ['a blank LinkedIn string', { linkedinUrl: '' }],
    ['negative hours', { weeklyHoursAvailable: -1 }],
    ['169 hours', { weeklyHoursAvailable: 169 }],
    ['fractional hours', { weeklyHoursAvailable: 1.5 }],
    ['a fractional rate', { hourlyRate: { minor: 9.5, currency: 'GBP' } }],
    ['a negative rate', { hourlyRate: { minor: -1, currency: 'GBP' } }],
    ['an unsupported currency', { hourlyRate: { minor: 100, currency: 'XYZ' } }],
    ['a lower-case currency', { hourlyRate: { minor: 100, currency: 'gbp' } }],
    ['a rate without a currency', { hourlyRate: { minor: 100 } }],
    ['an extra field', { headline: 'Surgeon' }],
  ])('refuses %s and saves nothing', async (_name, change) => {
    const who = await expert();
    const result = await save(who, { ...input, ...change });
    expect(result.error?.data.reason).toBe('invalid_input');
    expect((await profileOf(who.id)).legalName).toBeNull();
    expect(await detailEvents(who.id)).toHaveLength(0);
  });

  it.each([
    [
      'suspended',
      async (id: string) =>
        database.db.update(users).set({ status: 'suspended' }).where(eq(users.id, id)),
    ],
    [
      'deactivated',
      async (id: string) =>
        database.db.update(users).set({ status: 'deactivated' }).where(eq(users.id, id)),
    ],
    [
      'pool-blocked',
      async (id: string) =>
        database.db
          .update(expertProfiles)
          .set({ poolStatus: 'blocked' })
          .where(eq(expertProfiles.userId, id)),
    ],
  ])('refuses a %s account with account_blocked and writes nothing', async (_name, block) => {
    const who = await expert();
    await block(who.id);
    // A suspended or deactivated account is also signed out, so call the service directly.
    await expect(
      saveDetails({ db: database.db, env: target.deps.env, deadline: undefined }, who.id, input),
    ).rejects.toMatchObject({ reason: 'account_blocked' });
    expect((await profileOf(who.id)).legalName).toBeNull();
    expect(await detailEvents(who.id)).toHaveLength(0);
  });

  it('tells a pool-blocked expert why over HTTP', async () => {
    const who = await expert();
    await database.db
      .update(expertProfiles)
      .set({ poolStatus: 'blocked' })
      .where(eq(expertProfiles.userId, who.id));
    expect((await save(who)).error?.data.reason).toBe('account_blocked');
  });

  it('reports an erased account as expert_erased and writes nothing', async () => {
    const who = await expert();
    await database.db.transaction((tx) =>
      eraseExpertPersonalData(tx, who.id, { actorUserId: null }),
    );
    await expect(
      saveDetails({ db: database.db, env: target.deps.env, deadline: undefined }, who.id, {
        ...input,
        timezone: 'Europe/London',
      }),
    ).rejects.toMatchObject({ name: 'ExpertErasedError' });
    expect((await profileOf(who.id)).legalName).toBeNull();
    expect(await detailEvents(who.id)).toHaveLength(0);
  });

  it('limits saves per expert', async () => {
    const who = await expert();
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 31; attempt += 1) statuses.push((await save(who)).status);
    expect(statuses.slice(0, 30).every((status) => status === 200)).toBe(true);
    expect(statuses[30]).toBe(429);
  });
});

describe('experts.myDetails CV state', () => {
  it('reports none, ready and unavailable, and never a file that is not the expert’s', async () => {
    const who = await expert();
    const insertCv = async (checked: boolean) => {
      const id = newId();
      await database.db.insert(files).values({
        id,
        ownerUserId: who.id,
        kind: 'cv',
        storageKey: `test/${id}`,
        contentType: 'text/plain',
        sizeBytes: 8,
        uploadedAt: new Date(),
        checkedAt: checked ? new Date() : null,
      });
      await database.db
        .update(expertProfiles)
        .set({ cvFileId: id })
        .where(eq(expertProfiles.userId, who.id));
      return id;
    };
    expect((await mine(who)).data?.cv).toEqual({ state: 'none', fileId: null, uploadedAt: null });
    await insertCv(false);
    expect((await mine(who)).data?.cv).toEqual({
      state: 'unavailable',
      fileId: null,
      uploadedAt: null,
    });
    const ready = await insertCv(true);
    const cv = (await mine(who)).data?.cv;
    expect(cv).toMatchObject({ state: 'ready', fileId: ready });
    expect(typeof cv?.uploadedAt).toBe('string');
  });
});

describe('experts.attachCv access', () => {
  it('refuses signed-out callers, ops users, another expert’s file and extra input', async () => {
    const [owner, other] = [await expert(), await expert()];
    const id = newId();
    await database.db.insert(files).values({
      id,
      ownerUserId: owner.id,
      kind: 'cv',
      storageKey: `test/${id}`,
      contentType: 'text/plain',
      sizeBytes: 8,
      uploadedAt: new Date(),
      checkedAt: new Date(),
    });
    const attach = (who: Expert, body: unknown) =>
      who.browser.mutate<{ status: string; reason?: string }>('expert', 'experts.attachCv', body);
    expect(
      (await new TestBrowser(target).mutate('expert', 'experts.attachCv', { fileId: id })).status,
    ).toBe(401);
    expect((await attach(other, { fileId: id })).data).toEqual({
      status: 'refused',
      reason: 'not_found',
    });
    expect((await attach(other, { fileId: id, expertId: owner.id })).error?.data.reason).toBe(
      'invalid_input',
    );
    expect((await attach(owner, { fileId: id })).data).toMatchObject({
      status: 'attached',
      fileId: id,
    });
    expect((await profileOf(owner.id)).cvFileId).toBe(id);
    expect((await profileOf(other.id)).cvFileId).toBeNull();
    const ops = await insertAccount(database.db, 'ops');
    const browser = new TestBrowser(target);
    await browser.signIn('ops', ops.email);
    expect(
      (await browser.mutate('ops', 'experts.attachCv', { fileId: id })).error?.data.reason,
    ).toBe('wrong_role');
  });
});
