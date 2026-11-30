import { defineConfig } from 'drizzle-kit';

// Only `generate` goes through drizzle-kit, and it needs no database
// connection. Migrations are applied by `src/cli/migrate.ts`.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema/index.ts',
  out: './migrations',
  migrations: { prefix: 'timestamp' },
});
