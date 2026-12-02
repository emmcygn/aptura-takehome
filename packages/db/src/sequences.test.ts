import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import {
  outreachBuilderTemplates,
  outreachBuilderTemplateVersions,
  outreachSequenceEnrollments,
  outreachSequenceSends,
  outreachSequences,
  outreachSequenceSteps,
  prospects,
} from './schema/index.js';
import { rejectionOf, SQLSTATE } from './testing/fixtures.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';

let database: TestDatabase;
let db: Db;

beforeAll(async () => {
  database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  db = createDb(database.url);
});

afterAll(async () => {
  await db?.$client.end();
  await database?.drop();
});

async function fixture() {
  const [template] = await db
    .insert(outreachBuilderTemplates)
    .values({ name: `T ${crypto.randomUUID()}` })
    .returning();
  const [version] = await db
    .insert(outreachBuilderTemplateVersions)
    .values({
      templateId: template!.id,
      version: 1,
      subject: 'Hi',
      blocks: [],
      html: '<p></p>',
      text: '',
    })
    .returning();
  const [sequence] = await db
    .insert(outreachSequences)
    .values({ name: `S ${crypto.randomUUID()}`, maxSteps: 2 })
    .returning();
  const [prospect] = await db.insert(prospects).values({ displayName: 'Made Up' }).returning();
  return { version: version!, sequence: sequence!, prospect: prospect! };
}

describe('outreach sequences', () => {
  it('keeps one version number per template and one step per position', async () => {
    const { version, sequence } = await fixture();
    expect(
      await rejectionOf(
        db.insert(outreachBuilderTemplateVersions).values({
          templateId: version.templateId,
          version: 1,
          subject: 'Again',
          blocks: [],
          html: '',
          text: '',
        }),
      ),
    ).toEqual({
      code: SQLSTATE.uniqueViolation,
      constraint: 'outreach_builder_template_versions_unique',
    });
    await db.insert(outreachSequenceSteps).values({
      sequenceId: sequence.id,
      position: 1,
      templateVersionId: version.id,
      delayDays: 0,
    });
    expect(
      await rejectionOf(
        db.insert(outreachSequenceSteps).values({
          sequenceId: sequence.id,
          position: 1,
          templateVersionId: version.id,
          delayDays: 2,
        }),
      ),
    ).toEqual({
      code: SQLSTATE.uniqueViolation,
      constraint: 'outreach_sequence_steps_position_unique',
    });
  });

  it('needs both quiet hours or neither', async () => {
    expect(
      await rejectionOf(
        db.insert(outreachSequences).values({ name: 'Q', maxSteps: 1, quietStartHour: 21 }),
      ),
    ).toEqual({ code: SQLSTATE.checkViolation, constraint: 'outreach_sequences_quiet_check' });
  });

  it('enrolls a person once, and a stopped enrollment needs a reason', async () => {
    const { sequence, prospect } = await fixture();
    const values = { sequenceId: sequence.id, prospectId: prospect.id, nextDueAt: new Date() };
    const [enrollment] = await db.insert(outreachSequenceEnrollments).values(values).returning();
    expect(await rejectionOf(db.insert(outreachSequenceEnrollments).values(values))).toEqual({
      code: SQLSTATE.uniqueViolation,
      constraint: 'outreach_sequence_enrollments_unique',
    });
    expect(
      await rejectionOf(
        db.insert(outreachSequenceEnrollments).values({
          sequenceId: (await fixture()).sequence.id,
          prospectId: prospect.id,
          state: 'stopped',
          endedAt: new Date(),
        }),
      ),
    ).toEqual({
      code: SQLSTATE.checkViolation,
      constraint: 'outreach_sequence_enrollments_stop_check',
    });
    expect(enrollment?.state).toBe('active');
  });

  it('sends each step of an enrollment once', async () => {
    const { version, sequence, prospect } = await fixture();
    const [enrollment] = await db
      .insert(outreachSequenceEnrollments)
      .values({ sequenceId: sequence.id, prospectId: prospect.id, state: 'sending' })
      .returning();
    const send = {
      enrollmentId: enrollment!.id,
      position: 1,
      templateVersionId: version.id,
      prospectId: prospect.id,
    };
    await db.insert(outreachSequenceSends).values(send);
    expect(await rejectionOf(db.insert(outreachSequenceSends).values(send))).toEqual({
      code: SQLSTATE.uniqueViolation,
      constraint: 'outreach_sequence_sends_step_unique',
    });
    expect(
      await rejectionOf(
        db.insert(outreachSequenceSends).values({ ...send, position: 2, sentAt: new Date() }),
      ),
    ).toEqual({ code: SQLSTATE.checkViolation, constraint: 'outreach_sequence_sends_sent_check' });
  });
});
