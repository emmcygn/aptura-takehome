import { sql } from 'drizzle-orm';
import migrations from '../../../../../packages/db/migrations/meta/_journal.json' with { type: 'json' };
import type { AppDeps } from '../../deps.js';
import { validateModuleHooks } from '../module-hooks.js';

const PROBE_TIMEOUT_MS = 2_000;
const requiredMigrations = sql.join(
  migrations.entries.map(({ when }) => sql`${when}::bigint`),
  sql`, `,
);
const probes = new WeakMap<AppDeps['db'], Promise<boolean>>();

export interface Readiness {
  ready: boolean;
  checks: { database: boolean };
}

/**
 * Require all migrations shipped with this build. Additional migrations are
 * compatible with this check, so additive migrations can precede a rolling
 * deployment. Use the migrator to verify hashes and serialize schema changes.
 */
export async function checkReadiness(
  deps: AppDeps,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<Readiness> {
  validateModuleHooks();
  let probe = probes.get(deps.db);
  if (probe === undefined) {
    probe = Promise.resolve()
      .then(async () => {
        const [row] = await deps.db.execute<{ compatible: boolean }>(sql`
        SELECT (
          SELECT count(DISTINCT created_at) FROM drizzle.__drizzle_migrations
          WHERE created_at IN (${requiredMigrations})
        ) = ${migrations.entries.length}
          AND to_regclass('public.sessions') IS NOT NULL
          AND to_regclass('public.recovery_leases') IS NOT NULL
          AND to_regclass('public.rate_limits') IS NOT NULL
          AND to_regclass('public.upload_objects') IS NOT NULL
          AND to_regclass('public.expert_cv_attachments') IS NOT NULL
          AND to_regclass('public.fake_operations') IS NOT NULL
          AND to_regclass('public.fake_provider_states') IS NOT NULL
          AND to_regclass('public.fake_pdf_artifacts') IS NOT NULL
          AND to_regclass('public.processed_jobs') IS NOT NULL
          AND to_regclass('public.job_dedupe_keys') IS NOT NULL
          AND to_regclass('public.outbox_messages') IS NOT NULL AS compatible
      `);
        return row?.compatible === true;
      })
      .catch(() => false)
      .finally(() => {
        probes.delete(deps.db);
      });
    probes.set(deps.db, probe);
  }
  // Concurrent probes share one query. The runtime pool closes a silent socket
  // even if the caller has already received a failed readiness result.
  let timer: NodeJS.Timeout | undefined;
  try {
    const database = await Promise.race([
      probe,
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    return { ready: database, checks: { database } };
  } finally {
    clearTimeout(timer);
  }
}
