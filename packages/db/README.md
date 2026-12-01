# @aptura/db

Schema, migrations, seed and database client. The design and the reasoning behind it are
in [`docs/data-model.md`](../../docs/data-model.md).

## Commands

Run from the repository root. Like the apps, they get their settings from `loadEnv()` in
`@aptura/config`. In development that reads `.env`, or `.env.example` if there is no `.env`,
and never overrides a variable that is already set. In production it reads no file, and
`NODE_ENV=production` must be set.

| Command            | What it does                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `pnpm db:generate` | Writes a new migration from changes in `src/schema/*.ts`. Needs no database.                               |
| `pnpm db:migrate`  | Applies migrations that have not run yet.                                                                  |
| `pnpm db:seed`     | Fills an empty database with demo data. Does nothing if it is already there.                               |
| `pnpm db:reset`    | Drops every table, migrates and seeds. Safe to repeat. Refuses to run (as does `db:seed`) in `production`. |

After the unmerged `platform_tables` migration is regenerated, developers with an
existing **local development database** must run `pnpm db:reset`. Confirm the configured
database is your own disposable local instance before running the command. Shared databases
must use the deployment migration process.

## Seed logins

Every account uses the password in `SEED_PASSWORD` (see `.env.example`).

| Role   | Email                         | Where the account is in the pipeline                |
| ------ | ----------------------------- | --------------------------------------------------- |
| ops    | `olivia.park@aptura.test`     | Ops user                                            |
| ops    | `marcus.reid@aptura.test`     | Ops user                                            |
| expert | `amara.okafor@example.com`    | `draft`: signed up, nothing uploaded                |
| expert | `benedikt.larsen@example.com` | `submitted`: CV and details done                    |
| expert | `chiara.romano@example.com`   | `in_assessment`: quiz in progress                   |
| expert | `dev.malhotra@example.com`    | `in_assessment`: written answer waiting for review  |
| expert | `elena.petrova@example.com`   | `passed`: waiting for an offer                      |
| expert | `farid.haddad@gmail.com`      | `declined`: failed the quiz                         |
| expert | `grace.nakamura@example.com`  | `offered`: offer sent, not answered                 |
| expert | `hugo.almeida@example.com`    | `onboarding`: identity check in progress            |
| expert | `ines.castillo@example.com`   | `ready`: in the talent pool, one past project       |
| expert | `jonas.weber@example.com`     | `staffed`, plus a second application carried over   |
| expert | `keiko.tanaka@example.com`    | `staffed`                                           |
| expert | `faridhaddad+apply@gmail.com` | `withdrawn`: duplicate of Farid, flagged for review |

## Using it

```ts
import { createDb, newId, applications, type Application, type Tx } from '@aptura/db';

const db = createDb(env.DATABASE_URL);
await db.transaction(async (tx: Tx) => {
  await tx.insert(applications).values({ expertId, jobId }); // id defaults to newId()
});
await db.$client.end();
```

- Tables, row types (`Application`, `NewApplication`, …) and value lists
  (`APPLICATION_STATUSES`, …) are also exported from `@aptura/db/schema`.
- Browser code imports value lists from `@aptura/db/enums`, which has no dependencies.
  Anything else in this package pulls in the Postgres driver.
- `seed(db, { password })` lives in `@aptura/db/seed`, so servers do not load the
  password hasher just by importing the client.
- Inserting a user with role `expert` creates their `expert_profiles` row. Fill it with
  `UPDATE`, never `INSERT`.
- `users.email_normalized` and `expert_profiles.phone_normalized` are computed by the
  database. Do not set them.
- Write descending indexes as `.desc().nullsFirst()` (see the data model doc for why).
- Rows that repeat a parent's key must agree with it (composite foreign keys):
  `application_steps` needs `jobId`, an attempt on a step needs `applicationId` as well as
  `applicationStepId`, a contract needs `templateId` as well as `templateVersionId`.
- Tags (`skills`, `domains`, `required_*`) must be lower-case, trimmed and unique, or the
  insert fails.
- The database enforces the attempt limit. Catch SQLSTATE `23514` with constraint
  `assessment_attempts_max_attempts`; do not count attempts yourself.
- Page `events` by `(occurred_at DESC, id DESC)`; events from one transaction share a
  timestamp.
- To erase a person, call `eraseExpertPersonalData(tx, expertId, { actorUserId })`, then
  delete the S3 objects it returns.

## Tests

`pnpm --filter @aptura/db test` runs against real Postgres. Each run creates its own
database (`aptura_test_<id>`) on the server in `DATABASE_URL`, migrates it and drops it
afterwards. `events` cannot be truncated or deleted from (it is append-only), so tests
isolate with a fresh database rather than by cleaning tables. Other packages can do the same:

```ts
import { createTestDatabase, loadTestEnv } from '@aptura/db/testing';

const database = await createTestDatabase(loadTestEnv().DATABASE_URL);
// ... createDb(database.url) ...
await database.drop();
```

## Adding tables (feature teams)

Add a file under `src/schema/`, export it from `src/schema/index.ts`, run
`pnpm db:generate`, and commit the new migration file. Reference core tables by foreign
key; do not alter them. Every foreign key needs an index and an explicit `onDelete`
(a test fails otherwise). Triggers and functions go in a hand-written migration:
`pnpm --filter @aptura/db exec drizzle-kit generate --custom --name=<what>`.

- A table with `updated_at` needs its own `set_updated_at` trigger (a test fails otherwise).
- An index on a table that already has data goes in its own migration file that starts with
  `-- aptura:no-transaction` and uses `CREATE INDEX CONCURRENTLY IF NOT EXISTS`.
- After rebasing onto someone else's migration, delete your generated migration and
  snapshot, restore `migrations/meta/_journal.json` from the base branch and generate again.
- Never edit a migration that has been applied anywhere; `db:migrate` refuses to continue.
