import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { intakeRecords, intakeSourceLinks, prospects, prospectSources } from './schema/index.js';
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

const key = (value: string) => createHash('sha256').update(value).digest('hex');

const record = (fields: Partial<typeof intakeRecords.$inferInsert> = {}) =>
  db
    .insert(intakeRecords)
    .values({
      source: 'webhook',
      sourceRecordKey: key(crypto.randomUUID()),
      schemaVersion: 1,
      receivedAt: new Date(),
      status: 'quarantined',
      ...fields,
    })
    .returning();

describe('intake_records', () => {
  it('saves one row per source and record ID', async () => {
    const sourceRecordKey = key('wh-1');
    await record({ sourceRecordKey });
    expect(await rejectionOf(record({ sourceRecordKey }))).toEqual({
      code: SQLSTATE.uniqueViolation,
      constraint: 'intake_records_source_key_unique',
    });
    // The same ID from another source is a different record.
    await record({ sourceRecordKey, source: 'csv' });
  });

  it('keeps only a hash of the record ID and only known sources', async () => {
    expect(await rejectionOf(record({ sourceRecordKey: 'wh-raw-id' }))).toEqual({
      code: SQLSTATE.checkViolation,
      constraint: 'intake_records_key_check',
    });
    expect(await rejectionOf(record({ source: 'scraper' as unknown as 'csv' }))).toEqual({
      code: SQLSTATE.checkViolation,
      constraint: 'intake_records_source_check',
    });
  });

  it('holds a candidate only while queued and a payload only while quarantined', async () => {
    expect(await rejectionOf(record({ status: 'imported', candidate: { a: 1 } }))).toEqual({
      code: SQLSTATE.checkViolation,
      constraint: 'intake_records_held_check',
    });
    expect(await rejectionOf(record({ status: 'queued', heldPayload: { a: 1 } }))).toEqual({
      code: SQLSTATE.checkViolation,
      constraint: 'intake_records_held_check',
    });
    // Imported means a prospect exists.
    expect(await rejectionOf(record({ status: 'imported' }))).toEqual({
      code: SQLSTATE.checkViolation,
      constraint: 'intake_records_held_check',
    });
    const [person] = await db.insert(prospects).values({ displayName: 'Ada Example' }).returning();
    await record({ status: 'imported', prospectId: person?.id });
    await record({ status: 'queued', candidate: { name: {} } });
    await record({ status: 'quarantined', heldPayload: { name: 'x' } });
  });

  it('caps what it holds', async () => {
    expect(await rejectionOf(record({ heldPayload: { blob: 'x'.repeat(40_000) } }))).toEqual({
      code: SQLSTATE.checkViolation,
      constraint: 'intake_records_size_check',
    });
  });
});

describe('intake_source_links', () => {
  it('links each intake source to one prospect source', async () => {
    const [source] = await db
      .insert(prospectSources)
      .values({ kind: 'agent_run', label: 'Intake: webhook' })
      .returning();
    if (source === undefined) throw new Error('no source');
    await db.insert(intakeSourceLinks).values({ source: 'webhook', prospectSourceId: source.id });
    expect(
      await rejectionOf(
        db.insert(intakeSourceLinks).values({ source: 'csv', prospectSourceId: source.id }),
      ),
    ).toEqual({
      code: SQLSTATE.uniqueViolation,
      constraint: 'intake_source_links_prospect_source_unique',
    });
  });
});
