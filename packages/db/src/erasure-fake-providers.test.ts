import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import type { Tx } from './client.js';
import { eraseFakeProviderStates } from './erasure-fake-providers.js';
import type { fakePdfArtifacts } from './schema/index.js';
import type { PgInsertValue } from 'drizzle-orm/pg-core';

it.each([60_000, -60_000])(
  'writes database clock SQL when only Node is skewed by %s ms',
  async (offset) => {
    const key = 'document/contracts/evicted.pdf';
    const insert = vi.fn<(rows: PgInsertValue<typeof fakePdfArtifacts>[]) => unknown>(() => ({
      onConflictDoNothing: async () => [],
    }));
    const tx = {
      delete: () => ({
        where: () => ({
          returning: async () => [{ ref: 'fake-env-test', value: { signedPdfKey: key } }],
        }),
      }),
      select: () => ({ from: () => ({ where: () => [] }) }),
      update: () => ({ set: () => ({ where: () => ({ returning: async () => [] }) }) }),
      insert: () => ({ values: insert }),
    } as unknown as Tx;
    vi.setSystemTime(Date.now() + offset);
    try {
      expect(await eraseFakeProviderStates(tx, '018fc1b0-7c01-71d0-8000-000000000001')).toEqual([
        key,
      ]);
      const orphan = insert.mock.calls[0]?.[0][0];
      expect(orphan).toBeDefined();
      const dialect = new PgDialect();
      for (const value of [orphan?.uploadUntil, orphan?.nextCleanupAt]) {
        expect(value).toHaveProperty('queryChunks');
        if (value && 'getSQL' in value) {
          expect(dialect.sqlToQuery(value.getSQL())).toMatchObject({
            sql: 'clock_timestamp()',
            params: [],
          });
        }
      }
    } finally {
      vi.useRealTimers();
    }
  },
);
