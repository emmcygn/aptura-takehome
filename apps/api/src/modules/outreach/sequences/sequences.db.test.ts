import { CURRENT_PRIVACY_VERSION, CURRENT_TERMS_VERSION } from '@aptura/domain';
import {
  contactSuppressions,
  outboxMessages,
  outreachBuilderTemplateVersions,
  outreachSequenceEnrollments,
  outreachSequenceSends,
  outreachSequences,
  prospects,
  prospectSourceRecords,
  type Db,
} from '@aptura/db';
import { MemoryEmail, type EmailSendResult } from '@aptura/ports';
import { and, eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, insertAccount, TestBrowser, TEST_PASSWORD } from '../../../testing/app.js';
import { useTestDatabase } from '../../../testing/database.js';
import { silentLogger } from '../../../testing/logger.js';
import { seedProspects } from '../demo.js';
import { resolveRoot } from '../identity.js';
import { claimInvite, unsubscribe } from '../outreach.js';
import type { Block } from './blocks.js';
import {
  advanceSequenceClock,
  createSequence,
  deliverSequenceStep,
  enroll,
  getBuilderTemplate,
  getSequence,
  listSequenceEnrollments,
  markReplied,
  queueTemplateTest,
  sendTemplateTest,
  recordLinkOpen,
  runSequenceTick,
  saveBuilderTemplate,
  saveFilter,
  sequenceFunnel,
} from './engine.js';
import { SEED_SEQUENCE_NAME, seedSequences } from './seed.js';

const database = useTestDatabase();
let db: Db;
let ops: { id: string };

const ON = { OUTREACH_SEQUENCES: 'on' } as const;
const env = () => createTestApp(db, { env: ON }).deps.env;
const ctxWith = (email: { send: MemoryEmail['send'] }) => ({
  db,
  env: env(),
  ports: { email } as never,
  log: silentLogger,
});

async function rootOfEmail(email: string): Promise<string> {
  const [record] = await db
    .select({ personId: prospectSourceRecords.personId })
    .from(prospectSourceRecords)
    .where(eq(prospectSourceRecords.emailNorm, email));
  const root = record === undefined ? undefined : await resolveRoot(db, record.personId);
  if (root === undefined) throw new Error(`no person for ${email}`);
  return root;
}

const blocks = (text: string): Block[] => [
  { kind: 'text', text },
  { kind: 'button', label: 'Join', url: '{{inviteLink}}' },
  { kind: 'footer' },
];

let counter = 0;
/** A two-step sequence: step 1 at once, step 2 `delay` days later. */
async function twoStepSequence(
  delay = 2,
  extra: { quietHours?: { startHour: number; endHour: number } } = {},
) {
  counter += 1;
  const versions: string[] = [];
  for (const step of [1, 2]) {
    const saved = await saveBuilderTemplate(db, {
      actorUserId: ops.id,
      name: `Test ${counter} step ${step}`,
      subject: `Step ${step} for {{firstName}}`,
      blocks: blocks(`Hi {{firstName}}, step ${step}.`),
    });
    if (!saved.ok) throw new Error('template not saved');
    versions.push(saved.versionId);
  }
  const created = await createSequence(db, {
    actorUserId: ops.id,
    name: `Sequence ${counter}`,
    maxSteps: 2,
    steps: versions.map((templateVersionId, index) => ({
      templateVersionId,
      delayDays: index === 0 ? 0 : delay,
    })),
    ...extra,
  });
  if (!created.ok) throw new Error(created.problem);
  return created.sequenceId;
}

async function enrollmentOf(sequenceId: string, prospectId: string) {
  const [row] = await db
    .select()
    .from(outreachSequenceEnrollments)
    .where(
      and(
        eq(outreachSequenceEnrollments.sequenceId, sequenceId),
        eq(outreachSequenceEnrollments.prospectId, prospectId),
      ),
    );
  if (row === undefined) throw new Error('not enrolled');
  return row;
}

async function sendsOf(enrollmentId: string) {
  return db
    .select()
    .from(outreachSequenceSends)
    .where(eq(outreachSequenceSends.enrollmentId, enrollmentId))
    .orderBy(outreachSequenceSends.position);
}

beforeAll(async () => {
  db = database.db;
  ops = await insertAccount(db, 'ops');
  await seedProspects(db);
});

describe('builder templates', () => {
  it('saves every edit as a new version and never changes one a step sent', async () => {
    const first = await saveBuilderTemplate(db, {
      actorUserId: ops.id,
      name: 'Versioned',
      subject: 'v1',
      blocks: blocks('First copy'),
    });
    if (!first.ok) throw new Error('not saved');
    const second = await saveBuilderTemplate(db, {
      actorUserId: ops.id,
      templateId: first.templateId,
      name: 'Versioned',
      subject: 'v2',
      blocks: blocks('Second copy'),
    });
    expect(second).toMatchObject({ ok: true, version: 2 });
    const template = await getBuilderTemplate(db, first.templateId);
    expect(template?.versions.map(({ version, subject }) => [version, subject])).toEqual([
      [2, 'v2'],
      [1, 'v1'],
    ]);
    const [v1] = await db
      .select()
      .from(outreachBuilderTemplateVersions)
      .where(eq(outreachBuilderTemplateVersions.id, first.versionId));
    expect(v1?.text).toContain('First copy');
  });

  it('refuses unknown variables and markup without saving anything', async () => {
    const result = await saveBuilderTemplate(db, {
      actorUserId: ops.id,
      name: 'Bad',
      subject: 'Hi {{nickname}}',
      blocks: [{ kind: 'text', text: '<script>x</script>' }, { kind: 'footer' }],
    });
    expect(result).toEqual({
      ok: false,
      problems: [
        { block: null, reason: 'unknown_variable', detail: 'nickname' },
        { block: 0, reason: 'markup_not_allowed' },
      ],
    });
  });
});

describe('test send', () => {
  it('goes only to the redirect inbox, and is refused without one', async () => {
    const saved = await saveBuilderTemplate(db, {
      actorUserId: ops.id,
      name: 'Test send',
      subject: 'Hello {{firstName}}',
      blocks: blocks('Sample copy'),
    });
    if (!saved.ok) throw new Error('not saved');
    expect(await queueTemplateTest(db, {}, { versionId: saved.versionId })).toEqual({
      queued: false,
      reason: 'no_redirect',
    });
    const redirect = { EMAIL_REDIRECT_TO: 'demo-inbox@example.com' };
    expect(await queueTemplateTest(db, redirect, { versionId: saved.versionId })).toEqual({
      queued: true,
    });
    const email = new MemoryEmail();
    await sendTemplateTest(
      { versionId: saved.versionId },
      { ...ctxWith(email), env: { ...env(), ...redirect } },
    );
    expect(email.sent.map(({ to, subject }) => [to, subject])).toEqual([
      ['demo-inbox@example.com', '[test] Hello Lena'],
    ]);
    // Without a redirect inbox the worker sends nothing at all.
    const none = new MemoryEmail();
    await sendTemplateTest({ versionId: saved.versionId }, ctxWith(none));
    expect(none.sent).toHaveLength(0);
  });
});

describe('enrolment', () => {
  it('enrolls live people once and refuses converted or suppressed ones', async () => {
    const sequenceId = await twoStepSequence();
    const lena = await rootOfEmail('marisol.quintaberry@example.com');
    const expert = await insertAccount(db, 'expert');
    const [converted] = await db
      .update(prospects)
      .set({ status: 'converted', expertUserId: expert.id, convertedAt: new Date() })
      .where(eq(prospects.id, await rootOfEmail('mgruiz@example.com')))
      .returning({ id: prospects.id });
    const suppressed = await rootOfEmail('thaddeus@example.com');
    await db.insert(contactSuppressions).values({ prospectId: suppressed, reason: 'manual' });
    const result = await enroll(db, {
      actorUserId: ops.id,
      sequenceId,
      prospectIds: [lena, lena, converted!.id, suppressed],
    });
    expect(
      Object.fromEntries(result.results.map(({ prospectId, outcome }) => [prospectId, outcome])),
    ).toEqual({
      [lena]: 'enrolled',
      [converted!.id]: 'signed_up',
      [suppressed]: 'suppressed',
    });
    const again = await enroll(db, { actorUserId: ops.id, sequenceId, prospectIds: [lena] });
    expect(again.results).toEqual([{ prospectId: lena, outcome: 'already_enrolled' }]);
  });

  it('enrolls everyone a saved filter finds', async () => {
    const sequenceId = await twoStepSequence();
    const filter = await saveFilter(db, {
      actorUserId: ops.id,
      name: 'Windlecombe',
      search: 'Windlecombe',
    });
    const result = await enroll(db, { actorUserId: ops.id, sequenceId, filterId: filter.id! });
    expect(result.results.map(({ outcome }) => outcome)).toEqual(['enrolled']);
  });
});

describe('due steps and sending', () => {
  it('queues each due step once, sends it once, and schedules the next', async () => {
    const sequenceId = await twoStepSequence(2);
    const person = await rootOfEmail('tobias.wrenfield@example.com');
    await enroll(db, { actorUserId: ops.id, sequenceId, prospectIds: [person] });
    const enrollment = await enrollmentOf(sequenceId, person);

    await runSequenceTick(db);
    await runSequenceTick(db); // a second tick finds it already sending
    const [send] = await sendsOf(enrollment.id);
    expect((await sendsOf(enrollment.id)).length).toBe(1);
    const jobs = await db
      .select({ payload: outboxMessages.payload })
      .from(outboxMessages)
      .where(eq(outboxMessages.jobName, 'outreach.send_sequence_step'));
    expect(jobs.map(({ payload }) => payload)).toContainEqual({ sendId: send!.id });
    expect((await enrollmentOf(sequenceId, person)).state).toBe('sending');

    const email = new MemoryEmail();
    await deliverSequenceStep({ sendId: send!.id }, ctxWith(email));
    await deliverSequenceStep({ sendId: send!.id }, ctxWith(email)); // redelivery
    expect(email.sent).toHaveLength(1);
    const [message] = email.sent as ((typeof email.sent)[number] & {
      headers?: Record<string, string>;
      idempotencyKey?: string;
    })[];
    expect(message?.subject).toBe('Step 1 for Tobias');
    expect(message?.idempotencyKey).toBe(`outreach-sequence:${send!.id}`);
    expect(message?.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(message?.html).toContain('/api/outreach/open/');

    const after = await enrollmentOf(sequenceId, person);
    expect(after).toMatchObject({ state: 'active', nextStep: 2 });
    // Step 2 is two days out: a tick now does nothing.
    await runSequenceTick(db);
    expect(await sendsOf(enrollment.id)).toHaveLength(1);
    await advanceSequenceClock(db, env(), { sequenceId, days: 2 });
    await runSequenceTick(db);
    expect(await sendsOf(enrollment.id)).toHaveLength(2);
  });

  it('sends at most one step per person per day', async () => {
    const sequenceId = await twoStepSequence(0);
    const person = await rootOfEmail('ingrid.sorrelhaven@example.com');
    await enroll(db, { actorUserId: ops.id, sequenceId, prospectIds: [person] });
    const enrollment = await enrollmentOf(sequenceId, person);
    await runSequenceTick(db);
    const [send] = await sendsOf(enrollment.id);
    await deliverSequenceStep({ sendId: send!.id }, ctxWith(new MemoryEmail()));
    // Step 2 has no delay, but step 1 went out under a day ago.
    await runSequenceTick(db);
    expect(await sendsOf(enrollment.id)).toHaveLength(1);
    const deferred = await enrollmentOf(sequenceId, person);
    expect(deferred.state).toBe('active');
    expect(deferred.nextDueAt!.getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
  });

  it("waits out quiet hours in the person's zone", async () => {
    const hour = new Date().getUTCHours();
    const sequenceId = await twoStepSequence(2, {
      quietHours: { startHour: hour, endHour: (hour + 1) % 24 },
    });
    const person = await rootOfEmail('ottilie.b@example.com');
    await enroll(db, { actorUserId: ops.id, sequenceId, prospectIds: [person] });
    await db
      .update(outreachSequenceEnrollments)
      .set({ timeZone: 'UTC' })
      .where(eq(outreachSequenceEnrollments.sequenceId, sequenceId));
    const enrollment = await enrollmentOf(sequenceId, person);
    await runSequenceTick(db);
    expect(await sendsOf(enrollment.id)).toHaveLength(0);
    const deferred = await enrollmentOf(sequenceId, person);
    expect(deferred.nextDueAt!.getUTCMinutes()).toBe(0);
    expect(deferred.nextDueAt!.getUTCHours()).toBe((hour + 1) % 24);
  });

  it('never resends an unknown outcome and retries a retryable refusal', async () => {
    const sequenceId = await twoStepSequence();
    const [unknownPerson, retryPerson] = [
      await rootOfEmail('robert.chen@example.com'),
      await rootOfEmail('jalvarez@example.com'),
    ];
    await enroll(db, {
      actorUserId: ops.id,
      sequenceId,
      prospectIds: [unknownPerson, retryPerson],
    });
    await runSequenceTick(db);
    const unknownEnrollment = await enrollmentOf(sequenceId, unknownPerson);
    const [unknownSend] = await sendsOf(unknownEnrollment.id);
    const unknown = {
      sent: 0,
      send: async (): Promise<EmailSendResult> => {
        unknown.sent += 1;
        return { status: 'unknown', reason: 'timeout' } as EmailSendResult;
      },
    };
    await deliverSequenceStep({ sendId: unknownSend!.id }, ctxWith(unknown));
    await deliverSequenceStep({ sendId: unknownSend!.id }, ctxWith(unknown));
    expect(unknown.sent).toBe(1);
    expect(await enrollmentOf(sequenceId, unknownPerson)).toMatchObject({
      state: 'stopped',
      stopReason: 'unknown_outcome',
    });

    const retryEnrollment = await enrollmentOf(sequenceId, retryPerson);
    const [retrySend] = await sendsOf(retryEnrollment.id);
    const limited = {
      send: async (): Promise<EmailSendResult> => ({
        status: 'not_accepted',
        retryable: true,
        reason: 'rate_limited',
      }),
    };
    await expect(deliverSequenceStep({ sendId: retrySend!.id }, ctxWith(limited))).rejects.toThrow(
      /not accepted/,
    );
    const email = new MemoryEmail();
    await deliverSequenceStep({ sendId: retrySend!.id }, ctxWith(email));
    expect(email.sent).toHaveLength(1);
  });

  it('does nothing with the flag off', async () => {
    const sequenceId = await twoStepSequence();
    const person = await rootOfEmail('daniel.price@example.com');
    const enrolled = await enroll(db, { actorUserId: ops.id, sequenceId, prospectIds: [person] });
    expect(enrolled.results[0]?.outcome).toBe('enrolled');
    await runSequenceTick(db);
    const [send] = await sendsOf((await enrollmentOf(sequenceId, person)).id);
    const email = new MemoryEmail();
    await deliverSequenceStep(
      { sendId: send!.id },
      { db, env: createTestApp(db).deps.env, ports: { email } as never, log: silentLogger },
    );
    expect(email.sent).toHaveLength(0);
    const [untouched] = await sendsOf((await enrollmentOf(sequenceId, person)).id);
    expect(untouched?.sendAttemptedAt).toBeNull();
  });
});

describe('stop rules through the links', () => {
  async function sentTo(emailAddress: string) {
    const sequenceId = await twoStepSequence();
    const person = await rootOfEmail(emailAddress);
    await enroll(db, { actorUserId: ops.id, sequenceId, prospectIds: [person] });
    await runSequenceTick(db);
    const [send] = await sendsOf((await enrollmentOf(sequenceId, person)).id);
    const email = new MemoryEmail();
    await deliverSequenceStep({ sendId: send!.id }, ctxWith(email));
    const token = /\/api\/outreach\/open\/([A-Za-z0-9_-]{43})/.exec(email.sent[0]?.text ?? '')?.[1];
    if (token === undefined) throw new Error('no invite link');
    return { sequenceId, person, token };
  }

  it('a sign-up from the link links the person and stops the sequence', async () => {
    const { sequenceId, person, token } = await sentTo('dprice.neuro@example.com');
    await recordLinkOpen(db, token);
    await recordLinkOpen(db, token);
    const browser = new TestBrowser(createTestApp(db, { env: ON }));
    await browser.mutate('expert', 'auth.signUp', {
      email: 'price.joined@example.com',
      password: TEST_PASSWORD,
      fullName: 'Daniel Price',
      termsVersion: CURRENT_TERMS_VERSION,
      privacyVersion: CURRENT_PRIVACY_VERSION,
    });
    const claim = await browser.mutate<{ linked: boolean }>('expert', 'outreach.claimInvite', {
      token,
    });
    expect(claim.data).toEqual({ linked: true });
    expect(await enrollmentOf(sequenceId, person)).toMatchObject({
      state: 'stopped',
      stopReason: 'signed_up',
    });
    const funnel = await sequenceFunnel(db, sequenceId);
    expect(funnel).toMatchObject({ enrolled: 1, openedLink: 1, signedUp: 1 });
    expect(funnel.sentByStep).toEqual([{ position: 1, sent: 1, unknown: 0 }]);
    expect(funnel.stopped).toEqual([{ reason: 'signed_up', count: 1 }]);
  });

  it('the unsubscribe link suppresses the person and stops every sequence', async () => {
    const { sequenceId, person, token } = await sentTo('maria.gonzalez@example.com');
    await unsubscribe(db, token, { sequences: true });
    expect(await enrollmentOf(sequenceId, person)).toMatchObject({
      state: 'stopped',
      stopReason: 'unsubscribed',
    });
    const [row] = await db
      .select({ reason: contactSuppressions.reason })
      .from(contactSuppressions)
      .where(eq(contactSuppressions.prospectId, person));
    expect(row?.reason).toBe('unsubscribed');
  });

  it('ignores sequence tokens with the flag off', async () => {
    const { person, token } = await sentTo('p.fernsby@example.com');
    await unsubscribe(db, token);
    const [row] = await db
      .select()
      .from(contactSuppressions)
      .where(eq(contactSuppressions.prospectId, person));
    expect(row).toBeUndefined();
    const expert = await insertAccount(db, 'expert');
    expect(await claimInvite(db, { expertId: expert.id, token })).toEqual({ linked: false });
  });

  it('a logged reply stops the person in every sequence', async () => {
    const { sequenceId, person } = await sentTo('priya.fernsby@example.com');
    const enrollment = await enrollmentOf(sequenceId, person);
    await markReplied(db, { actorUserId: ops.id, enrollmentId: enrollment.id });
    expect(await enrollmentOf(sequenceId, person)).toMatchObject({
      state: 'stopped',
      stopReason: 'replied',
    });
    const view = await listSequenceEnrollments(db, { sequenceId });
    expect(view.items[0]).toMatchObject({ stopReason: 'replied', sent: 1 });
    expect(view.total).toEqual({ count: view.items.length, exact: true });
    const stopped = await listSequenceEnrollments(db, { sequenceId, state: 'stopped' });
    expect(stopped.items.every((row) => row.state === 'stopped')).toBe(true);
  });
});

describe('seed', () => {
  it('adds one three-step sequence, once', async () => {
    await seedSequences(db);
    await seedSequences(db);
    const rows = await db
      .select({ id: outreachSequences.id })
      .from(outreachSequences)
      .where(eq(outreachSequences.name, SEED_SEQUENCE_NAME));
    expect(rows).toHaveLength(1);
    const view = await getSequence(db, rows[0]!.id);
    expect(view?.steps.map(({ position, delayDays }) => [position, delayDays])).toEqual([
      [1, 0],
      [2, 3],
      [3, 4],
    ]);
    expect(view).toMatchObject({ maxSteps: 3, quietStartHour: 21, quietEndHour: 8 });
  });
});
