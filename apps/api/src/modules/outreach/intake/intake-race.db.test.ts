import { intakeSourceLinks, prospectSources, type Db } from '@aptura/db';
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from '../../../testing/app.js';
import { useTestDatabase } from '../../../testing/database.js';
import { ADAPTERS } from './sources.js';
import { receive } from './gate.js';
import { importIntakeRecord } from './importer.js';

/*
 * Real Postgres. The first two imports from one source used to race on the
 * intake_source_links primary key (23505) and only went through on a redelivery.
 */

const database = useTestDatabase();
let db: Db;

const webhook = (sourceRecordId: string) => ({
  source: 'webhook' as const,
  sourceRecordId,
  receivedAt: new Date().toISOString(),
  schemaVersion: 1,
  payload: ADAPTERS.webhook.samples.valid,
});

beforeAll(() => {
  db = database.db;
  createTestApp(db);
});

describe('first imports from one source, in parallel', () => {
  it('both succeed with no error, and one link row exists', async () => {
    const outcomes = await receive(db, [webhook('race-a'), webhook('race-b')], null);
    const ids = outcomes.map((outcome) => outcome.intakeRecordId!);
    expect(ids).toHaveLength(2);

    const results = await Promise.allSettled(ids.map((id) => importIntakeRecord(db, id)));
    expect(results).toEqual([
      { status: 'fulfilled', value: 'imported' },
      { status: 'fulfilled', value: 'imported' },
    ]);

    const links = await db
      .select()
      .from(intakeSourceLinks)
      .where(eq(intakeSourceLinks.source, 'webhook'));
    expect(links).toHaveLength(1);
    // The loser's prospect source was rolled back with its savepoint.
    const gatewaySources = await db
      .select({ id: prospectSources.id })
      .from(prospectSources)
      .where(eq(prospectSources.label, `Intake gateway: ${ADAPTERS.webhook.label}`));
    expect(gatewaySources).toEqual([{ id: links[0]!.prospectSourceId }]);
  });
});
