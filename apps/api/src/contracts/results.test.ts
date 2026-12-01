import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { currentAssessmentResultsSql } from './results.js';

const dialect = new PgDialect();
const expertId = '00000000-0000-0000-0000-000000000001';
const assessmentId = '00000000-0000-0000-0000-000000000002';

describe('composable current assessment results', () => {
  it('binds filters within a caller statement and accepts a database clock', () => {
    const selection = currentAssessmentResultsSql({
      asOf: sql`statement_timestamp()`,
      expertIds: [expertId],
      assessmentIds: [assessmentId],
    });
    const query = dialect.sqlToQuery(sql`SELECT r.* FROM (${selection}) r`);
    expect(query.sql).toContain('statement_timestamp()');
    expect(query.sql).not.toContain(expertId);
    expect(query.sql).not.toContain(assessmentId);
    expect(query.params).toEqual([expertId, assessmentId]);
  });

  it('treats an explicit empty filter as no matches', () => {
    const query = dialect.sqlToQuery(
      currentAssessmentResultsSql({ asOf: new Date(0), assessmentIds: [] }),
    );
    expect(query.sql).toMatch(/\bfalse\b/i);
  });
});
