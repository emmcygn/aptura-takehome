import { sql } from 'drizzle-orm';
import type { Db } from './client.js';

/**
 * Drop everything the migrations created: all tables and functions in
 * `public`, and Drizzle's bookkeeping schema. Extensions are kept, because
 * re-creating `vector` needs a superuser.
 *
 * Local reset and disposable tests only. The CLI refuses to call this in production.
 */
export async function wipeDatabase(db: Db): Promise<void> {
  await db.execute(sql`
    DO $$
    DECLARE
      item record;
    BEGIN
      FOR item IN
        SELECT tablename FROM pg_tables WHERE schemaname = 'public'
      LOOP
        EXECUTE format('DROP TABLE IF EXISTS public.%I CASCADE', item.tablename);
      END LOOP;

      FOR item IN
        SELECT p.oid::regprocedure AS signature
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e'
          )
      LOOP
        EXECUTE 'DROP FUNCTION IF EXISTS ' || item.signature || ' CASCADE';
      END LOOP;
    END
    $$;
  `);
  await db.execute(sql`DROP SCHEMA IF EXISTS drizzle CASCADE`);
}
