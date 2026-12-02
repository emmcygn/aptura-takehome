# Data model

Owner: data engineering. Source of truth for the tables is `packages/db/src/schema/*.ts`;
the SQL that ships is `packages/db/migrations/*.sql`. This document explains what each
table is for and why it is shaped the way it is.

Postgres 16 with `vector` (pgvector), `citext` and `pg_trgm`.

## Contents

1. [Rules that apply to every table](#rules-that-apply-to-every-table)
2. [ER diagram](#er-diagram)
3. [Tables](#tables)
4. [Database functions and triggers](#database-functions-and-triggers)
5. [Deletion, erasure and retention](#deletion-erasure-and-retention)
6. [PII map](#pii-map)
7. [Search and timeline query plans](#search-and-timeline-query-plans)
8. [How feature teams extend the model](#how-feature-teams-extend-the-model)
9. [Migrations](#migrations)
10. [Roles and grants](#roles-and-grants)
11. [Invariants the database does not enforce](#invariants-the-database-does-not-enforce)
12. [Seed data](#seed-data)
13. [Review decisions](#review-decisions)

## Rules that apply to every table

| Rule                  | Choice                                                                                                     | Why                                                                                                                                                                                                                                                                                                            |
| --------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Primary keys          | `uuid`, UUIDv7 generated in the app by `newId()`                                                           | Time-ordered, so B-tree inserts stay at the right edge of the index (no page splits across the whole index as with UUIDv4), and ids can be created before the insert (needed for S3 keys and events written in the same transaction). No DB default on purpose: a row without an app-made id is a bug.         |
| Timestamps            | `timestamptz`, UTC, `created_at` on every table, `updated_at` on mutable ones                              | `updated_at` is set by the `set_updated_at()` trigger so raw SQL and ORM writes behave the same.                                                                                                                                                                                                               |
| Money                 | `integer` minor units + `char(3)` ISO 4217 code, always as a pair                                          | No floats. `integer` holds up to 21,474,836.47 in a 2-decimal currency, enough for a rate. Checks force "both or neither" and upper-case codes.                                                                                                                                                                |
| Enumerated values     | `text` + `CHECK (col IN (...))`, not Postgres `ENUM` types                                                 | Adding a value is `DROP CONSTRAINT` + `ADD CONSTRAINT ... NOT VALID` + `VALIDATE` (no table rewrite, short lock). `ALTER TYPE ... ADD VALUE` cannot be rolled back and values can never be removed. The value lists live once in `packages/db/src/enums.ts` and feed both the checks and the TypeScript types. |
| Open-ended type names | `text` + a format `CHECK` (regex), no value list                                                           | `events.type`, `events.subject_type`, `notifications.type`, `integrity_signals.kind` are extended by feature teams. A closed list would force them to alter core tables.                                                                                                                                       |
| Foreign keys          | Every FK has an index whose leading columns are the FK columns, and an explicit `ON DELETE`                | Unindexed FKs turn a parent delete into a sequential scan of the child while holding a lock. Nullable FKs use partial indexes (`WHERE col IS NOT NULL`), which the planner can still use for the FK check because `col = $1` implies `col IS NOT NULL`.                                                        |
| Default `ON DELETE`   | `RESTRICT`                                                                                                 | History is the product (audit trail, expert record). `CASCADE` is used only inside an aggregate (a job and its steps) or for throwaway rows (sessions). `SET NULL` only for optional context pointers.                                                                                                         |
| JSONB                 | Only where the shape varies by kind or by vendor; each use is justified in its table section               | Anything we filter, join or constrain on is a real column.                                                                                                                                                                                                                                                     |
| Soft delete           | Only `files` and `notes`                                                                                   | See [Deletion, erasure and retention](#deletion-erasure-and-retention).                                                                                                                                                                                                                                        |
| "Expert id"           | Everywhere a column is called `expert_id` it references `expert_profiles.user_id`, which equals `users.id` | One id for an expert across the API, the queue payloads and the database. The FK target guarantees the user really is an expert (see `expert_profiles`).                                                                                                                                                       |

## ER diagram

Columns are left out to keep the diagram readable; they are listed per table below.

```mermaid
erDiagram
    users ||--o{ sessions : "signs in with"
    users ||--o| expert_profiles : "is (role = expert)"
    users ||--o{ files : owns
    users ||--o{ notifications : receives
    users ||--o{ events : "acts in"
    users ||--o{ notes : writes

    expert_profiles ||--o{ applications : submits
    expert_profiles ||--o{ expert_step_results : "carries over"
    expert_profiles ||--o{ assessment_attempts : takes
    expert_profiles ||--o{ contracts : signs
    expert_profiles ||--o{ identity_verifications : undergoes
    expert_profiles ||--o{ project_assignments : "is staffed by"
    expert_profiles ||--o{ notes : "is described by"
    expert_profiles ||--o{ events : "timeline of"
    expert_profiles ||--o{ integrity_signals : "is flagged by"
    expert_profiles }o--o| files : "current CV"

    projects ||--o{ jobs : "sourced through"
    projects ||--o{ project_assignments : staffs
    projects ||--o{ offers : "may scope"
    projects ||--o{ assessment_attempts : "project-level test"

    jobs ||--|{ job_steps : "asks for"
    jobs ||--o{ applications : receives
    job_steps }o--o| assessments : "may use"
    job_steps ||--o{ application_steps : "instantiated as"

    applications ||--o{ application_steps : "progresses through"
    applications ||--o{ offers : "leads to"
    applications ||--o{ contracts : "may scope"
    applications ||--o{ project_assignments : "source of"
    application_steps ||--o{ assessment_attempts : "taken for"

    assessments ||--|{ assessment_versions : "versioned as"
    assessments ||--o{ expert_step_results : "result for"
    assessment_versions ||--o{ assessment_attempts : "attempted as"

    contract_templates ||--|{ contract_template_versions : "versioned as"
    contract_template_versions ||--o{ contracts : "rendered into"
    offers ||--o{ contracts : "may scope"
    offers ||--o{ project_assignments : "terms for"
    files ||--o{ contracts : "signed PDF"

    events ||--o{ notifications : triggers
    events ||--o{ integrity_signals : "detected from"

    expert_profiles ||--o{ fake_provider_states : "is checked or signs in (fakes only)"
```

## Tables

Notation: **PK** primary key, **FK** foreign key with its delete rule, **UQ** unique,
**CK** check. "Partial" means the index has a `WHERE` clause. Every table has `id uuid PK`
unless stated, and `created_at`.

### `users`

One row per person who can sign in. Experts and ops staff share the table because
authentication, sessions, notifications and "who did it" in `events` are identical for both.

| Column                     | Type        | Notes                                                                      |
| -------------------------- | ----------- | -------------------------------------------------------------------------- |
| `role`                     | text        | CK in `USER_ROLES` (`expert`, `ops`).                                      |
| `email`                    | citext      | UQ. Case-insensitive without `lower()` in every query. CK basic shape.     |
| `email_normalized`         | text        | **Generated** (`STORED`) by `normalize_email(email)`. Indexed, not unique. |
| `password_hash`            | text        | argon2id PHC string. Never returned by API code.                           |
| `full_name`                | text        | Display name. Trigram GIN index for "search by name".                      |
| `status`                   | text        | CK in `active`, `suspended`, `deactivated`.                                |
| `anonymized_at`            | timestamptz | Set when the row was scrubbed for an erasure request.                      |
| `created_at`, `updated_at` | timestamptz |                                                                            |

- UQ `(id, role)`: target of the composite FK from `expert_profiles`. It is redundant with
  the PK for uniqueness and exists only so a child can reference "this user, who has this role".
- `email_normalized` is a generated column, not an app-filled one, so it cannot drift from
  `email` and no caller can forget it. It is deliberately **not** unique: `a.b+x@gmail.com`
  and `ab@gmail.com` may be the same person, but refusing sign-up on a heuristic would lock
  out real people. The index lets the integrity job find the collisions and raise an
  `integrity_signals` row for a human.
- Account email validation reserves `@erased.invalid` case-insensitively after trimming.
  Use the shared account email validator for any future email change. The erasure
  transaction writes its placeholder directly.
- No hard delete once a user has history; see erasure.

### `sessions`

Server-side sessions for the `aptura_session` cookie.

| Column                       | Type        | Notes                                                                                                               |
| ---------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------- |
| `user_id`                    | uuid        | FK `users` **CASCADE** (a session has no value without its user). Indexed.                                          |
| `token_hash`                 | text        | UQ. SHA-256 of the cookie value. The raw token is never stored, so a database leak does not hand out live sessions. |
| `expires_at`                 | timestamptz | Indexed for the purge job.                                                                                          |
| `last_seen_at`, `revoked_at` | timestamptz | Rolling expiry and sign-out.                                                                                        |
| `ip`, `user_agent`           | inet, text  | Audit and integrity signals. PII: purged with the row.                                                              |

Successful same-site activity extends the exact live session in Postgres to 30 days.
Sign-in and sign-up issue a host-only cookie for up to 400 days, subject to browser
retention. Sign-out revokes the server session without changing the browser cookie.
A late response from an earlier session therefore cannot clear or replace a newer cookie.

### `expert_profiles`

The expert as a professional: details entered once, the parsed CV, and everything search
runs on. PK is `user_id` (1:1 with `users`, shared key).

| Column                                | Type              | Notes                                                                                                                                                                            |
| ------------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user_id`                             | uuid              | PK.                                                                                                                                                                              |
| `role`                                | text              | Always `'expert'` (default + CK). With `user_id` forms the composite FK to `users(id, role)` **CASCADE**.                                                                        |
| `legal_name`                          | text              | For contracts and identity checks; may differ from `users.full_name`.                                                                                                            |
| `phone`                               | text              | As entered.                                                                                                                                                                      |
| `phone_normalized`                    | text              | **Generated**: digits of `phone` only. Partial index.                                                                                                                            |
| `country_code`                        | char(2)           | ISO 3166-1 alpha-2, CK upper-case.                                                                                                                                               |
| `timezone`                            | text              | IANA name.                                                                                                                                                                       |
| `linkedin_url`, `headline`, `summary` | text              |                                                                                                                                                                                  |
| `years_experience`                    | smallint          | CK 0–80.                                                                                                                                                                         |
| `skills`, `domains`                   | text[]            | Tags, default `{}`. GIN index each. CK `tags_are_normalized`: lower-case, trimmed, not empty, no duplicates.                                                                     |
| `hourly_rate_minor`, `rate_currency`  | integer, char(3)  | Expected hourly rate. CK both-or-neither.                                                                                                                                        |
| `weekly_hours_available`              | smallint          | CK 0–168.                                                                                                                                                                        |
| `pool_status`                         | text              | CK in `active`, `paused`, `blocked`. Ops-controlled availability for staffing.                                                                                                   |
| `details_completed_at`                | timestamptz       | When the "details" step was first completed.                                                                                                                                     |
| `cv_file_id`                          | uuid              | Current CV. Composite FK `(cv_file_id, user_id) → files(id, owner_user_id)`: the expert must own the file. Deleting the file runs **SET NULL (cv_file_id)** only. Partial index. |
| `parsed_cv`                           | jsonb             | Structured output of the CV parser.                                                                                                                                              |
| `parsed_cv_at`                        | timestamptz       |                                                                                                                                                                                  |
| `embedding`                           | vector(1024)      | HNSW index, cosine distance.                                                                                                                                                     |
| `embedding_model`, `embedded_at`      | text, timestamptz | Which model produced the vector, so a model change can re-embed selectively.                                                                                                     |

- **Composite FK `(user_id, role) → users(id, role)`** makes it impossible for an ops user to
  have an expert profile. Because every `expert_id` in the model points here, it is also
  impossible for an ops user to own an application, a contract or an assignment. The cost is
  one constant column. A side effect: an expert's `users.role` can no longer be changed,
  which is intended (an ops person gets a separate account).
- **The row is created by the database** (`users_create_expert_profile` trigger) when a user
  with role `expert` is inserted. "Every expert has exactly one profile" cannot be expressed
  as a declarative constraint; the trigger makes it true for every writer, including raw SQL.
  Callers fill the profile with `UPDATE` (or `INSERT ... ON CONFLICT (user_id) DO UPDATE`).
- **`skills` / `domains` as `text[]` + GIN** instead of a tag table and a join table: the
  queries are containment (`skills @> '{python,sql}'`) and overlap (`&&`), which GIN answers
  directly; a normalised design needs a join and a `GROUP BY ... HAVING count = n` per search.
  The trade-off is no FK to a controlled vocabulary. A taxonomy table can be added later
  without touching this one (tags are matched by value). GIN matching is exact, so the
  canonical form is a CHECK on every tag column (here, `jobs` and `projects`): a writer
  that sends `Python` gets an error instead of a row no search will ever find. Callers
  normalise with `lower(trim(tag))` and de-duplicate before writing.
- **JSONB `parsed_cv`**: work history, education and publications are nested, vary by
  profession and by parser version, and are displayed, not filtered. The fields we do filter
  on (`skills`, `domains`, `years_experience`, `headline`) are promoted to columns.
- **`embedding` stays on this table** (the brief requires it). pgvector stores vectors with
  `EXTERNAL` storage, and a 1024-dimension vector is ~4 KB, so it is moved out of line
  (TOAST). List and filter queries that do not select the column never read it.
- `phone_normalized` strips formatting only. It is exact for numbers entered in
  international form, which the details form requires; it is a duplicate-detection hint,
  not an identity.

### `files`

Metadata for every object in S3. The bytes never touch Postgres.

| Column              | Type        | Notes                                                                                                |
| ------------------- | ----------- | ---------------------------------------------------------------------------------------------------- |
| `owner_user_id`     | uuid        | FK `users` **RESTRICT**. The data subject; drives erasure. Indexed with `kind`.                      |
| `kind`              | text        | CK in `cv`, `video`, `document`, `identity_document`, `contract`. Drives access rules and retention. |
| `storage_key`       | text        | UQ. Staging key before confirmation, then the server-owned final key.                                |
| `content_type`      | text        |                                                                                                      |
| `size_bytes`        | bigint      | CK ≥ 0.                                                                                              |
| `sha256`            | text        | CK 64 hex chars. Partial index: the same CV uploaded by two accounts is an integrity signal.         |
| `original_filename` | text        | PII (people put their name in file names).                                                           |
| `uploaded_at`       | timestamptz | Upload or server import timestamp. Older metadata can have this without a byte check.                |
| `checked_at`        | timestamptz | CV or supporting-document bytes verified and final key published. Null on older uploads.             |
| `deleted_at`        | timestamptz | Soft delete.                                                                                         |
| `purged_at`         | timestamptz | When the S3 object was actually removed. CK `purged_at` requires `deleted_at`.                       |

UQ `(id, owner_user_id)` is the target of the composite FKs from `contracts`,
`expert_profiles`, `expert_cv_attachments` and `applications`. Erasure finds files by owner, so
a linked file must belong to the expert it is linked to. A linked file cannot change owner.
Several contracts for the same expert can reference one PDF. The validated composite FK
prevents contracts for different experts from sharing a file row.

Retirement sets `deleted_at` once and clears `original_filename` and `sha256`.
Every other value is frozen, including the ID, owner, key, kind, MIME type, size and
upload status. Follow the [object deletion procedure](#object-deletion) for purge and
acknowledgement. A retired row permanently reserves its storage key. A job delivered after the purge
can skip the already acknowledged tombstone. Create file rows with both
markers null. Never reuse a retired key or write directly to its object location.

Use server-generated keys made from opaque IDs and fixed path components. The seed
uses expert and file or contract UUIDs. Those are pseudonymous identifiers and stay
in the tombstone. Never include a supplied filename, name, email or other direct
identifier in a key. Use a validated MIME type in `content_type` and keep display
names in `original_filename`, which retirement scrubs.

### CV attachments and upload objects

`expert_cv_attachments` records `(expert_id, file_id, first_attached_at)` on the
first selection of each checked CV. A retry of the current file reuses that
attachment. A file previously selected and replaced requires a new upload. The
expert lock serializes pointer changes, submission, erasure and publication. Keep
the attachment history after erasure. Its rows contain IDs and the first attachment
timestamp.

`upload_objects` reserves presigned staging keys and unique final candidates,
with the owning file ID, kind, next cleanup time, write-start and write-settled
timestamps, completed probe count and cleanup token. Confirmation reserves a candidate before storage I/O, validates the
bounded download, and records write-start before the final PUT. It sends the same
bytes it checked. Publication changes the file's key under lock and removes the
candidate's cleanup deadline in the same transaction. The DB freezes the checked key
and its metadata. The old PUT grant addresses staging for its entire lifetime.

Confirmation accepts up to 10 MiB for PDF, DOCX and UTF-8 CVs. Supporting documents
use PDF. A separate worker thread checks the frozen byte snapshot. Each API process
allows four concurrent checks and four queued checks. Waiting for a slot takes
at most 500 ms, worker startup takes at most 8 seconds, and inspection takes at
most 3 seconds after the worker signals readiness. Source runs prepare an in-memory
JavaScript bundle on first use with a separate 4-second deadline. Concurrent checks
share the bundle. Each failed build logs one bundle-level error and can be retried. Production uses the built worker
file. A cold source check takes at most 15.5 seconds and a production check takes
at most 11.5 seconds. The 20-second request deadline also bounds storage and
publication. Cancellation stops queued or running checks, including an upload's
wait for the shared bundle. Each worker has a 64 MiB old-generation
heap, a 16 MiB young-generation heap and a 2 MiB stack. Separate byte and work
limits cover buffers and decoders.

PDF validation follows classic and compressed cross-references, including hybrid,
linearized and incremental files. Newer revisions supersede older entries, including
when a revision frees an object. If the index is missing or damaged, a bounded
scan recovers top-level objects, skipping strings and streams with verified
boundaries. A later indirect stream length must be verified against a top-level
integer object and the stream's closing markers. The scan considers up to eight
speculative candidates per reference and 16,384 per file. Recovery allows repeated
dictionary keys and uses the last value. It allows up to 32 whitespace bytes
after a direct stream length. PDFs can omit the final EOF marker.
The checker accepts up to 1 KiB of padding at either end and requires a real page
reachable through the catalog's page tree. Limits are 32 xref sections,
100,000 xref entries, 100,000 scanned objects, 4,096 page tree nodes, page tree
depth 32, 64 KiB per structural dictionary and 8 MiB of structural decode work
counted across filter stages. Structural streams support Flate, LZW, ASCIIHex, ASCII85 and RunLength,
including TIFF and PNG predictors where applicable. Page content stays opaque.
Password-protected PDFs return `upload_pdf_encrypted`.

DOCX validation checks up to 512 ZIP parts and 32 MiB expanded. Local and central
headers, offsets, data descriptors if present, and CRCs must agree. The archive
relationships and content types identify the main part. The XML checks use the
Transitional and Strict WordprocessingML namespaces and UTF-8 or UTF-16, with
4 MiB per required XML part, at most 128 levels and 256 attributes per element.
Required declarations must be XML elements. DTDs, custom entities, external
main-document relationships, macros, ZIP64 and unsafe paths are refused. Optional
XML parts may contain processing instructions. Embedded macro-free Office
packages under `word/embeddings/` and `word/glossary/embeddings/` count toward the
expanded byte limit and stay opaque. This includes `.sldx`. The checker refuses
embedded `.xls` and `.xlsb` files, which can contain macros. It accepts the Office
`[trash]/` folder and C1 characters in Word XML. Strand 2 owns bounded extraction. The checks never open links, render
pages or execute content.

To check local samples in place from the repository root, use
`node --import tsx apps/api/src/core/files/check-local-cvs.ts DIRECTORY [DIRECTORY ...]`.
After `pnpm --filter @aptura/api run build`, use
`node apps/api/dist/check-local-cvs.js DIRECTORY [DIRECTORY ...]`.
The command reads PDF and DOCX candidates, skips symlinks, and prints counts by
fixed reason. It writes no copies and reports no filenames. The production image omits the command.

Local `db:reset` pins seeded application links and writes checked synthetic text
to fixed `cv/demo/reset-<slot>.txt` keys. A second reset overwrites the same slots.
Stop the local API and worker while resetting, and use a disposable database and bucket.
The production API cannot write these keys and reset refuses production.

### `projects`

A client engagement that needs experts.

| Column                                | Type    | Notes                                                                |
| ------------------------------------- | ------- | -------------------------------------------------------------------- |
| `name`, `client_name`, `description`  | text    |                                                                      |
| `status`                              | text    | CK in `draft`, `active`, `paused`, `completed`, `archived`. Indexed. |
| `required_skills`, `required_domains` | text[]  | Input to matching. CK `tags_are_normalized`, as on profiles.         |
| `headcount_target`                    | integer | CK > 0.                                                              |
| `starts_on`, `ends_on`                | date    | CK `ends_on >= starts_on`.                                           |
| `created_by`                          | uuid    | FK `users` **RESTRICT**. Indexed.                                    |

Projects are archived, never deleted: assignments and offers point at them.

### `jobs`

A public listing experts apply to.

| Column                                              | Type                      | Notes                                                                                                                                          |
| --------------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `project_id`                                        | uuid                      | **Nullable.** FK `projects` **RESTRICT**. Null = evergreen talent-pool listing. Partial index.                                                 |
| `title`, `description`                              | text                      |                                                                                                                                                |
| `status`                                            | text                      | CK in `draft`, `published`, `closed`.                                                                                                          |
| `skills`, `domains`                                 | text[]                    | Listing tags. CK `tags_are_normalized`.                                                                                                        |
| `rate_min_minor`, `rate_max_minor`, `rate_currency` | integer, integer, char(3) | Advertised pay in minor units. Either bound may be omitted. CK nonnegative, min ≤ max, and uppercase currency present iff either bound is set. |
| `rate_unit`                                         | text                      | **Nullable.** CK in `JOB_RATE_UNITS` (`hour`, `task`, `case`), present iff either bound is set. The same unit applies to both bounds.          |
| `published_at`, `closed_at`                         | timestamptz               | CK `published` requires `published_at`; `closed` requires `closed_at`.                                                                         |
| `created_by`                                        | uuid                      | FK `users` **RESTRICT**. Indexed.                                                                                                              |

Index `(status, published_at DESC)` serves the expert-facing job list.

### `job_steps`

The ordered steps a job asks for. Part of the job aggregate.

| Column          | Type     | Notes                                                                                                   |
| --------------- | -------- | ------------------------------------------------------------------------------------------------------- |
| `job_id`        | uuid     | FK `jobs` **CASCADE**.                                                                                  |
| `position`      | smallint | CK ≥ 1. UQ `(job_id, position)`.                                                                        |
| `kind`          | text     | CK in `STEP_KINDS`.                                                                                     |
| `assessment_id` | uuid     | FK `assessments` **RESTRICT**. CK: present iff `kind` is `assessment` or `project_test`. Partial index. |
| `config`        | jsonb    | Default `{}`.                                                                                           |

- UQ `(job_id, kind, assessment_id) NULLS NOT DISTINCT`: a job cannot ask for the CV twice or
  for the same assessment twice.
- UQ `(id, job_id)`: target of the composite FK from `application_steps`.
- **What a step asks for is frozen once an application has it** (`job_steps_freeze_once_used`
  trigger): `kind` and `assessment_id` can no longer change, so a "passed" on quiz A can never
  turn into a "passed" on quiz B. `position` and `config` stay editable.
- The step points at the **assessment**, not at a version: publishing a new version of a quiz
  must not require editing every job. The version is pinned when an attempt starts.
- `CASCADE` from `jobs` deletes steps of a draft job. Once any application exists, the FK
  from `application_steps` (`RESTRICT`) blocks deleting the step and therefore the job.
- **JSONB `config`**: per-kind settings owned by the team that owns the step kind (for
  example which detail fields are mandatory, or instructions shown before a video interview).
  The set of keys differs per kind and will change without a core migration. Nothing in the
  core reads it.
- Reordering: `(job_id, position)` is checked per statement, so renumber in one `UPDATE`
  that shifts all rows, or delete and re-insert the steps of a draft job.

### `applications`

One expert's candidacy for one job.

| Column                                       | Type        | Notes                                                                                                                                                |
| -------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expert_id`                                  | uuid        | FK `expert_profiles` **RESTRICT**.                                                                                                                   |
| `job_id`                                     | uuid        | FK `jobs` **RESTRICT**.                                                                                                                              |
| `status`                                     | text        | CK in `APPLICATION_STATUSES`: `draft`, `submitted`, `in_assessment`, `passed`, `declined`, `offered`, `onboarding`, `ready`, `staffed`, `withdrawn`. |
| `status_changed_at`                          | timestamptz | When `status` last changed. Set by trigger on a status change unless the writer sets it in the same statement.                                       |
| `submitted_at`, `decided_at`, `withdrawn_at` | timestamptz | CK: any status other than `draft`/`withdrawn` requires `submitted_at`; `withdrawn` requires `withdrawn_at`; `declined` requires `decided_at`.        |
| `cv_file_id`                                 | uuid        | Exact submitted CV. Composite FK with the application expert.                                                                                        |
| `decided_by`                                 | uuid        | FK `users` **RESTRICT**. Partial index.                                                                                                              |
| `decline_reason`                             | text        |                                                                                                                                                      |

- **UQ `(expert_id, job_id)`**: one application per expert per job, enforced by constraint.
  `declined` and `withdrawn` are final under the domain transition rules. A returning expert
  can apply to a different job and carry over eligible steps.
- UQ `(id, job_id)` and UQ `(id, expert_id)`: redundant for uniqueness, they are the targets
  of composite FKs. A child row that repeats `job_id` or `expert_id` (`application_steps`,
  `assessment_attempts`, `contracts`, `project_assignments`) is forced to agree with the
  application it cites, so one expert's attempt, contract or assignment cannot be filed under
  another expert's application.
- The first `submitted_at` captures the expert's checked current CV and freezes the
  resulting link. Submitters prelock the expert and profile before the application
  and keep all locks through commit. A migration leaves older submitted applications'
  unknown CV links null. The single-statement readers return
  `available`, `no_cv`, `missing` or `erased`. Only `available` carries a file ID.
  The list uses an application ID cursor and reads at most 100 rows.
- The transition rules live in `@aptura/domain`; the database only guarantees the value is
  one of the ten.
- Index `(job_id, status, status_changed_at)`: the ops pipeline board for a job, oldest
  first. Index `(status, status_changed_at)`: the cross-job "Applicants" queue.
- `status_changed_at` is stored (not derived from `events`) because every queue sorts by it.
  "Who is stuck and why" is still derived, from this and the current step.

### `application_steps`

The state of one job step for one application.

| Column                                       | Type              | Notes                                                                                                                                          |
| -------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `application_id`, `job_id`                   | uuid              | Composite FK `(application_id, job_id) → applications(id, job_id)` **CASCADE**.                                                                |
| `job_step_id`                                | uuid              | Composite FK `(job_step_id, job_id) → job_steps(id, job_id)` **RESTRICT**. Indexed.                                                            |
| `status_changed_at`                          | timestamptz       | When `status` last changed (same trigger as on `applications`).                                                                                |
| `status`                                     | text              | CK in `APPLICATION_STEP_STATES`: `locked`, `available`, `in_progress`, `passed`, `failed`, `waived` (same values as the domain's `StepState`). |
| `carried_over`                               | boolean           | True when satisfied by an earlier `expert_step_results` row.                                                                                   |
| `score`                                      | numeric(5,2)      | CK 0–100.                                                                                                                                      |
| `started_at`, `submitted_at`, `completed_at` | timestamptz       | `in_progress` with `submitted_at` set = waiting for ops review.                                                                                |
| `reviewed_by`, `reviewed_at`                 | uuid, timestamptz | FK `users` **RESTRICT**. Partial index.                                                                                                        |

- `job_id` is repeated on purpose. With the two composite FKs it makes "this step belongs to
  the job this application is for" a constraint instead of a convention.
- UQ `(application_id, job_id, job_step_id)`: one row per job step per application (`job_id`
  is implied by `application_id`; it is in the key so the same index serves the FK).
  UQ `(id, application_id)` is the target of the composite FK from `assessment_attempts`.
- **A step never moves.** `application_id`, `job_id` and `job_step_id` cannot change after
  insert (`23001`, constraint `application_steps_identity_frozen`): otherwise a passed step
  and its attempts could end up under a requirement the expert never met. The delete cascade
  from `applications` still works.
- CK `carried_over` implies `status = 'passed'`.
- Partial index `(submitted_at) WHERE status = 'in_progress' AND submitted_at IS NOT NULL` is
  the ops review queue.
- Partial index `(status, status_changed_at) WHERE status IN ('available', 'in_progress')`
  answers "who is stuck and why": the oldest steps waiting on the expert (`available`) or
  being worked (`in_progress`), joined to `job_steps.kind` for the reason.

### `expert_step_results`

The current outcome of a step **per expert**, independent of any application. This is what
makes one-click re-apply work: a new application copies passed, unexpired results.

| Column                  | Type         | Notes                                                                       |
| ----------------------- | ------------ | --------------------------------------------------------------------------- |
| `expert_id`             | uuid         | FK `expert_profiles` **RESTRICT**.                                          |
| `kind`                  | text         | CK in `STEP_KINDS`.                                                         |
| `assessment_id`         | uuid         | FK `assessments` **RESTRICT**. Same "iff kind" CK as `job_steps`.           |
| `status`                | text         | CK in `passed`, `failed`.                                                   |
| `score`                 | numeric(5,2) | CK 0–100.                                                                   |
| `decided_at`            | timestamptz  |                                                                             |
| `expires_at`            | timestamptz  | Null = never. CK after `decided_at`.                                        |
| `source_application_id` | uuid         | FK `applications` **SET NULL**. Where the result was earned. Partial index. |
| `source_attempt_id`     | uuid         | FK to the exact attempt for a live assessment decision.                     |
| `source_baseline_id`    | uuid         | FK to the retained origin for an imported assessment decision.              |

- UQ `(expert_id, kind, assessment_id) NULLS NOT DISTINCT` identifies the saved projection
  per expert and step key. Assessment results require exactly one source. Only the
  reconciliation writer updates live projections. The reset seed records the source of
  each fixture. Earlier sources stay in `assessment_attempts` and
  `assessment_result_baselines`. The migration imports the original IDs, application
  links and timestamps of legacy test projections as explicit baselines.
- Reconciliation selects the highest attempt number among decided, non-voided attempts for
  the same expert, assessment and kind. A decision at or after the baseline's decision
  time supersedes the baseline. If voiding exposes an earlier decision or baseline,
  reconcile projects it. With neither source, reconcile deletes the projection. It can
  remove the projection independently of the source or a closed application step.
- `currentAssessmentResultsSql` is a single composable SELECT. It validates the
  projection against its exact source, excludes anonymized experts, and returns decisions
  at or before `asOf` whose expiry is null or strictly beyond `asOf`. This applies to
  both outcomes and keeps null scores. The read can join rank and staffing facts in the
  same statement snapshot. On the first page use `statement_timestamp()`; subsequent
  pages use the saved `asOf`. `getCurrent` orders by expert and assessment, then newest
  decision, project-test priority and descending result ID. `rankedAssessmentResultsSql` selects the newest valid row
  across kinds per expert and assessment, preferring `project_test` on a tie and then
  the greatest result ID.
- Ranking reads `readNewestAssessmentDecisions` in batches in the same snapshot as the
  saved results. It uses the same attempt and baseline selection as reconciliation for
  each kind, then takes the later exact decision across kinds, with `project_test` winning
  ties. Future and expired decisions still win this selection. A score counts only if the
  winning source has a valid, current saved result. Ranking never falls back to an older result.
- `getPassState` looks up the exact source even after the projection moves, so Start and
  open application steps can distinguish an expired pass from a missing result. A void
  or corrected fail is never a current pass. Use `result_attempt_id` or
  `result_baseline_id` on an application step to keep its exact source. Closed steps
  retain the decision they used. Reconcile scopes step discovery to applications in
  the matching open phase and rechecks that phase after locking. The trigger
  and needed result sources keep their usual parent and step locks. A void that
  reopens a completed step records the reopening even if its prerequisites lock
  it. Restoring a prior decision records another completion if the history
  contains a later reopening. The legacy schema did not identify the exact source of
  closed steps, so their source columns remain empty on upgrade.
- `assessment_result_baselines` retains outcome and provenance only, under the same
  erasure policy as assessment scores. Its rows are append-only, and writes for erased
  experts are refused. Its `source_application_id` records the historical ID even if the
  application link is later removed from the projection.

### `assessments` and `assessment_versions`

`assessments` is the stable identity ("SQL quiz"); `assessment_versions` is the content at
a point in time. Split in two because results must stay attached to the exact questions and
pass mark the expert saw, while jobs must keep pointing at "the SQL quiz".

`assessments`

| Column                 | Type | Notes                                                            |
| ---------------------- | ---- | ---------------------------------------------------------------- |
| `kind`                 | text | CK in `ASSESSMENT_KINDS` (`quiz`, `written`, `video_interview`). |
| `title`, `description` | text |                                                                  |
| `status`               | text | CK in `draft`, `active`, `archived`.                             |
| `created_by`           | uuid | FK `users` **RESTRICT**. Indexed.                                |

`assessment_versions`

| Column                  | Type         | Notes                                            |
| ----------------------- | ------------ | ------------------------------------------------ |
| `assessment_id`         | uuid         | FK `assessments` **CASCADE**.                    |
| `version`               | integer      | CK ≥ 1. UQ `(assessment_id, version)`.           |
| `content`               | jsonb        | Questions, prompts, rubric.                      |
| `pass_score`            | numeric(5,2) | CK 0–100.                                        |
| `max_attempts`          | smallint     | Null = unlimited. CK ≥ 1. **The attempt limit.** |
| `retake_cooldown_hours` | integer      | CK ≥ 0.                                          |
| `time_limit_seconds`    | integer      | CK > 0.                                          |
| `result_valid_days`     | integer      | How long a pass carries over. CK > 0.            |
| `published_at`          | timestamptz  | Null = draft.                                    |
| `created_by`            | uuid         | FK `users` **RESTRICT**. Indexed.                |

- **Published versions are immutable** (`forbid_change_after_publish` trigger rejects
  `UPDATE` and `DELETE` once `published_at` is set). A score is only meaningful against the
  content it was graded on. Because the FK from `assessments` cascades, deleting an
  assessment that has a published version is refused too: archive it (`status`).
- **Only a published version can be attempted** (trigger on `assessment_attempts`). A draft
  is editable, so an attempt on a draft would be an attempt whose questions can still change.
- UQ `(id, assessment_id)` exists as the target of the composite FK from attempts.
- The current version is the highest `version` with `published_at IS NOT NULL`; the unique
  index on `(assessment_id, version)` serves that lookup.
- **JSONB `content`**: a quiz is a list of questions with options and keys, a written
  assessment is prompts plus a rubric, a video interview is a question script and follow-up
  rules. Three different shapes, owned and validated (zod) by the assessments team, read
  whole, never filtered in SQL.

### `assessment_attempts`

One sitting of one assessment version by one expert.

| Column                                              | Type              | Notes                                                                                                                                                                                                                                                 |
| --------------------------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expert_id`                                         | uuid              | FK `expert_profiles` **RESTRICT**.                                                                                                                                                                                                                    |
| `assessment_id`, `assessment_version_id`            | uuid              | Composite FK `(assessment_version_id, assessment_id) → assessment_versions(id, assessment_id)` **RESTRICT**.                                                                                                                                          |
| `application_step_id`, `application_id`             | uuid              | Both or neither (CK). Composite FK `(application_step_id, application_id) → application_steps(id, application_id)` and `(application_id, expert_id) → applications(id, expert_id)`, both **RESTRICT**. Null for project-level tests. Partial indexes. |
| `project_id`                                        | uuid              | FK `projects` **RESTRICT**. Set for project-level tests. Partial index.                                                                                                                                                                               |
| `attempt_number`                                    | smallint          | CK ≥ 1.                                                                                                                                                                                                                                               |
| `status`                                            | text              | CK in `in_progress`, `submitted`, `graded`, `expired`, `voided`.                                                                                                                                                                                      |
| `started_at`, `due_at`, `submitted_at`, `graded_at` | timestamptz       |                                                                                                                                                                                                                                                       |
| `auto_score`, `final_score`                         | numeric(5,2)      | CK 0–100. Machine grade and the grade after ops review.                                                                                                                                                                                               |
| `passed`                                            | boolean           | CK: `graded` requires `final_score`, `passed`, `graded_at`; `submitted`/`graded` require `submitted_at`.                                                                                                                                              |
| `responses`                                         | jsonb             | The expert's answers.                                                                                                                                                                                                                                 |
| `grading`                                           | jsonb             | Per-question grading detail and model feedback.                                                                                                                                                                                                       |
| `reviewed_by`, `reviewed_at`                        | uuid, timestamptz | FK `users` **RESTRICT**. Partial index.                                                                                                                                                                                                               |

- **The attempt limit is enforced by the database** (`enforce_attempt_rules()`). The
  insert and quota-changing update triggers preserve their published-version check, expert
  row lock, and exclusion of the row being updated. The update trigger runs before the
  immutability guard. A full-quota update can fail at the quota check; when quota is
  available, the guard still rejects changes to attempt identity and revival of voids.
  For finite limits the shared function
  `assessment_attempts_remaining(expert_id, assessment_version_id)` returns
  `max(0, greatest(max_attempts + grant_count, highest_quota_floor) - nonvoided_attempts)`.
  The overload with an excluded row implements the same count and supplies the totals for
  the grant floor. A bucket spans both step kinds and all versions. With no grants the floor
  is ignored. Null means unlimited. A missing or uncommitted version and a draft fail with
  `assessment_attempts_published_version`. A full quota fails with
  `assessment_attempts_max_attempts` (`23514`).
- **These writes need READ COMMITTED** (the default). At REPEATABLE READ or SERIALIZABLE the
  count would use a snapshot older than the lock, so a write the limit applies to fails with
  SQLSTATE `25000`, constraint `assessment_attempts_read_committed`. Retrying at the same
  level never works. A version with no limit is not affected. SERIALIZABLE is refused too,
  because Postgres only detects the conflict when every transaction involved is
  SERIALIZABLE, and the database cannot require that of the others.
- An attempt for an expert who is still being created in another transaction fails at once
  with `23503`: there is no row to lock yet, so two such attempts could pass the limit.
- `assessment_id` is carried on the attempt (kept honest by the composite FK) so that
  UQ `(expert_id, assessment_id, attempt_number)` can exist: attempt numbers never repeat.
- The two application FKs make the chain step → application → expert consistent: an attempt
  cannot be attached to another expert's step.
- Partial UQ `(expert_id, assessment_id) WHERE status = 'in_progress'`: at most one open
  attempt.
- Partial index `(submitted_at) WHERE status = 'submitted'`: the grading queue.
- **JSONB `responses` / `grading`**: shaped by the version's `content` (see above), written
  once, read whole. Recordings are `files` rows; the assessments team links them from its own
  table.

The attempt row stores `awaiting`, `end_reason`, `ended_at` and `failure_code`.
A decision is a `graded` or `expired` row with both `passed` and `graded_at`. Only
`graded` requires a score. A correction retains the first decision time. Pass validity
uses the pinned version and counts UTC days from that instant. An undecided
`expired` row consumes a try. `voided` is terminal and returns the try while retaining
the record. New writers supply progress explicitly. The migration initializes historical
progress from the saved state and submission time. Expired and voided attempts imported
without a submission retain an unknown end (`ended_at IS NULL`). A scheduled due time
and a grading timestamp cannot establish when the sitting ended. Unknown ends contribute
no cooldown and remain unknown on corrections, erasure and voids. The progress check
permits that historical state. The write trigger records an end on new transitions and
preserves terminal end times. Cooldown uses the most recent known non-voided end and its
pinned version. Numbering includes voided attempts.

The cutoff applies to open attempts at the saved due time plus 5,000 milliseconds,
inclusive at equality. Evaluate the exact timestamp in SQL for writes and comparisons.
A reader using the millisecond command clock can wait until the first representable
millisecond at or after the cutoff. Command readers carry PostgreSQL timestamp text
through comparisons and writes. The millisecond cutoff helper accepts a `Date` or exact
UTC text in `YYYY-MM-DDTHH:mm:ss.ffffffZ` format. Current-result and progress views may
render JavaScript dates.

### `assessment_attempt_grants`

One audit record per extra attempt, scoped to an expert and assessment. The grant stores
an active ops actor, a request UUID, the SHA-256 digest of the canonical request, a private
10–1,000 character reason, and a fixed `quota_floor`. Under the expert lock, grant only
against a finite, exhausted latest published version with no open or waiting attempt.
The caller validates the target and checks for a current pass or pending projection.
The ledger enforces a cap of three grants per expert and assessment. Each grant sets
`quota_floor = nonvoided_attempts + 1` and preserves that floor through later version
changes and voids. Grants leave cooldown in force. Erasure clears the private reason and
hash and retains the quota record. Grant replay checks the authorized actor and original
request before re-evaluating target access. The audit event payload contains only
`assessmentId`.

### `offers`

Terms proposed to an expert after they pass.

| Column                                  | Type             | Notes                                                                                                         |
| --------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------- |
| `application_id`                        | uuid             | FK `applications` **RESTRICT**. Indexed.                                                                      |
| `project_id`                            | uuid             | FK `projects` **RESTRICT**. Partial index.                                                                    |
| `status`                                | text             | CK in `draft`, `sent`, `accepted`, `declined`, `expired`, `withdrawn`.                                        |
| `rate_minor`, `currency`                | integer, char(3) | Both required. CK ≥ 0, upper-case code.                                                                       |
| `rate_unit`                             | text             | Required. CK in `RATE_UNITS` (`hour`, `day`, `task`, `case`, `fixed`).                                        |
| `hours_per_week`                        | smallint         | CK 1–168.                                                                                                     |
| `starts_on`                             | date             |                                                                                                               |
| `message`                               | text             |                                                                                                               |
| `sent_at`, `expires_at`, `responded_at` | timestamptz      | CK: every status except `draft`/`withdrawn` requires `sent_at`; `accepted`/`declined` require `responded_at`. |
| `created_by`                            | uuid             | FK `users` **RESTRICT**. Indexed.                                                                             |

Partial UQ `(application_id) WHERE status IN ('draft', 'sent', 'accepted')`: one live
offer per application; superseded offers stay as history.

Keep amount, currency and unit together when recording offer terms or including pay in an
event payload. Historical events may omit the unit. Hours per week is an optional time
estimate. A per-task or per-case rate carries no guarantee of work volume.

### `contract_templates` and `contract_template_versions`

Same identity/version split as assessments, for the same reason: a signed contract must
point at the exact text that was signed.

`contract_templates`: `key` (text, UQ, e.g. `msa`; CK lower-case slug), `name`,
`created_by` (FK `users` **RESTRICT**, indexed).

`contract_template_versions`: `template_id` (FK **CASCADE**), `version` (CK ≥ 1, UQ with
`template_id`), `body` (text with merge fields), `published_at`, `created_by` (FK `users`
**RESTRICT**, indexed). UQ `(id, template_id)` is the target of the composite FK from
`contracts`. Immutable and undeletable once published (same trigger as assessment versions).

### `contracts`

One agreement sent to one expert.

| Column                               | Type        | Notes                                                                                                                                                           |
| ------------------------------------ | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expert_id`                          | uuid        | FK `expert_profiles` **RESTRICT**. Indexed with `status`.                                                                                                       |
| `template_id`, `template_version_id` | uuid        | Composite FK `(template_version_id, template_id) → contract_template_versions(id, template_id)` **RESTRICT**. Indexed. The version must be published (trigger). |
| `application_id`                     | uuid        | Composite FK `(application_id, expert_id) → applications(id, expert_id)` **RESTRICT**: the application must be this expert's. Partial index.                    |
| `offer_id`                           | uuid        | FK `offers` **RESTRICT**. Context. Partial index.                                                                                                               |
| `status`                             | text        | CK in `draft`, `sent`, `signed`, `declined`, `voided`.                                                                                                          |
| `merge_data`                         | jsonb       | The values merged into the template.                                                                                                                            |
| `esign_provider`, `esign_reference`  | text        | CK both-or-neither. Partial UQ on the pair: webhook lookups and idempotency.                                                                                    |
| `sent_at`, `signed_at`, `voided_at`  | timestamptz | CK `signed` requires `signed_at`; `voided` requires `voided_at`.                                                                                                |
| `hold_released_at`                   | timestamptz | Null until the approved erasure process permanently saves the exact contract’s release.                                                                         |
| `signer_name`, `signer_ip`           | text, inet  | Evidence of signature.                                                                                                                                          |
| `signed_file_id`                     | uuid        | The signed PDF. Composite FK `(signed_file_id, expert_id) → files(id, owner_user_id)` **RESTRICT**: this expert must own the file. Partial index.               |
| `signed_sha256`                      | text        | Hash of the signed PDF; proves the stored file is the one signed.                                                                                               |
| `void_reason`                        | text        |                                                                                                                                                                 |

- Partial UQ `(expert_id, template_id, coalesce(application_id, zero-uuid)) WHERE status IN
('draft', 'sent')`: one open contract per expert, template and application. A double
  click on "send contract" gets a unique violation instead of a second e-sign envelope.
  Signed and voided contracts are history and do not block the next one.
- **A signed contract is evidence and is frozen** (`contracts_freeze_signed` trigger): once
  signed, `expert_id`, `template_id`, `template_version_id`, `signed_at`, `signed_sha256`,
  `signed_file_id` and the e-sign reference cannot change, and the row cannot be deleted
  (`contracts_keep_signed`). The only status change left is `signed` → `voided`, once:
  `voided_at` and `void_reason` are written in that same update, and a voided contract can
  never become signed again. Breaking any of this raises `23001`, constraint
  `contracts_signed_frozen`.
- A contract with `signed_at` set protects its PDF while `hold_released_at` is null,
  including after voiding or erasure. The approved release clears `merge_data`,
  `signer_name`, `signer_ip` and `void_reason` in the same update that records the release.
  Every signed contract referencing a shared PDF must have a saved release before retirement.
  The PDF link and signature hash remain as audit references.

**JSONB `merge_data`** (CK: a JSON object): the merge fields depend on the template (an MSA needs name and
address, a statement of work needs rate and dates). Stored so the exact document can be
re-rendered from `template_version.body + merge_data`. Contains PII.

#### Signed PDF text and font

The contract sender supplies `contractText` and the signing-page HTML from the
same saved template version and merge data. The plain-text snapshot includes the
signer's details, address and already-formatted pay terms where the template
uses them. Format pay with the domain formatter when composing the snapshot and
put the ISO code beside the amount, for example `£52.50 (GBP) per hour`. For
per-task and per-case rates, include “This rate does not guarantee any volume of
work.” in the saved pay terms. The PDF uses the saved wording as text. Older
envelopes fall back to text extracted from their saved HTML, with support for
numeric entities and common HTML escapes.

The fake e-sign adapter checks the text and layout before creating an envelope.
The HTML and combined PDF text each have a limit of 128,000 UTF-16 code units,
and PDFs have a 20-page limit. The renderer wraps long words within A4 margins
and produces identical bytes for the same text, signer and signing timestamp.

PDFs use a DejaVu Sans subset for Latin, Greek, Cyrillic, and `£ € $ ₹ ¥`.
Unsupported characters are printed as Unicode code points, for example
`[U+540C]` or `[U+1F600]`. This applies to Chinese, Japanese, Korean, Arabic,
Hebrew, Indic, Thai, Armenian, Georgian and Ethiopic scripts, and to emoji and
invisible formatting characters.
An unattached combining mark or a mark beyond the first three on one grapheme
also uses its code-point label.

In development the font and licence are read from the installed
`dejavu-fonts-ttf` package (`ttf/DejaVuSans.ttf` and `LICENSE`). API and worker
builds copy them to their respective `dist/signed-pdf-font/` directories. Both
runtime images carry them at `/app/signed-pdf-font/DejaVuSans.ttf` and
`/app/signed-pdf-font/LICENSE`. Asset resolution is relative to the module.
Each signed PDF also contains the full licence as the `DejaVu-LICENSE.txt`
attachment.

### `identity_verifications`

One identity check with a vendor.

| Column                              | Type          | Notes                                                            |
| ----------------------------------- | ------------- | ---------------------------------------------------------------- |
| `expert_id`                         | uuid          | FK `expert_profiles` **RESTRICT**. Indexed with `created_at`.    |
| `status`                            | text          | CK in `pending`, `approved`, `rejected`, `expired`, `cancelled`. |
| `provider`, `provider_reference`    | text          | UQ on the pair.                                                  |
| `document_type`, `document_country` | text, char(2) |                                                                  |
| `failure_reason`                    | text          |                                                                  |
| `result_summary`                    | jsonb         | Minimised vendor result.                                         |
| `completed_at`, `expires_at`        | timestamptz   | CK `approved`/`rejected` requires `completed_at`.                |

- Partial UQ `(expert_id) WHERE status = 'pending'`: one open check per expert.
- **We store the outcome, not the document.** Images of passports stay with the vendor.
  If a team must store one, it is a `files` row of kind `identity_document`, linked from that
  team's own table.
- **JSONB `result_summary`**: each vendor returns a different set of checks (document
  authenticity, face match, liveness). Stored minimised: check names and pass/fail, no
  document numbers, no date of birth.

### `project_assignments`

An expert staffed on a project.

| Column                       | Type              | Notes                                                                                                                                    |
| ---------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `project_id`                 | uuid              | FK `projects` **RESTRICT**. Indexed with `status`.                                                                                       |
| `expert_id`                  | uuid              | FK `expert_profiles` **RESTRICT**. Indexed with `assigned_at`.                                                                           |
| `application_id`             | uuid              | Composite FK `(application_id, expert_id) → applications(id, expert_id)` **RESTRICT**: must be this expert's application. Partial index. |
| `offer_id`                   | uuid              | FK `offers` **RESTRICT**. The accepted terms. Partial index.                                                                             |
| `status`                     | text              | CK in `active`, `completed`, `removed`.                                                                                                  |
| `role_title`                 | text              |                                                                                                                                          |
| `assigned_by`, `assigned_at` | uuid, timestamptz | FK `users` **RESTRICT**. Indexed.                                                                                                        |
| `ended_at`                   | timestamptz       | CK: required unless `active`; not before `assigned_at`.                                                                                  |
| `removal_reason`             | text              | CK in `performance`, `availability`, `project_ended`, `expert_request`, `integrity`, `other`. CK: present iff `status = 'removed'`.      |
| `removal_note`               | text              |                                                                                                                                          |
| `removed_by`                 | uuid              | FK `users` **RESTRICT**. Partial index.                                                                                                  |

Partial UQ `(project_id, expert_id) WHERE status = 'active'`: an expert is on a project at
most once at a time, and can return later as a new row, which keeps the history of each stint.
"Past projects" search reads `(expert_id, assigned_at DESC)`.

The foundation staffing seam checks active ops access and reads the project, experts,
assignments and applications in one repeatable-read, read-only transaction. It returns up
to 100 distinct experts in request order. An active assignment takes precedence over
account, pool and project status. For experts who clear those checks, it prefers a `ready`
application whose job belongs to this project, then falls back to another `ready`
application. Within either group it sorts by `status_changed_at DESC, id DESC`.

The next check requires live consent for the chosen project and application. The
foundation has accepted offers but lacks the consent generation, its expiry and its
withdrawal or consumption state. Candidates who reach this check get `needs_consent`.
Every outcome links to the ops staffing route. The substitute actions check access in a
read-only transaction and return `terms_unavailable` for Assign and
`invitations_unavailable` for Invite.

Strand 1 owns the consent lifecycle and exact accepted terms, including the pay unit
and nullable hours, plus assignment terms history and invitation terms. After consent,
staffing must check current identity and signed MSA evidence, then current and exact-source
assessment results for the chosen application's project tests and active project test
requirements. The foundation lacks the standalone requirements table. Availability must
use saved assignment hours and preserve unknown hours. Headcount uses active assignments
and the project target. The full-project confirmation also requires the selected
application, exact consent and terms. Strand 1 owns the project job link and the A8
replacement of the assignment action.

### `notes`

Free-text notes ops staff keep on an expert.

| Column                         | Type        | Notes                                                                    |
| ------------------------------ | ----------- | ------------------------------------------------------------------------ |
| `expert_id`                    | uuid        | FK `expert_profiles` **RESTRICT**. Index `(expert_id, created_at DESC)`. |
| `author_user_id`               | uuid        | FK `users` **RESTRICT**. Indexed.                                        |
| `application_id`, `project_id` | uuid        | FK **SET NULL**. Optional context. Partial indexes.                      |
| `body`                         | text        | CK not blank while the note is live (erasure blanks it).                 |
| `deleted_at`                   | timestamptz | Soft delete.                                                             |

Soft delete is justified: a note is a statement by staff about a person. If one is removed
after it influenced a decision, the audit trail must still show it existed and what it
said, until erasure.

### `events`

The append-only log. Every state change writes one row in the same transaction. It feeds
the expert timeline, notifications and integrity signals.

| Column          | Type        | Notes                                                                                                                                      |
| --------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`            | uuid        | PK. UUIDv7, so id order is time order.                                                                                                     |
| `occurred_at`   | timestamptz | Default `now()`.                                                                                                                           |
| `actor_user_id` | uuid        | FK `users` **RESTRICT**. Null = the system. Partial index with `occurred_at`.                                                              |
| `actor_role`    | text        | CK in `expert`, `ops`, `system`. CK: `system` iff `actor_user_id` is null. Stored so the log stays readable if a user's role ever changes. |
| `type`          | text        | `<entity>.<past_tense_verb>`, CK regex `^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$`.                                                               |
| `subject_type`  | text        | CK lower-case identifier, e.g. `application`.                                                                                              |
| `subject_id`    | uuid        | Polymorphic, so no FK.                                                                                                                     |
| `expert_id`     | uuid        | FK `expert_profiles` **RESTRICT**. Null when no expert is concerned.                                                                       |
| `payload`       | jsonb       | Default `{}`. CK: a JSON object, at most 8 kB as text.                                                                                     |
| `request_id`    | text        | Correlates with API logs.                                                                                                                  |

- **No updates, no deletes, no truncate**: `events_append_only` (row trigger) and
  `events_no_truncate` (statement trigger) raise. Corrections are new events. Both triggers
  are `ENABLE ALWAYS`, so they also fire when `session_replication_role = replica` (which
  silently switches ordinary triggers off and which `rds_superuser` may set). `TRUNCATE` of
  another table with `CASCADE` is refused as well when it reaches `events`. The API and
  worker currently connect with owner authority, which allows DDL such as `DISABLE TRIGGER`
  and `DROP TABLE`. The separate runtime roles will remove that authority.
  See [Roles and grants](#roles-and-grants).
- FKs use `RESTRICT`, never `SET NULL` or `CASCADE`: both would have to rewrite or remove
  event rows, which the trigger forbids. A user or expert that appears in the log cannot be
  hard-deleted; they are anonymised in place.
- **Payload rule: ids, enums, numbers, booleans and dates only.** No free text and no
  contact details. Names and emails are joined in at read time. Rows are immutable, so
  personal data written here could never be erased.
- **The database does not enforce the payload rule.** It checks that a payload is a JSON
  object of at most 8 kB, nothing more: `{"email": "expert@example.com"}` is accepted,
  erasure leaves it, and the append-only triggers block redacting it (tested in
  `erasure.test.ts`). The rule is enforced by the API's `recordEvent`, which accepts only
  registered event types, each with a strict payload schema. **Write events only through
  `recordEvent`.** Raw inserts, the seed and migrations bypass it and need review. There is
  deliberately no allowlist in the database: feature teams add event types without a
  migration. The same goes for `request_id`: it must be a generated id, never user input.
- **Ordering.** `occurred_at` defaults to `now()`, which is the transaction start: every
  event written in one transaction has the same timestamp. Always order and page by
  `(occurred_at DESC, id DESC)`; the id is a UUIDv7 and breaks the tie in write order.
- **JSONB `payload`**: each event type has its own fields, and feature teams add event types
  without a migration. This is the textbook case for JSONB.
- Indexes:
  - `(expert_id, occurred_at DESC, id DESC) WHERE expert_id IS NOT NULL`: the expert timeline.
  - `(subject_id, occurred_at DESC, id DESC)`: history of one application, contract…
    `subject_type` is not in the key: ids are UUIDs, so the id alone finds the rows, and
    leaving the text out keeps the index a third smaller.
  - `(actor_user_id, occurred_at DESC) WHERE actor_user_id IS NOT NULL`: "what did this
    staff member do", and the FK index.
  - BRIN on `occurred_at`: time-range scans for reports and retention. Rows arrive in time
    order, so the index is a few dozen kB at any table size.
  - There is no `(type, occurred_at)` B-tree. No product query needs it, and on an
    insert-only table every extra B-tree is paid on every write. A team that needs
    "all events of type X" in a hot path adds a partial index for its own types.
- **Growth and partitioning.** Roughly 50–100 events per expert over a lifecycle; at 500k
  experts that is tens of millions of rows, which one table with these indexes handles (see
  the measured plans below). The table is deliberately **not partitioned** now:
  - every query the product has is by `expert_id`, `subject_id` or `actor_user_id` without a
    time bound, so each would have to probe every partition;
  - partitioning forces the PK to `(id, occurred_at)`, which breaks the plain FKs from
    `notifications.event_id` and `integrity_signals.source_event_id`.

  The reason to partition later is retention, not speed: dropping a year is instant, deleting
  it is not (and `DELETE` is blocked). The first rows reach the 7-year limit 7 years after
  launch. Plan the conversion (new partitioned table by year, dual-write, backfill, swap)
  when the table passes ~100M rows or a year before the first purge, whichever is first.

### `notifications`

One message to one user on one channel. Also the outbox for email.

| Column                   | Type           | Notes                                |
| ------------------------ | -------------- | ------------------------------------ |
| `recipient_user_id`      | uuid           | FK `users` **CASCADE**.              |
| `event_id`               | uuid           | FK `events` **RESTRICT**. The cause. |
| `type`                   | text           | Same format CK as `events.type`.     |
| `channel`                | text           | CK in `in_app`, `email`.             |
| `status`                 | text           | CK in `pending`, `sent`, `failed`.   |
| `title`, `body`          | text           | Rendered text.                       |
| `data`                   | jsonb          | Default `{}`.                        |
| `attempts`, `last_error` | smallint, text | Delivery bookkeeping.                |
| `sent_at`, `read_at`     | timestamptz    |                                      |

- UQ `(event_id, recipient_user_id, channel)`: the dispatcher can be redelivered by the queue
  and will not send twice.
- Index `(recipient_user_id, created_at DESC)`: the inbox. Partial index
  `(recipient_user_id, created_at DESC) WHERE channel = 'in_app' AND read_at IS NULL`: the
  unread badge and the unread list, newest first, without a sort.
  Partial index `(created_at) WHERE status = 'pending'`: the outbox sweep.
- `CASCADE` from `users`: a notification is a derived copy, worthless without its recipient.
- **JSONB `data`**: deep-link target and template variables; differs per notification type.

### `integrity_signals`

A reason to doubt an expert's account, waiting for a human decision.

| Column                           | Type        | Notes                                                                                             |
| -------------------------------- | ----------- | ------------------------------------------------------------------------------------------------- |
| `expert_id`                      | uuid        | FK `expert_profiles` **RESTRICT**. Index `(expert_id, detected_at DESC)`.                         |
| `kind`                           | text        | CK lower-case identifier, e.g. `duplicate_email`, `duplicate_phone`, `duplicate_cv`. Open list.   |
| `severity`                       | text        | CK in `low`, `medium`, `high`.                                                                    |
| `status`                         | text        | CK in `open`, `confirmed`, `dismissed`. CK: `open` iff `resolved_at` is null.                     |
| `related_expert_id`              | uuid        | FK `expert_profiles` **RESTRICT**. The other account. CK differs from `expert_id`. Partial index. |
| `source_event_id`                | uuid        | FK `events` **RESTRICT**. Partial index.                                                          |
| `evidence`                       | jsonb       | Default `{}`.                                                                                     |
| `detected_at`, `resolved_at`     | timestamptz |                                                                                                   |
| `resolved_by`, `resolution_note` | uuid, text  | FK `users` **RESTRICT**. Partial index.                                                           |

- Partial UQ `(expert_id, kind, related_expert_id) WHERE related_expert_id IS NOT NULL`: a
  detector that runs twice does not raise the same duplicate pair twice.
- Partial index `(detected_at) WHERE status = 'open'`: the review queue.
- **JSONB `evidence`**: what matched, which differs per kind (normalised email, file hash,
  IP and time window).
- This table is not in the original entity list. It is here because duplicate-account
  detection is a stated requirement and its result needs a home that the expert record and
  staffing can both read. Detectors and extra signal kinds belong to the feature team.

### `outbox_messages`

The transactional outbox for background jobs. `enqueueInTx` (`apps/api/src/core/jobs/outbox.ts`)
writes a row in the same transaction as the change that caused the job. The relay in the
worker sends it to the queue. It has no FKs: job payloads are ids, and the rows are transport.

| Column                             | Type        | Notes                                                                                                    |
| ---------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------- |
| `id`                               | uuid        | PK. Also the job id that handlers de-duplicate on; it stays the same however often the row is sent.      |
| `job_name`                         | text        | `<entity>.<verb>`, same format CK as `events.type`.                                                      |
| `payload`                          | jsonb       | CK: a JSON object, at most 8 kB as text. Same rule as `events.payload`: ids and non-personal facts only. |
| `request_id`                       | text        | The API request or job that queued it.                                                                   |
| `next_attempt_at`                  | timestamptz | When the row may next be claimed. A claim moves it 30 seconds ahead; that is the lease.                  |
| `lease_token`                      | uuid        | New for each claim. Only its holder can mark the row sent or failed.                                     |
| `attempts`                         | integer     | CK ≥ 0. Counted when claimed, so crashes count too.                                                      |
| `last_error`                       | text        | Error class and code only. Never a message: those can quote data.                                        |
| `sent_at`                          | timestamptz | When the relay recorded that SQS accepted the send.                                                      |
| `completed_at`                     | timestamptz | When the handler finished or decided the work was obsolete.                                              |
| `quarantined_at`                   | timestamptz | When the relay rejected an invalid or retired payload.                                                   |
| `available_at`                     | timestamptz | Original scheduled time for this send cycle, also used for the unsent-age alarm.                         |
| `created_at`                       | timestamptz | When the mutation first queued the job.                                                                  |
| `mutation_key_hash`, `fingerprint` | text        | Optional unique SHA-256 mutation key and digest of the job name, canonical payload and requested delay.  |

- An exact enqueue retry returns the existing ID. Reusing a key for a different job, payload
  or delay throws while its key is retained. Use a distinct mutation UUID for each change,
  including each start, submit, timeout, grade, correction and void for the same attempt.
- Several relays can claim due rows using `FOR UPDATE SKIP LOCKED`. They release the database
  lock before I/O, send at most ten messages per batch per relay, and check the claim token
  when writing the result. A timed-out send can already have reached SQS. The relay retries
  with the same job ID and skips adapter dedupe.
- Delivery is at least once. Write database effects with `applyOnce`. External effects need
  a saved operation and outcome, and must follow the provider's reconciliation rules after an
  ambiguous response.
- Unresolved rows stay recoverable when a queue message expires. A bad saved payload is
  quarantined without sending it. An independent database connection samples the unresolved
  quarantine count, unsent age and deliveries past the 14-day queue window every minute.
  The metrics contain counts and age only. Three missing samples alarm independently
  of the queue. The ECS heartbeat checks the local event loop during idle periods and
  database outages.

The API runtime, worker and independent monitor use a two-second pool queue limit and
a two-second connection startup limit per host attempt. PostgreSQL limits statements
to three seconds and idle transactions to five seconds. Postgres.js requests cancellation
at four seconds and normally waits at most one more second for a reply. A query still
waiting for its Parse/Describe reply can miss that cancellation deadline. The runtime
socket gives each exchange seven seconds to receive its complete `ReadyForQuery`,
starting at the later of its first write and the previous exchange's completion. Idle
sockets have no exchange deadline. COPY FROM data and completion frames use the
original exchange deadline. A socket that starts closing has one second to finish
before it is destroyed. The close timer follows the socket's reference state, so
an unreferenced socket can retire without keeping the process alive. This also
covers peer half-closes.

Closing a socket rejects its pending queries and transaction lease. The pool creates a
replacement on demand, and the relay waits at least one second after an error before
polling again. A claim stalled at Parse/Describe never sent the update. If an update or
COMMIT reached PostgreSQL before the reply was lost, the outcome can be ambiguous.
The relay waits for the saved lease to expire and settles only under the current claim
token. Delivery retries use the same job ID and the saved effect receipts.

The relay retains its 25-second deadline, including at most ten seconds for the queue
send. The monitor has a ten-second deadline. Fake PDF cleanup has a 25-second deadline.
Retention cleanup stops starting batches after 75 seconds and has a 90-second deadline.
Delivery handlers have a 60-second deadline. These deadlines trigger an emergency
pool close and process exit if normal socket recovery or other I/O fails to settle.
SIGTERM drains current work and gives the pools one second to close before forcing
their sockets closed. The process shutdown deadline is 110 seconds.

#### Recovering lost or dead-lettered jobs

The source queue and DLQ each have 14-day retention. In these standard queues, retention
counts from the original send. If the source moved a message after 12 days, the DLQ has
roughly two days left. The DLQ's oldest-message metric measures time since the move, so use
the source send time to estimate the real deadline. The source and DLQ age, oldest unsent
outbox age, quarantine and queue I/O alarms notify operations.

Use the deployed worker image and task environment in an authorized one-off task. Override
the worker container's command with `["node", "main.js", "list-recoverable"]`, then with
`["node", "main.js", "replay-job", "<job-id>"]` for the selected ID. The list shows up to
100 due IDs and their delivery state. Pass the last ID as the next list command's third
argument after `list-recoverable` to keep paging. Locally the equivalent commands are:

```sh
pnpm --filter @aptura/worker exec tsx src/main.ts list-recoverable
pnpm --filter @aptura/worker exec tsx src/main.ts replay-job <job-id>
```

Use the original outbox ID. Replay validates the stored job, declines completed and actively
leased jobs, and makes a valid row due again under the same ID. A delivery already in flight
can still finish. The handler's transaction receipt protects its database effect. Restore a
compatible handler before replaying a quarantined job. Avoid direct queue redrive or editing
stored payloads, since those paths bypass the recovery checks. The command outputs IDs and
states only. Retained receipts support replay through the outbox, including after both queue
copies have expired.

### `processed_jobs`

Which job effects have been applied. `applyOnce` inserts the row in the same transaction as
the effect, so both are saved or neither is. A duplicate that runs at the same time waits
for the first one, and applies the effect itself if that one rolls back.

| Column             | Type        | Notes                                                                                                                                                       |
| ------------------ | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `job_id`, `effect` | text        | PK. `job_id` is text because a job sent without the outbox uses the queue's message id. `effect` is `<job>/<effect>`; one job can have several.             |
| `processed_at`     | timestamptz | Indexed for cleanup.                                                                                                                                        |
| `fingerprint`      | text        | Canonical job name and payload digest on the reserved `@delivery` identity row. A different delivery under the same ID is rejected before its handler runs. |

### `job_dedupe_keys`

The queue adapter's short-lived `DedupeStore`. An unexpired claim only suppresses an
exact repeat. The relay uses the transactional outbox for mutation keys.

| Column                 | Type        | Notes                                                                                                  |
| ---------------------- | ----------- | ------------------------------------------------------------------------------------------------------ |
| `key_hash`             | text        | PK. SHA-256 of the key, CK 64 hex characters. Callers choose the key, so the key itself is not stored. |
| `expires_at`           | timestamptz | An expired key can be claimed again. Indexed for cleanup.                                              |
| `created_at`           | timestamptz | When the key was first stored.                                                                         |
| `token`, `fingerprint` | uuid, text  | Per-claim token fences release. The digest covers the job name, payload, delay and explicit ID.        |

### `rate_limits`

Sliding-window limits (sign-in, sign-up, upload requests) that hold across API processes.

| Column       | Type          | Notes                                                                                                |
| ------------ | ------------- | ---------------------------------------------------------------------------------------------------- |
| `key_hash`   | text          | PK. HMAC-SHA256, keyed with `SESSION_SECRET`, of the limit's name and subject. CK 64 hex characters. |
| `hits`       | timestamptz[] | The allowed attempts inside the window. CK 1 to 1000 entries.                                        |
| `expires_at` | timestamptz   | When the newest hit leaves the window. Indexed for the cleanup.                                      |

- Checking and counting are one `INSERT ... ON CONFLICT DO UPDATE ... WHERE`. Postgres locks
  the row, so requests that arrive together cannot get past the limit.
- An array instead of a counter, because a fixed window allows twice the limit around its
  edge. Blocked attempts do not grow the array. On conflict, one timestamp taken after
  acquiring the row lock supplies both the accepted hit and its expiry.
- The hash is keyed because emails and IPs are easy to guess from a plain hash.

### `fake_operations`

One permanent row per fake provider operation. Its only column, `ref`, is a
provider-prefixed opaque UUID. Generate a UUIDv4 or UUIDv7 independently of the
expert and the input, and reserve it under the expert lock before making the
provider call. The same ID is used on every retry. The fake adapter maps it to
the same provider reference.

Create inserts the operation and its state atomically. For a live replay, the
adapter compares the saved create fields, using the canonical same-origin
return URL. A change returns `request_id_reused`. Closing removes the state.
An operation with no state is a tombstone. It has no owner, input, outcome or
input hash. Retries against a tombstone are refused without comparing input.
Cleanup also reserves a tombstone for an operation that has yet to arrive.
Retention and erasure leave these opaque records in place. Pause old fake
provider writers while migrating so the backfill sees existing state.

### `fake_provider_states`

What the fake identity and e-sign providers remember, so that the API and the worker agree.
It stands in for the vendor's own database and is empty when real providers are configured.

| Column      | Type  | Notes                                                                                                                             |
| ----------- | ----- | --------------------------------------------------------------------------------------------------------------------------------- |
| `ref`       | text  | PK. The provider reference.                                                                                                       |
| `expert_id` | uuid  | FK `expert_profiles` **CASCADE**. Indexed. The only person who may open the fake page.                                            |
| `value`     | jsonb | CK: a JSON object. Each fake adapter has its own shape and validates it on read. **Holds personal data** (signer, contract text). |

- `expert_id` is required, because both access and erasure depend on it. For e-sign it is the
  contract's expert, so the `contracts` row must be committed before the envelope is created.
- Answers only ever update a row, and only if it still holds what was read. The first answer
  wins, and a late one cannot bring back a row that erasure deleted. The fake
  pages send a client-generated answer UUID. The winning answer saves its ID
  with the result. A replay returns the saved result. Owner-only status reads
  show the pending or final state while the parent link remains active.
- `CASCADE`: like `sessions`, it is worthless without its owner.
- Index `(created_at)`: the cleanup.

### `fake_pdf_artifacts`

Fake e-sign reserves a random key before starting a PUT. The reservation fence lasts 30
seconds. The signer stops waiting and aborts the SDK request after 10 seconds, including time
to reserve the key. One S3 request is issued without SDK retries. Sixteen active reservations
per envelope can hold places until the reservation expires. Promotion locks the exact live
reservation and removes it in the transaction that saves the first answer. Erasure detaches
remaining reservations and records unfiled signed keys in the same transaction.
Explicit cleanup does the same fencing and attempts deletion after commit. The
opaque `cleanup_ref` lets a retry find a detached artifact. A signed or deleted
file with a `files` row follows the file hold and tombstone policy.

The worker claims due unfiled keys in batches of eight and fences promotion.
Each claim gets a fresh token and five-minute lease. Explicit cleanup and the
worker check the token and lease when they extend after HEAD, release a failure
or finish. A request that was already sent just before lease loss can reach
storage. It can only delete the same permanently fenced, unfiled object key.
A stale response cannot update a new claim.

Abandoned reservations first become due after the upload window and a 30-second
grace period. Erasure makes detached reservations due immediately. An early probe
rechecks at the end of the upload window. A definite PUT response ends cleanup
after deletion or an absence check. An ambiguous PUT receives the ordinary follow-up
probes after 1, 5 and 30 minutes, then one final probe 60 minutes later. If the
result is still unknown, the durable fence remains without a due date. The final-prefix
residual risk is described in
[Object deletion](#object-deletion).

### Talent tables

These belong to talent intelligence. The schema is in
[talent.ts](../packages/db/src/schema/talent.ts).

| Table                    | What it holds                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `talent_profiles`        | One row per expert. `revision` goes up when their facts change, so an edit based on an older revision can be refused.     |
| `cv_parses`              | One row per CV file. It keeps its ID and order when it's retried. Orders of 0 or less are older files, kept as history.   |
| `cv_work_grants`         | One row each time we agree to read a CV. They count towards an expert's 10 reads in 24 hours.                             |
| `profile_fields`         | The live profile, one row per field. Each value has its own source and quotes. A parse must not change a protected field. |
| `profile_suggestions`    | Where a newer CV disagrees with a protected field. Each field can have one open suggestion.                               |
| `project_match_rules`    | A project's saved matching rules. Without a row, ranking uses the project's own tags.                                     |
| `credential_reviews`     | What ops decided about exact credential evidence. Rows are only added. The newest for that evidence counts.               |
| `talent_sweep_positions` | Where each CV recovery sweep got to. It holds only a sweep name and the last ID it handled.                               |

- **JSONB:** `cv_parses.result` and `coverage`, `profile_fields.value` and
  `project_match_rules.items` have shapes that the API checks. Profile values vary by field.
  Use `JSON_NULL` to clear one, because Drizzle saves a plain `null` as SQL NULL, which
  the column refuses.
- **Checks in the database:** a parse can have at most 11 attempts and 2 manual retries. It
  has a claim only while it's being processed, CV text and results only when it's ready or
  superseded, and a next attempt time only when it's queued. CV text can be up to 100,000
  characters, results and field values 2,000,000 bytes, and coverage 100,000 bytes.
- **Checks only in code:** the database doesn't limit an expert to 10 reads a day, give each
  parse only one first grant, or check that status changes follow the right order. Code
  that does these must hold the expert lock.
- **Links:** anything that cites a parse also includes the expert's ID in its foreign
  key, so it can't cite another expert's CV. The same goes for a parse and its file.
- **Migration:** use the full maintenance window, with writers paused, until
  `20261201164830_talent_tables` finishes. It first locks `users`, `projects`,
  `expert_profiles` and `files` in `SHARE ROW EXCLUSIVE` mode. Row locks taken in the
  right order don't control the order of table writes, so it can still deadlock
  (`40P01`) or wait over two seconds for a lock (`55P03`). Either error rolls the whole
  file back. Find and remove the competing transaction, then run it again. Don't add
  automatic retries. Start Talent writers only after it finishes. A database that ran an
  earlier version of this migration can't be upgraded, so recreate it.
- **Not finished:** the code that clears Talent data during erasure and the recovery code
  that uses `talent_sweep_positions` aren't in yet. The app refuses all erasure, so
  nothing clears these tables. **Don't store real people's data in them until erasure is
  finished and tested.** Ops pages already show no Talent facts for an erased expert.

## Database functions and triggers

| Object                                                        | On                                                                                        | What it does                                                                                                                                                                                                                                                                                                                                                              | Why in the database                                                                         |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `normalize_email(text)`                                       | `users.email_normalized`                                                                  | Lower-cases, drops `+tag`, and for `gmail.com`/`googlemail.com` drops dots and unifies the domain. `IMMUTABLE`.                                                                                                                                                                                                                                                           | Used by a generated column, so it cannot be skipped.                                        |
| `set_updated_at()`                                            | every table with `updated_at`                                                             | `BEFORE UPDATE`: sets `updated_at = now()`.                                                                                                                                                                                                                                                                                                                               | Same behaviour for ORM and raw SQL.                                                         |
| `create_expert_profile()`                                     | `users`                                                                                   | `AFTER INSERT WHEN role = 'expert'`: inserts the empty profile.                                                                                                                                                                                                                                                                                                           | Guarantees the 1:1 invariant for every writer.                                              |
| `tags_are_normalized(text[])`                                 | CHECKs on every `skills`/`domains` column                                                 | True when every tag is lower-case, trimmed, not empty and unique. `IMMUTABLE`.                                                                                                                                                                                                                                                                                            | GIN matching is exact; a mixed-case tag is a silent search miss.                            |
| `forbid_events_change()`                                      | `events`                                                                                  | `BEFORE UPDATE OR DELETE` (row) and `BEFORE TRUNCATE` (statement), both `ENABLE ALWAYS`: raises SQLSTATE `23001`.                                                                                                                                                                                                                                                         | Append-only must hold against any client, in any replication mode.                          |
| `forbid_change_after_publish()`                               | `assessment_versions`, `contract_template_versions`                                       | `BEFORE UPDATE OR DELETE`: raises SQLSTATE `23001` when `OLD.published_at` is set.                                                                                                                                                                                                                                                                                        | Graded attempts and signed contracts must keep pointing at unchanged content.               |
| `enforce_attempt_rules()`                                     | `assessment_attempts`                                                                     | Every insert, and every update that un-voids an attempt or changes its expert, assessment or version. The version must exist and be published (`23514`, `assessment_attempts_published_version`); then the limit, under the shared per-expert lock (`23514`, `assessment_attempts_max_attempts`), at READ COMMITTED only (`25000`, `assessment_attempts_read_committed`). | The limit must hold under concurrency and for every writer.                                 |
| `require_published_template_version()`                        | `contracts`                                                                               | `BEFORE INSERT OR UPDATE OF template_version_id`: raises `23514` (`contracts_published_template_version`) for a version that is a draft or does not exist. Leaving a missing version to the FK would let a draft be committed between the two checks; the same holds for attempts.                                                                                        | A contract must be rendered from text that can no longer change.                            |
| `freeze_signed_contract()`, `forbid_signed_contract_delete()` | `contracts`                                                                               | `ENABLE ALWAYS` protects signed evidence and prevents deletion of signed rows, truncation, and ordinary writes to `hold_released_at`.                                                                                                                                                                                                                                     | Signed evidence and release records survive normal DML.                                     |
| `clear_signed_contract_personal_data(uuid, uuid[])`           | called by `eraseExpertPersonalData`                                                       | `SECURITY DEFINER`, no `EXECUTE` for `PUBLIC`. Through the private `drizzle.contract_hold_release` command view, clears personal data and records the release of the given erased expert’s exact approved signed contracts. Returns newly released IDs. Raises `55000` (`contracts_signed_erasure_only`) if the expert is still active.                                   | Never call it by hand in this version.                                                      |
| `require_available_contract_pdf()`                            | `contracts`                                                                               | `ENABLE ALWAYS` locks a newly attached or newly signed PDF `FOR SHARE`. Rejects a missing file (`23503`, `contracts_signed_file_fk`) or a deletion tombstone (`23001`, `contracts_signed_file_available`).                                                                                                                                                                | Linking and retirement serialize on the file, including when the signing guard is disabled. |
| `guard_held_contract_pdf()`                                   | `files`                                                                                   | `ENABLE ALWAYS` checks for unreleased signed contracts after acquiring the file lock for retirement, first purge acknowledgement, hard deletion of a live file or a live file identity change.                                                                                                                                                                            | Every writer gets `23001` (`files_signed_pdf_held`) for a held PDF.                         |
| `require_available_cv()`                                      | `expert_profiles`                                                                         | New or changed non-null CV links lock the file `FOR SHARE`. Rejects a missing file (`23503`, `expert_profiles_cv_file_fk`) or a retired file (`23001`, `expert_profiles_cv_file_available`).                                                                                                                                                                              | Clearing the link, including FK `SET NULL`, still works.                                    |
| `preserve_file_tombstone()`                                   | `files`                                                                                   | `ENABLE ALWAYS` row and truncate triggers protect retired rows, prevent pre-retired inserts and allow one purge acknowledgement.                                                                                                                                                                                                                                          | A late deletion job can never target a replacement object via a reused database key.        |
| `freeze_application_step_identity()`                          | `application_steps`                                                                       | `BEFORE UPDATE` when the application, job or job step changes: `23001`, `application_steps_identity_frozen`.                                                                                                                                                                                                                                                              | A result belongs to the requirement it was earned for.                                      |
| `guard_user_erasure()`                                        | `users`                                                                                   | When `anonymized_at` is first set: READ COMMITTED only (`25000`, `users_erasure_read_committed`) and takes the row `FOR UPDATE`. Afterwards `anonymized_at` cannot change, and `email`, `full_name` and `password_hash` can only become the erased placeholders (`23001`, `expert_personal_data_erased`).                                                                 | Every guard below relies on this row.                                                       |
| `refuse_personal_data_after_erasure()`                        | The tables listed under [No personal data after erasure](#no-personal-data-after-erasure) | Refuses a write that would give an erased person new personal data: `23001`, `expert_personal_data_erased`.                                                                                                                                                                                                                                                               | A late worker must not undo an erasure.                                                     |
| `freeze_used_job_step()`                                      | `job_steps`                                                                               | `BEFORE UPDATE` when `kind` or `assessment_id` changes: raises `23001` if any `application_steps` row uses the step.                                                                                                                                                                                                                                                      | Passed steps must keep meaning what they meant.                                             |
| `touch_status_changed_at()`                                   | `applications`, `application_steps`                                                       | `BEFORE UPDATE` when `status` changes and the writer left `status_changed_at` alone: sets it to `clock_timestamp()`. `now()` is the start of the transaction, so an older transaction that commits last would move the clock back.                                                                                                                                        | Every queue sorts by it; one forgetful writer would misorder all of them.                   |

Assessment delivery adds these guards. Most raise `23001` with the constraint in brackets.
Their triggers are `ENABLE ALWAYS` unless noted:

- `check_assessment_attempt_child_owner()`: delivery, receipts, decisions and actions must
  name the attempt's own expert (`23514`, `assessment_attempt_child_owner`). These are
  ordinary triggers. It takes no lock, because an attempt's expert cannot change.
- `preserve_assessment_history()`: receipts, decisions and actions cannot be changed,
  deleted or truncated. Private columns can only be cleared (`assessment_history_frozen`).
- `preserve_assessment_time_limit()`: a delivery row keeps its attempt, expert and original
  limit, and cannot be deleted or truncated (`assessment_original_time_limit_frozen`).
- `check_assessment_adjustment_change()`: extra time goes from requested to approved or
  declined, and from approved to replaced or withdrawn. A saved decision never changes.
  Deciding needs a request ID and hash, and only a withdrawal has a withdrawal hash
  (`assessment_adjustment_frozen`).
- `check_assessment_adjustment_insert()`: inserted extra time follows the same rules for
  request IDs and hashes (`23514`, `assessment_adjustment_incomplete`).
- `check_assessment_adjustment_removal()`: extra time can only be deleted once its expert's
  `anonymized_at` is set, and never truncated (`assessment_adjustment_frozen`). It takes no
  lock, because `anonymized_at` never changes once it is set. `users_guard_erasure`
  enforces that, but it is not `ENABLE ALWAYS`, so it does not run in replica mode.

Every function has a fixed `search_path` of `pg_catalog, pg_temp` and names tables with
their schema, so a caller's `search_path` or temporary tables cannot redirect it. A test
checks every function in `public`; add
`SET search_path = pg_catalog, pg_temp` to yours.

### Lock order

1. Discover every existing user that a write will lock through an update, guard,
   or FK, including staff, actors, recipients, previous and new owners, and experts
   reached through a profile, application or integrity signal. Prelock those users
   in ascending UUID order at the strongest mode needed for the entire transaction.
   Recheck links used for discovery under their parent row locks and restart if they changed.
2. Prelock existing parent rows before writing children. Use the modes below and
   lock multiple rows in the same table in ascending primary-key order. Take existing
   rows in this order when a transaction needs several groups.

   `users` → `projects` → `jobs` → `assessments` → `assessment_versions` →
   `contract_templates` → `contract_template_versions` → `job_steps` →
   `expert_profiles` → `applications` → `application_steps` → `offers` →
   `contracts` → `files` → `upload_objects` and `expert_cv_attachments` → `notes` →
   `assessment_attempts` → `assessment_attempt_delivery` → `assessment_start_receipts` →
   `assessment_decisions` → `assessment_attempt_actions` → `assessment_adjustments` →
   `assessment_attempt_grants` → `assessment_result_baselines` →
   `expert_step_results` → `identity_verifications` → `integrity_signals` →
   `project_assignments` → `sessions` → `fake_operations` → `fake_provider_states` →
   `fake_pdf_artifacts` → `events` → `notifications` → `assessment_recovery_progress`.
   Attempt recovery moves its saved position last, just before the `recovery_leases` fence.
   Erasure locks shared integrity signals by ID and records `user.erased` after the CV,
   fake-provider retirement and module scrub writes.

   During erasure, the advice to take shared parent locks before writing children
   applies to `beforeErase`. Before its first write, plan and lock every non-null
   FK parent of any row updated more than once in the transaction, including by core
   or `run`, even when the key stays the same. PostgreSQL can recheck unchanged FKs
   on a later update. Put parent users in `discoverUsers` and take at least `FOR KEY SHARE` at each
   parent's place in the order, using the mode needed by the whole transaction.
   Lock the expert's profile `FOR NO KEY UPDATE` before applications. Lock repeated
   rows by ID and leave integrity signals to core. Core scrubs the expert's rows
   under its exclusive user lock. A file-only lock holder must finish without
   going back for projects or other earlier rows.

   By the time `run` executes, core holds the integrity-signal locks. No module's
   `run` may acquire locks on shared rows earlier in the order, including locks
   taken by FKs or triggers. This includes unchanged FKs rechecked when a row is
   updated again, even on repeat erasure. Do that work in `beforeErase` or in a
   separate transaction, such as a queued job.

Before any new assessment write that saves an ops request ID is turned on, all such writes
must take one transaction-level advisory lock on the ops user and that ID.
`grantAssessmentAttempt` does not take it yet, so add it there first. The lock comes before
every other lock, including user locks, and before the check for an earlier use of the ID.
No unique index covers every table that saves these IDs. Each transaction takes only one lock.

Grant and limited Start serialize on the expert's `FOR NO KEY UPDATE` lock.
Grant takes `FOR SHARE` on the active ops actor in ascending user-ID order so the
role/status check survives the write. Applications void through `voidAssessmentAttempt`.
It discovers the owner, locks the expert `FOR UPDATE` and FK-only users `FOR KEY SHARE`
in ascending order, then locks and rechecks the attempt. Include any stronger actor lock
needed by the caller's authorization or writes in the initial user lock plan.

Raw SQL voids must follow the same user-first order, recheck ownership and erasure, and
use READ COMMITTED. The trigger also locks and checks the expert as a backstop. An
unlocked raw UPDATE already holds the attempt when its trigger requests the expert.
It can deadlock with erasure or any user-first writer updating the same attempt.
A transaction assigning an attempt as a step's source locks the existing step first
under this order. When creating a new step and its attempt, insert the step, insert
the attempt, and then set the step's source.

**Talent rows** come after all the core parents they need, and before events and
notifications. Lock `project_match_rules` straight after its project. In a profile write,
lock `talent_profiles`, then `cv_parses`, then fields, suggestions and reviews. Lock
rows in the same table by ascending ID.

3. Insert new parents before their children, for example a new event before its
   notification. When a new parent needs another existing row, prelock that existing
   row up front. Ordinary read-only transactions need no row locks.

| Existing row                                                                                                                                        | Lock to take up front                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| User being erased, expert passed to a personal-data helper, user being deleted or having an FK-target key changed (including the unique email key)  | `FOR UPDATE`                                                                                                                              |
| User in a counting limited-attempt write, or user receiving only a non-key account update                                                           | `FOR NO KEY UPDATE`                                                                                                                       |
| User whose non-key fields authorize a write, such as an ops actor who must still be active                                                          | `FOR SHARE` unless the transaction already needs a stronger lock.                                                                         |
| User referenced only by an FK or by a personal-data guard                                                                                           | `FOR KEY SHARE`                                                                                                                           |
| FK-only parent such as a project, job, template or version, profile, application, application step, offer, or event                                 | `FOR KEY SHARE`. Use it for both direct and composite FK parents. The offer guard uses it to recheck application ownership.               |
| Available PDF or CV selected for new evidence                                                                                                       | `FOR SHARE` on the file after the profile and any existing contract row. This conflicts with retirement and is stronger than the FK lock. |
| Existing non-user row to update without changing an FK-target key, including a file's upload confirmation, soft retirement or purge acknowledgement | `FOR NO KEY UPDATE`                                                                                                                       |
| Row to delete or change an FK-target key on, and file being locked by erasure before its reference scan                                             | `FOR UPDATE`. A file's ID, owner and unique key are key columns for locking.                                                              |

Before hard-deleting an active file, include each referencing profile's user
`FOR KEY SHARE` in the user lock set because `SET NULL` can fire the personal-data
guard. Prelock the referencing profiles `FOR NO KEY UPDATE` for `SET NULL`, or `FOR UPDATE` if the transaction also changes
their key or deletes them. Prelock referencing contracts `FOR KEY SHARE` for the
restrict check. Then take the file's `FOR UPDATE` lock. Retired files cannot be
hard-deleted. Use READ COMMITTED for retirement, purge acknowledgement, hard deletion
of a live file and changes to its ID, owner or storage key. The file UPDATE or DELETE
locks the row before the guard checks holds in a fresh snapshot. Signing or linking uses
`FOR SHARE` on the file, so signing first makes retirement see the hold and retirement
first makes signing see the tombstone. File guards read contract rows without locking them.
Apply the same child-prelock principle when a parent delete can cause
FK actions on earlier groups, or do those operations in separate transactions.

In `confirmUpload`, discover the file owner and the user making the change before
writing. Lock the actor and any owner dependencies in UUID order. Take the
expert owner `FOR UPDATE` and an ops actor authorizing the request `FOR SHARE`.
Share-lock the file when reserving and arming a checked copy. For publication,
reacquire the user locks, then lock the file `FOR UPDATE` to change its unique key.
Take the candidate ledger row after its parent file. Attachment takes the
expert `FOR UPDATE`, the profile `FOR NO KEY UPDATE` and the CV `FOR SHARE`.
A submit that only captures a CV takes the expert `FOR NO KEY UPDATE`, prelocks
its profile for reference and locks the application before sharing the checked file.
Take a stronger user lock first if another write needs it. The trigger uses
`FOR NO KEY UPDATE NOWAIT` on the expert and `FOR SHARE OF f` on the CV.
A concurrent foreign-key-only `KEY SHARE` is compatible. Trigger contention maps
to HTTP 409 `application_cv_busy`, which a submit caller can retry.

An event-only writer still prelocks any `actor_user_id` user and any user whose profile
it references `FOR KEY SHARE`, followed by the referenced profile `FOR KEY SHARE`.
A notification writer also prelocks its recipient user and any existing referenced
event `FOR KEY SHARE`. A polymorphic subject ID alone has no FK.

Call `lockExpertsForPersonalData(tx, expertIds, referenceOnlyUserIds)` once before
taking other row locks. It takes `FOR UPDATE` for the experts being written and
`FOR KEY SHARE` for reference-only users in one ID order. Use
`lockExpertForPersonalData(tx, expertId)` when exactly one user is needed. Explicitly
lock all users in order when the transaction needs a different combination. Erase
one expert per READ COMMITTED transaction. Erasure locks that expert and the event
actor before touching other rows.

Apply the same order to bulk writes. An UPDATE locks its target before row triggers
run. An event FK can hold `KEY SHARE` while another writer holds `NO KEY UPDATE` on
the user. A subsequent limited-attempt write and email change can then deadlock.
Take the required lock strengths up front and keep transactions short.

Retry the whole transaction on `40P01` or `40001`. Hand off external deletion work
only after commit.

A table added later with an `updated_at` column must create its own trigger (the baseline
loop only covers tables that existed when it ran); a test fails until it does:

```sql
CREATE TRIGGER <table>_set_updated_at BEFORE UPDATE ON <table>
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
```

Changing `normalize_email` later means dropping and re-adding the generated column (a
rewrite of `users`); plan it as an off-peak migration.

#### Pipeline tables

The pipeline tables have these places in the order above. Lock every user first,
in ID order. Several of these tables have no erasure guard to lock the user, so
do not rely on a trigger for it. Lock rows in one table by ID.

- `project_staffing_state`, then `project_test_requirements`: after `projects`
- `job_listing_details`: after `jobs`
- `step_waivers`: after `application_steps`
- `project_invitations`, then `offer_supersessions`, `project_consents` and
  `agreement_addenda`: after `offers` and before `contracts`
- `result_change_notices`: after `expert_step_results`
- `provider_operations`: after `contracts`, `files` and `identity_verifications`,
  and before `integrity_signals`
- `project_assignment_terms`, then `headcount_challenges`: after
  `project_assignments`
- `application_decision_requests`: after all the module rows above and before
  `pipeline_sweep_cursors` and `events`
- `pipeline_sweep_cursors`: after the module rows it covers and before outbox rows

Consents come before assignments. The link triggers lock the rows they check in
these orders, after the writer has locked the users:

| Write                                        | Rows the trigger locks                           |
| -------------------------------------------- | ------------------------------------------------ |
| Consent or agreement text from an offer      | application, then offer, then the text's consent |
| Consent or agreement text from an invitation | invitation, then the text's consent              |
| Replacement offer (`offer_supersessions`)    | both offers, by ID                               |
| Provider operation                           | contract, then identity check                    |
| Assignment terms                             | consent, then assignment                         |
| Waiver                                       | application                                      |
| Saved decision request                       | expert (`FOR KEY SHARE`), then application       |

These are `FOR SHARE` unless the table says otherwise, except that agreement text
with no consent locks its offer `FOR NO KEY UPDATE`. That write, and changing the owner of a linked record, need
READ COMMITTED. When you change that owner, lock both owners first. A writer
that will update one of these parent rows must take the stronger lock up front.
Taking `FOR SHARE` and then upgrading can deadlock.

**Evidence and private text.** `agreement_addenda` and `project_assignment_terms`
keep their rows: deletes and truncates are refused (`23001`), even when
triggers run in replica mode. There is no approved way to purge them yet. New
agreement text cannot be empty (`23514`, `agreement_addenda_text_required`),
but erasure can clear it later. Text with no project is allowed once, for an
accepted project offer that has no consent. Its `accepted_at` must be the
offer's exact `responded_at`, copied in SQL, with no test IDs. Once an offer is
sent, or an invitation is saved, its message can only be cleared. A waiver keeps
its step, author and time. Its reason can only be cleared, and only once the
expert has been erased (`23001`, `step_waivers_reason_erasure_only`). Waivers are
kept too, so repeating a decision can compare every one: deletes and truncates
are refused (`23001`, `step_waivers_no_delete` or `step_waivers_no_truncate`).
These waiver guards also run in replica mode. But clearing a reason relies on
`users_guard_erasure`, `applications_keep_linked_owner`,
`application_steps_freeze_identity` and foreign key checks, which do not. A
session allowed to use replica mode could get around them and clear the reason
for an expert who has not been erased. The guard that refuses a new reason for
an erased expert does not run in replica mode either.

**Saved decision requests.** `application_decision_requests` keeps one row per
ops user and request ID, so repeating a request can return its first result. The
same ID from another ops user is a different request. Reasons are not stored
here. `review_version` is a hash of what ops was shown. Someone could guess the
original values and check them against it, so treat it as private data. Every
new row needs it. The only change allowed is clearing it for an expert who has
been erased. Other changes, deletes and truncates are refused (`23001`), even
when triggers run in replica mode. Inserting a row also refuses an erased
expert, and returns `40001` if the application moved to another expert during
the check. An application with a saved request can't move to another expert.

The rule about erased experts also relies on `users_guard_erasure`,
`applications_keep_linked_owner` and foreign key checks, which do not run in
replica mode. A session
allowed to use replica mode could get around them and clear the hash of an
expert who has not been erased. It could not set a different hash. The planned
`aptura_app` role can't use replica mode, but the login used today may be able to.

After the trigger, the foreign keys lock the ops user and the application
`FOR KEY SHARE`, so lock both before the insert. Updating a row a second time in
one transaction also checks its unchanged foreign keys again. For a request,
that locks the ops user and the application. For a waiver, it locks its author
and the step. Erasure must not do that. Its `run` hook does not exist yet, but
it must clear each hash and each waiver reason at most once, and only where it
is not null.

**IDs that private-data and owner checks rely on.** The IDs of `users`,
`applications`, `application_steps`, `contracts`, `identity_verifications` and
`project_assignments` never change, even if nothing refers to the row (`23001`,
`record_id_frozen`). This also applies in replica mode. A foreign key only
checks that a row with that ID exists. Without this rule, one statement could
change a row's ID and give the old ID to another expert's row. Saved requests,
waivers, provider operations or assignment terms would then belong to that
expert. Swapping two users' IDs could make a live expert look erased, so their
waiver reasons or saved versions could be cleared. The owner guards do not cover
this, because no owner column changes. The trigger reads nothing and takes no
more locks.

**Waivers and their steps.** Every writer of `step_waivers` must lock the steps
at least `FOR KEY SHARE` before it inserts. The insert guards lock the
application. If there is a reason, they lock the expert first. They do not lock
the step, and the foreign key only locks it at the end of the statement.
Without this lock, another transaction could delete a step and reuse its ID
while the insert waits. The planned ops decision must use `lockApplications`,
which locks every step it finds `FOR NO KEY UPDATE`. It isn't built yet. Its
step race needs a real test before any waiver writer is connected. No supported
code can delete a step that could get a waiver. The database does not enforce
these rules.

**Who can clear private text.** The database lets any role that can update the
table clear agreement text and over-target reasons, even for an expert who has
not been erased. Today that is the app's login. Later, it is the planned app and
eraser roles. Those roles can also clear sent offer and invitation messages. A
`reopen_reason` can be cleared while its check stays valid. The database also
lets a provider `url` be cleared when its state changes to one that has no link.
That includes moving back to `creating`, not only ending the work. Among the
pipeline fields listed here, only waiver reasons and saved decision versions
must wait for erasure. Signed contracts have their own rules. App code must not
clear agreement text or over-target reasons for an expert who has not been
erased. **The database must enforce this before real agreements are saved.**

**Releasing these guards.** Pause writers before you apply the migration that
adds them. Resume them only after it succeeds, the final grants are applied and
compatible code is deployed. Keep them paused if it fails. It locks `agreement_addenda` before
`offers`, but accepting or replacing an offer can use the opposite order, so the
two can deadlock. Normal reads can continue. Postgres cancels either the
migration or the other transaction. If it is the migration, the whole file rolls
back and can be run again.

**Opening a phase.** Code that opens an application phase locks the expert
`FOR NO KEY UPDATE` or stronger **before it reads any result**, and holds it
until commit. Otherwise the reconcile job could skip the application while the
writer still uses an old result. Every writer of consents, contracts, identity
checks and provider operations also locks the expert in a mode that conflicts
with `FOR NO KEY UPDATE` before its first change. The reconcile job relies on
this, because it reads those rows without locking them. An event's `occurred_at`
does not show which transaction got a lock first.

**Saved results.** While the app runs, only `pipeline.reconcile_attempt` writes
`expert_step_results`. `refreshApplicationTests` uses the same step code, but
only updates one application's steps. Seed and reset also write results. Before
a decision, check each required test's newest decision as well as its saved
result, and use one database time read after the locks. They must agree.
Otherwise wait for the job.

#### Pipeline data after erasure

These guards refuse new private data for an erased expert (`23001`,
`expert_personal_data_erased`). Clearing it still works.

| Table                           | Refused                                                 |
| ------------------------------- | ------------------------------------------------------- |
| `project_invitations`           | a `message`                                             |
| `agreement_addenda`             | `terms_text`                                            |
| `provider_operations`           | any insert; a new owner, `url` or `reopen_reason`       |
| `step_waivers`                  | a `reason`, checked through the step's application      |
| `project_assignment_terms`      | an `over_target_reason`, checked through the assignment |
| `application_decision_requests` | any insert, checked through the application             |

`project_consents`, `result_change_notices` and `headcount_challenges` have no
guard, so their writers must lock the expert and check for erasure. Consent keeps
its agreed pay as history, and notices keep scores. Normal reads must leave out
erased experts.

**Some connected code can already write private data here, but the pipeline's
erasure hooks do not exist yet.** Starting an identity check saves a provider
`url`, reopening an operation saves a `reopen_reason`, and `reconfirmConsent` can
save agreement text. Core erasure does not clear these. **In this version,
`eraseExpert` refuses every request before it reads or changes anything, and it
must stay that way until every erasure hook is complete.** This version is only
for a trial with made-up data. **Do not use it with real data until full erasure
has been built, tested and reviewed.** The hooks are planned:

- `beforeErase` will end active assignments. It will also cancel unanswered
  offers and invitations, unused consent and unfinished provider work. One update
  will cancel each provider operation and clear its `url` and `reopen_reason`.
  Events will be recorded here, before core erases the expert.
- `run` will clear any private text that is left: invitation messages, agreement
  text, waiver reasons, over-target reasons, reopen reasons and the
  `review_version` of saved decision requests. It will also queue
  cleanup using only IDs. It can run again for an expert who is already erased,
  and must follow the rules for `run` in [Lock order](#lock-order).

## Deletion, erasure and retention

**Hard delete of a user** works only while the user has no history. `sessions`,
`notifications` and the `expert_profiles` row cascade. Anything else (an application, a
file, an event) blocks the delete with a foreign-key error. This is the documented rule
tested in `constraints.test.ts`.

**This version can't complete an erasure request.** Not every module can clear its
personal data yet. `eraseExpert` always refuses a first erasure, a repeat or a
signed-evidence release before it uses the database. This stops it from erasing only
some of the data. **Before using real people's data,** finish and test every module's
hook, cleanup and recovery. Check every table and stored file too, then let
`eraseExpert` run. The database protections stay on.

**How erasure will work (GDPR Art. 17 and similar).** Below are the core steps, which have
tests, and the rules for module hooks. The app can't run them in this version. History
rows are kept; personal data is removed. Application code will call
`eraseExpert(db, expertId, options)` in `apps/api/src/core/erasure-hooks.ts` with the eraser
connection. `createErasure` owns the READ COMMITTED transaction and calls
the database primitive once inside it. The worker boundary test looks for either function's
name in the API and worker `src` folders. It checks `.ts` files, except tests, `testing/`
and `erasure-hooks.ts`. It can miss indirect names, other file types, code elsewhere and
raw SQL, so it doesn't prove there's no way around the refusal. The
database test seeds the database,
erases an expert and then searches **every column of every table** for the expert's name,
email and phone. It finds nothing in the seeded data. That includes `events` only because
the seed keeps to the payload rule; a second test shows that the database does not clean
event payloads.

The database primitive takes a transaction (`Tx`). A plain `Db` is a type error, and also throws at run time,
because a failure half-way would leave a partial erasure with no list of files to delete.
A `Tx` whose callback has already returned cannot be detected. The transaction must be READ
COMMITTED: with an older snapshot, erasure would miss rows committed while it waited for the
lock, so it throws. The function performs these steps in one transaction.

0. Discover and lock all planned users, then check the expert, actor and isolation
   level. If the locked expert has no anonymization timestamp, run the registered
   `beforeErase` step before the first core write or non-user lock. The step receives
   the normal erasure input and the verified `actorUserId` (null for the system).
1. `users`: `email` → `erased-<id>@erased.invalid`, `full_name` → `Erased user`,
   `password_hash` → an unusable value, `status` → `deactivated`, `anonymized_at` → now (a
   second run keeps the first date). (No `+` in the address: `normalize_email` drops a `+tag`, which would give every erased
   user the same `email_normalized` and flag them all as duplicates of each other.)
2. `expert_profiles`: nulls every personal column, `parsed_cv` and `embedding`, empties the
   tag arrays, sets `pool_status = 'blocked'` so the row never shows up for staffing.
3. `applications` and `offers` clear `decline_reason` and `message`.
4. `contracts` locks existing rows and clears unsigned `merge_data`, `signer_name`,
   `signer_ip` and `void_reason`. Contracts with a signing timestamp, including voided
   contracts, remain held until a release is saved. To approve new releases, supply `keepSignedContracts: false`
   with `approvedSignedContractIds` captured when those specific signed contracts were
   approved. Store that list with the request and reuse it across reruns and transaction
   retries. An empty list releases nothing. Hold existing expert-wide requests for
   review unless the original approval record identifies the exact signed contracts.
   Earlier committed releases carry forward automatically. A repeat keeps the original
   release timestamp.
5. `files` locks the expert’s file rows and then checks for held contracts and CV links in a
   fresh snapshot. A contract protects its PDF when `signed_at` is set and
   `hold_released_at` is null. A later contract with an unreleased hold protects the
   PDF even when the caller repeats a prior approval. The result contains committed
   tombstone candidates once this transaction succeeds, including earlier pending keys
   that still qualify. Follow the [object deletion procedure](#object-deletion).
6. `notes` blanks `body` and sets `deleted_at`.
7. `assessment_attempts` clears `responses` and `grading`. `assessment_attempt_grants` clears the private `reason` and `input_hash`. Scores, result origins and quota records stay.
8. `identity_verifications` clears document type, country, failure reason and result
   summary. It returns vendor references for the deletion request.
9. `integrity_signals` clears evidence and resolution notes when either expert matches.
10. `project_assignments` clears `removal_note` and `role_title`.
11. `sessions` deletes the expert's sessions.
12. `fake_provider_states` deletes provider data and fences unfiled PDF reservations. Its
    operation records remain opaque, and filed PDFs follow the hold and tombstone rules.
13. Registered `run` hooks scrub module rows and queue cleanup with the supplied
    transaction. They run for every erasure, including signed-contract releases. The
    assessments module has no hook yet, so no code may write to its delivery tables until one
    is added. That hook must clear its hashes, reasons, marks, feedback and notes, delete extra
    time, and queue a job for each unfinished attempt. That job ends the attempt in a later
    transaction, because updating it again here could lock shared rows too late.
14. `events` appends one `user.erased` event on the first erasure. Retries and later hold
    releases keep the original event.
15. `notifications` deletes the expert's notifications. The erasure entry point flushes
    the modules' ID-only cleanup requests into the outbox before committing.

Declare extra user locks with the hook's read-only `discoverUsers` callback. Declare the
strongest required mode for each user, including users reached by a guard or foreign key.
The callback receives no `actorUserId`. Core includes the actor with `FOR KEY SHARE`,
merges the expert and declared user locks, and takes them in UUID order. Include every
user named by `beforeErase` events in that initial plan. Neither step may use helpers
that lock a late user or strengthen an existing user lock. Recheck the discovered
links after taking all planned locks and before writing. If a link changed, abort.
A normal error is not retried automatically. The hook owner must arrange to retry the
entire erasure in a fresh transaction with rediscovery.
Strand 1 (applications and staffing) owns `beforeErase` for state transitions that
must precede anonymization and record events on the expert's timeline. Registration
allows one owner because separate hooks can each obey the row order and still reverse
it across hooks. Repeat erasures skip the step, including for experts erased before
the hook was added. Before release, check already-erased experts for active staffing
or open applications. Use `run` for repeat-safe scrubbing and cleanup, subject to the
shared-row lock restriction above. The event writer continues to refuse ordinary
events naming an erased expert. Event payloads contain only IDs and fixed values.
Keep outside work in queued handlers. Queue stable, lowercase UUIDs through
`enqueueCleanup`. The handler rereads committed state and rechecks whether the expert
has been erased and whether deletion is eligible.
An exception aborts core changes, both module steps, events and outbox inserts. The
entry point retries only deadlocks and serialization failures that rolled back. Each
retry uses a fresh transaction and the same approved signed-contract IDs.

Recordings and other large objects are covered by the file retirement step. Fake provider
state is deleted in the same transaction, and unfiled PDFs retain key-only cleanup records.
Erasure reports these separately as `fakePdfKeys`. The fake PDF worker owns those deletions
after commit. `storageKeys` contains caller-owned file tombstones only. It
excludes every worker-owned key even before a worker claims it. Apply the
eligibility checks below to the caller-owned keys after commit.

### No personal data after erasure

Without protection, a worker that read an expert's answers before the erasure could write
them back as grading after it. There are two layers.

**Code that writes personal data** takes the [ordered user locks](#lock-order) first.
The personal-data helpers throw `ExpertErasedError` if the expert has been erased. Workers should treat that error as "done, drop the job"; retrying
never helps.

**The database** refuses these writes even when the caller forgets the lock: `23001`,
constraint `expert_personal_data_erased`. In both layers an erasure that started first makes
the writer wait and then fail, and an erasure that starts later waits for the writer and
then clears what it wrote. At REPEATABLE READ and above, a writer whose snapshot is older
than the erasure fails with `40001`. Clearing these values, and changing any other column,
still works. Tables covered:

| Table                               | Refused for an erased person                                                                                                                                          |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`                             | an insert with `anonymized_at` set (`23001`, `users_anonymized_at_on_insert`); un-erasing; any `email`, `full_name` or `password_hash` except the erased placeholders |
| `fake_provider_states`              | any insert or change of owner or provider value                                                                                                                       |
| `sessions`                          | any insert; changes to user, IP or user agent                                                                                                                         |
| `expert_profiles`                   | any value in a column erasure clears, including tags, the CV link, `parsed_cv` and the embedding                                                                      |
| `files` (owner)                     | any insert; a new owner, key, file name or hash                                                                                                                       |
| `contracts`                         | signing or attaching evidence (timestamp, file, hash, e-sign metadata); new merge data, signer or void reason; reassignment. Reasonless voiding retains the hold.     |
| `notes`                             | a `body` that is not empty                                                                                                                                            |
| `assessment_attempts`               | `responses` or `grading` that are not empty. Status and scores are allowed                                                                                            |
| `identity_verifications`            | any insert (it brings a new vendor reference); a new vendor reference or result detail. A status alone is allowed                                                     |
| `integrity_signals` (either expert) | `evidence` or `resolution_note` that are not empty                                                                                                                    |
| `applications`                      | a `decline_reason`; changing the expert; capturing a CV. An existing application can record its first submission timestamp after erasure with an empty CV link.       |
| `offers` (through the application)  | a `message`                                                                                                                                                           |
| `project_assignments`               | a `role_title` or `removal_note`                                                                                                                                      |
| `notifications` (recipient)         | any insert, so **leave erased recipients out of a fan-out**: one of them fails the whole statement; changes to recipient, content or `last_error`                     |

`refuse_personal_data_after_erasure()` also refuses any insert into
`assessment_attempt_delivery`, `assessment_start_receipts`, `assessment_decisions`,
`assessment_attempt_actions` and `assessment_adjustments`. It refuses a new
`last_save_hash` on a delivery row, and any update to extra time.

[Pipeline data after erasure](#pipeline-data-after-erasure) lists the guards on the
pipeline tables. Waivers and assignment terms use `refuse_private_reason_after_erasure()`,
saved decision requests use `check_new_decision_request()` (`ENABLE ALWAYS`), and
the others use `refuse_personal_data_after_erasure()`.

Not covered: `events` (see its payload rule); free text about an expert that has no link to
them, such as a notification to ops that names them; feature-team tables, which need their
own lock call or trigger; and S3. Erasure keeps existing `contracts.esign_reference` as
an audit link. The personal-data guards are ordinary triggers. The file tombstone,
held-PDF and signed-contract evidence protections use `ENABLE ALWAYS`.

Six Talent tables use the same guard: `talent_profiles`, `cv_parses`, `cv_work_grants`,
`profile_fields`, `profile_suggestions` and `credential_reviews`. After erasure, it
refuses every insert and update, except saving a parse as `erased`. A check stops an
erased parse from holding CV text or results. Keep the foreign key names on these
tables, because each guard uses its table's key name. The guards stop new data but
don't delete old data, which is the erasure hook's job (see [Talent tables](#talent-tables)).

### Object deletion

Use the same eligibility check for immediate jobs, retries and post-expiry sweeps. After
the retirement transaction commits, select the specific file row for the job, or select
pending tombstones for the sweep. Wait until every upload grant for that file has expired.
Use the recorded latest expiry. If there isn't one but expiry is bounded by design, wait
out the full maximum lifetime from when a worker first reads the **committed** tombstone.
Never count from `deleted_at`. It can be the start time of the retiring transaction, and
another transaction can issue a grant before retirement locks the file. Save the time the
tombstone was first seen if the wait must survive a restart. Otherwise, start the full
wait again. Issuers must check availability under a lock that
conflicts with retirement and must never issue new grants for tombstones. Account for
uploads started before expiry that can still complete. Where storage has no enforced
completion deadline, use the staging grace and repeat-probe procedure below. Skip other
unmanaged keys whose upload mechanism or expiry is unknown.

```sql
SELECT f.id, f.storage_key
FROM public.files AS f
WHERE f.deleted_at IS NOT NULL AND f.purged_at IS NULL
  AND NOT (
    f.storage_key ~ '^(cv|document|video)/'
    AND f.storage_key <> f.kind || '/' || f.owner_user_id || '/' || f.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.upload_objects AS o WHERE o.file_id = f.id AND o.storage_key = f.storage_key
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.contracts AS c
    WHERE c.signed_file_id = f.id AND c.signed_at IS NOT NULL AND c.hold_released_at IS NULL
  );
```

The upload worker owns keys reserved in `upload_objects` and retired keys under
`cv/`, `document/` and `video/` other than the canonical old presign shape
`<kind>/<owner UUID>/<file UUID>`. That shape is worker-owned when recorded in
the legacy ledger. Keep both worker categories out of any caller-side sweep.
The worker locks the user and file, checks holds, and saves a reservation before
deleting unmanaged final-prefix tombstones. Filed PDFs follow file retention.
Unfiled fake PDFs use their own worker and are never in `storageKeys`.

New presigned keys use `staging/cv/` or `staging/document/` and are never
published. Database triggers prevent marking staging as checked or linking it as
contract evidence. S3 expires current and noncurrent versions and aborts incomplete
multipart uploads at two days. A separate `staging/` rule removes expired
delete markers. Two days exceeds the 15-minute grant, 15-minute transfer grace
and 20-second confirmation deadline. MinIO has no configured lifecycle rule.
A PUT that completes after the worker's final check can remain in the local
bucket. Dispose of that bucket with the local environment.

The first staging delete follows the saved grant expiry and 15-minute grace.
Legacy keys with unknown expiry wait 30 minutes from the first observation of
their committed tombstone. Ambiguous keys receive follow-up probes after 1, 5 and
30 minutes, then a final probe 60 minutes later. A definite final PUT success or
rejection ends its candidate's cleanup after the next successful deletion or
absence check. A settlement concurrent with an absence check schedules one settled
visit, including when settlement arrives after the last check. Published copies are
kept until retired. Finished reservations remain as fences.

Before worker scheduling and retries, the final probe is due after **98 minutes**
for an abandoned final copy (2 + 1 + 5 + 30 + 60), **97 minutes** for an abandoned fake
PDF (30-second reservation plus 30-second grace, then 1 + 5 + 30 + 60 minutes), and
**126 minutes** after the saved staging grant starts or a legacy tombstone is first
observed (15 + 15 + 1 + 5 + 30 + 60). The API budgets 15 seconds for receipt and 20
seconds for processing, or 35 seconds together. The server-initiated CV PUT has at
most 20 seconds inside processing, the fake PDF PUT has a 10-second application
deadline and each S3 PUT has a 5-second client deadline with one attempt. These
deadlines bound the client side. Storage can still complete a previously accepted
PUT without returning a reply. A staging PUT arriving after the final probe is
covered by S3's staging lifecycle. MinIO has no configured staging lifecycle. A
still-ambiguous final-prefix or legacy PUT that first becomes visible after the
last check can remain current, as can keys from an unmanaged writer with unknown
grant history. Existing noncurrent final versions use the 90-day lifecycle.

One healthy worker can start up to 64 upload visits per 10- to 12-second pause plus
batch execution time, up to 384/minute for short batches. Work is limited to eight
concurrent keys. With both sequential batch budgets fully used, a 50- to 52-second cycle
that completes all 64 visits still handles about 74 to 77/minute. The documented
per-actor limits are 30 grants and 60 confirmations per 15 minutes. Allowing
five visits per grant and six per confirmation, including a concurrent definite reply,
gives 34 visits/minute per continuously rate-limited actor, before retirement,
legacy backlog and failed storage calls. Aggregate throughput depends on the number
of active actors and storage latency.

Apply the per-file upload expiry check before using any selected key. Revalidate queued
keys against these conditions, including keys returned by erasure. After the object
delete succeeds, acknowledge it by ID and key. Keep the tombstone. Repeated object
deletion is idempotent.

```sql
UPDATE public.files
SET purged_at = clock_timestamp()
WHERE id = $1::uuid AND storage_key = $2::text
  AND deleted_at IS NOT NULL AND purged_at IS NULL;
```

**Retention defaults** (to be confirmed with legal before launch; enforced by scheduled jobs
the platform team owns). **This version can't erase an expert or release signed evidence.**
Don't schedule anything below that needs either one, and don't use the database function
instead. Escalate those cases until full erasure is ready. Other file actions use the
object deletion procedure above:

| Data                                        | Keep                                                                | Then                                                                                           |
| ------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `sessions`                                  | 30 days after `expires_at`                                          | delete                                                                                         |
| `notifications`                             | 180 days                                                            | delete                                                                                         |
| CV files, profile                           | life of the account + 24 months inactive                            | erase as above                                                                                 |
| Identity documents (if stored)              | 30 days after the decision                                          | queue object deletion, keep the outcome row                                                    |
| `identity_verifications`                    | 6 years after the last engagement                                   | delete                                                                                         |
| Signed contracts and their files            | 7 years after the contract ends                                     | approve and save each exact hold release before queuing the PDF                                |
| `assessment_attempts.responses`, recordings | 24 months                                                           | null the JSON, queue object deletion, keep scores                                              |
| `events`                                    | 7 years                                                             | convert to yearly partitions before the first purge, then drop the oldest (see `events`)       |
| Soft-deleted `files`                        | S3 object purged within 30 days of `deleted_at`                     | row stays as a tombstone                                                                       |
| `outbox_messages`                           | Completed and last sent more than 30 days ago                       | Delete completed rows. Keep unresolved and quarantined jobs for recovery.                      |
| `processed_jobs`                            | 30 days and until the job's outbox row is removed                   | Delete expired receipts after supported replay is over.                                        |
| `job_dedupe_keys`, `rate_limits`            | until `expires_at`                                                  | delete                                                                                         |
| `fake_provider_states`                      | 90 days for unreferenced state without a reserved or signed PDF key | Delete eligible state and preserve its operation tombstone. Erasure collects unfiled PDF keys. |

The last four rows and `sessions` are enforced today: the worker runs
`apps/api/src/core/cleanup.ts` when it starts and then every hour, in small batches.
The standard SQS queues retain messages for up to 14 days from the first send. Thirty days
of terminal retention covers an ambiguous send or repeat delivery. Unresolved jobs and their
receipts can outlive it.

## PII map

| Sensitivity                                                    | Where                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **High** (identity, legal, credentials)                        | `users.password_hash`, `sessions.token_hash`, the S3 objects behind `files` of kind `identity_document` / `contract` / `cv` / `video`, `contracts.merge_data`, `contracts.signer_name`, `contracts.signer_ip`, `contracts.esign_reference`, `identity_verifications.*` (including `provider_reference`, the key to the vendor's copy of the document)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Medium** (contact, professional, opinions about a person)    | `users.email`, `users.email_normalized`, `users.full_name`, `expert_profiles.legal_name`, `phone`, `phone_normalized`, `country_code`, `timezone`, `linkedin_url`, `headline`, `summary`, `parsed_cv`, `hourly_rate_minor`, `embedding` (derived from the CV), `files.original_filename`, `files.sha256` (fingerprint of a personal document), `sessions.ip`, `sessions.user_agent`, `notes.body`, `assessment_attempts.responses`, `assessment_attempts.grading`, `applications.decline_reason`, `offers.message`, `project_assignments.removal_note`, `integrity_signals.evidence`, `integrity_signals.resolution_note`, `notifications.title/body/data`, `fake_provider_states.value`, `project_invitations.message`, `agreement_addenda.terms_text`, `step_waivers.reason`, `project_assignment_terms.over_target_reason`, `provider_operations.url`, `provider_operations.reopen_reason`, `application_decision_requests.review_version` (a hash that can be guessed and checked) |
| **Pseudonymous** (an id that points at a person until erasure) | every `expert_id`, `*_user_id`, `*_by` column, `files.storage_key` (contains the expert id), `events.subject_id`, ids inside `events.payload` and `outbox_messages.payload`, `rate_limits.key_hash` (keyed hash of an email and network; gone after the window)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Non-personal by payload contract**                           | any other content of `events.payload` and `outbox_messages.payload` (both capped at 8 kB). `recordEvent` and `enqueueInTx` only accept registered payloads made of ids, enums, numbers, booleans and dates.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Talent data is **Medium** too: `cv_parses.text`, `result` and `coverage`,
`profile_fields.value`, all of `profile_suggestions`, and `credential_reviews.tag`,
`fact_hash` and `decision`. `cv_parses.text` can hold anything in a CV, including
contact details, so never put it in logs or events. `cv_work_grants` holds only
IDs, a kind and times, but erasure must delete it too. Core erasure doesn't clear Talent
tables. The Talent erasure hook has to, and it isn't in yet.

`eraseExpertPersonalData` clears the columns in the first two rows, except
`contracts.esign_reference` and `identity_verifications.provider` and `provider_reference`,
which stay as audit links, and signed contracts under a legal hold. It does not
clear the pipeline columns. The pipeline's erasure hooks will clear those, but
[they do not exist yet](#pipeline-data-after-erasure). The test described above
fails if a seeded name, email or phone is left; it cannot find data the seed does not have.

Controls outside the schema: RDS encryption at rest and TLS in transit, private S3 buckets
with short-lived presigned URLs, ops access to high-sensitivity files recorded as events
(`file.viewed`). Column-level encryption is not used: the high-sensitivity content lives in
S3, and the columns we would encrypt (`email`, `phone`) are the ones we must index.

## Search and timeline query plans

Measured on a scratch database built from the shipped migrations: 200,000 experts (every one
with a 1024-dimension embedding), 2,000,000 events, 293,000 applications, 1,465,000
application steps, 529,000 step results, 215,000 attempts, 36,000 assignments, 600,000
notifications. Ids are time-ordered like UUIDv7, tags and events per expert are skewed.
`VACUUM ANALYZE`d, warm cache, local Docker Postgres 16.16 with default settings, pgvector
0.8.7. The whole database was 4.9 GB.

| Query the product needs                                                                          | Plan observed                                                                                                                                        | Time                                           |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Expert record timeline, `ORDER BY occurred_at DESC, id DESC LIMIT 50` (busiest expert)           | Index Scan on `events_expert_timeline_idx`, no sort                                                                                                  | 4.1 ms first page, 0.14 ms next page by keyset |
| Applicants of the largest job, one status, oldest first                                          | Index Scan on `applications_job_pipeline_idx`, no sort                                                                                               | 0.07 ms                                        |
| Who is stuck: oldest `available` steps with the step kind                                        | Index Scan on `application_steps_waiting_idx`, nested loop to `job_steps`                                                                            | 0.30 ms                                        |
| Ops review queue                                                                                 | Index Scan on `application_steps_review_queue_idx`                                                                                                   | 0.07 ms                                        |
| Pool search: 2 skills + 2 domains + passed assessment with score ≥ 80 + worked on a project      | `BitmapAnd` of both GIN indexes, hash semi join to `project_assignments_project_status_idx`, index probe of `expert_step_results_expert_step_unique` | 4.6 ms                                         |
| Pool search: skills + domains only, with names                                                   | `BitmapAnd` of both GIN indexes, PK lookups on `users`                                                                                               | 2.1 ms                                         |
| Past score alone, `score >= 90 ORDER BY score DESC LIMIT 50`                                     | Index Scan on `expert_step_results_assessment_score_idx`, no sort                                                                                    | 0.07 ms                                        |
| Past project alone (4,859 experts)                                                               | Bitmap scan on `project_assignments_project_status_idx`                                                                                              | 0.33 ms                                        |
| Name search, selective term (`ILIKE '%eiko1 nakamura2%'`)                                        | Bitmap scan on `users_full_name_trgm_idx`                                                                                                            | 4.1 ms                                         |
| Name search, common term with `LIMIT 50`                                                         | Seq Scan that stops after 50 matches (the planner is right: matches are everywhere)                                                                  | 0.6 ms                                         |
| Vector top-20 where `pool_status = 'active'` (94% of rows)                                       | Index Scan on `expert_profiles_embedding_hnsw_idx`, filter                                                                                           | 3.7 ms                                         |
| Vector top-20 where `pool_status = 'paused'` (5% of rows), `hnsw.iterative_scan = relaxed_order` | same index, 432 rows filtered out, 20 returned                                                                                                       | 29 ms                                          |
| Duplicate account by `email_normalized` / `phone_normalized`                                     | Index Scan on `users_email_normalized_idx` / `expert_profiles_phone_normalized_idx`                                                                  | 0.02 ms each                                   |
| Carry-over: an expert's passed, unexpired results                                                | Index Scan on `expert_step_results_expert_step_unique`                                                                                               | 0.01 ms                                        |
| Attempt count for the limit                                                                      | Index Scan on `assessment_attempts_number_unique`                                                                                                    | 0.02 ms                                        |
| Unread notifications, newest 20 / unread count                                                   | Index Scan / Index Only Scan on `notifications_unread_idx`, no sort, no heap fetch for the count                                                     | 0.02 ms / 0.01 ms                              |
| History of one subject                                                                           | Index Only Scan on `events_subject_idx`                                                                                                              | 0.8 ms                                         |

**Cost of the guard triggers on bulk writes.** This is a separate, smaller run: 100,000
experts, 200,000 attempts, 200,000 files and 100,000 contracts, at `ca6df7f` and at the
current schema. Each statement writes 100,000 rows on one connection, sorted by expert for
inserts, with no concurrent writers. Times are the median of 5 alternating runs, each rolled
back, so they leave out the commit.

| Statement                                               | `ca6df7f` | Now      | Extra per row         |
| ------------------------------------------------------- | --------- | -------- | --------------------- |
| Insert attempts, limited, no answers (limit check only) | 2,273 ms  | 2,328 ms | 0.5 µs (within noise) |
| Insert attempts, limited, with answers                  | 2,185 ms  | 3,290 ms | 11.0 µs               |
| Insert attempts, no limit, with answers                 | 1,288 ms  | 2,239 ms | 9.5 µs                |
| Update attempts, score only (no guard runs)             | 1,073 ms  | 1,031 ms | none measured         |
| Update attempts, `grading`                              | 874 ms    | 1,817 ms | 9.4 µs                |
| Update profiles, `headline`                             | 1,222 ms  | 2,143 ms | 9.2 µs                |
| Insert files                                            | 615 ms    | 1,531 ms | 9.2 µs                |
| Insert notes                                            | 799 ms    | 1,620 ms | 8.2 µs                |
| Insert notifications                                    | 624 ms    | 1,228 ms | 6.0 µs                |

So a guarded bulk write can take about twice as long, or 2.5 times for `files`. Writing
one row costs about 10 µs more. Inserting experts took 10,277 ms before and 9,000 ms now;
no change explains that, so do not count it as a speed-up. At this volume the limit count,
the shared lock, both file foreign keys (checked from either side), lookups by file id
alone, and erasure's files-by-owner query all use an index (at most 6 buffers each).

Sizes at that volume (the larger run above), because they drive instance sizing:

| Object                                                         | Size                                               |
| -------------------------------------------------------------- | -------------------------------------------------- |
| `expert_profiles_embedding_hnsw_idx`                           | **1,563 MB** (7.8 kB per expert)                   |
| `expert_profiles` with TOAST (vectors, parsed CVs) and indexes | 2,955 MB                                           |
| `events` heap / with indexes                                   | 391 MB / 809 MB (about 400 bytes per event all in) |
| `events_occurred_at_brin_idx`                                  | 32 kB                                              |
| `application_steps` heap / its three unique indexes            | 216 MB / 209 MB                                    |

Notes for whoever builds search and runs the database:

- **The HNSW index is the largest object in the database and must fit in memory.** It grows
  linearly: about 4 GB at 500,000 experts. Size the RDS instance so `shared_buffers` plus
  the OS cache hold it, or search latency falls off a cliff when it does not. If that gets
  expensive, index half-precision vectors instead
  (`USING hnsw ((embedding::halfvec(1024)) halfvec_cosine_ops)`), which halves the index for
  a negligible loss of recall; queries must then cast the same way. Not done now because it
  changes the query every caller writes.
- Building that index took 4 min 56 s on one core for 200,000 rows. A rebuild (after a model
  change) is a `CREATE INDEX CONCURRENTLY` migration with `maintenance_work_mem` raised for
  the session; plan it off-peak.
- HNSW parameters are the defaults (`m = 16`, `ef_construction = 64`), right for a few
  hundred thousand rows. `hnsw.ef_search` defaults to 40, so a plain scan returns at most 40
  rows; raise it per query for a larger `k`. Cosine distance, because embedding providers
  return normalised vectors.
- With a filter **and** vector ordering, HNSW applies the filter after the index scan and can
  return fewer than `k` rows. Set `hnsw.iterative_scan = relaxed_order` for filtered
  semantic queries (pgvector 0.8+; the baseline migration checks the version).
- Combine filters in one statement; Postgres ANDs the GIN bitmaps (rows 5 and 6 above).
- **Descending indexes are declared `DESC NULLS FIRST`**, which is what a plain
  `ORDER BY col DESC` asks for. Drizzle's `.desc()` alone emits `DESC NULLS LAST`; an index
  built that way cannot serve `ORDER BY col DESC` and the planner falls back to a sort.
  Always write `.desc().nullsFirst()` in schema files. A test rejects any index that does not.
- Page the timeline by keyset on both columns:
  `WHERE (occurred_at, id) < ($last_occurred_at, $last_id) ORDER BY occurred_at DESC, id DESC`.
  Never `OFFSET`, and never on `occurred_at` alone (ties are normal; rows would be skipped).
- The trigram index needs at least three characters in the search term to be selective.
- Local Docker only: Postgres' default 64 MB `/dev/shm` is too small for parallel
  maintenance at this volume (`VACUUM (ANALYZE)` failed with "could not resize shared memory
  segment ... No space left on device"). Use `VACUUM (PARALLEL 0)` and
  `SET max_parallel_maintenance_workers = 0` for load tests until the compose file sets
  `shm_size`. RDS is not affected.

## How feature teams extend the model

- **Add tables in your own schema file and your own migration.** Reference core tables by FK
  (`expert_id → expert_profiles.user_id`, `assessment_attempt_id`, `file_id`, …). Do not
  alter core tables; ask data engineering if you think you must.
- **New event, notification or signal kinds** need no migration (format checks only).
- **Per-kind settings** go in the existing JSONB columns (`job_steps.config`,
  `assessment_versions.content`, `notifications.data`) with a zod schema in your module.
- **Things deliberately left to you:** notification preferences, assessment media links,
  proctoring events, skill taxonomy, project embeddings and rank caches.
- Every FK you add needs an index and an explicit `ON DELETE`.
- **Tests that check your tables for you** (they read the catalog, so they cover every table
  in `public`, not only the core ones): every FK has an index and an explicit delete rule;
  every table with `updated_at` has the `set_updated_at` trigger; no descending index is
  declared `NULLS LAST`; no identifier is long enough to be truncated; and the newest
  snapshot in `migrations/meta` matches the schema files (so `drizzle-kit generate` would
  write nothing).
- **Three teams generating migrations in parallel will conflict** in
  `migrations/meta/_journal.json`, and each team's snapshot lacks the other teams' tables.
  After you rebase onto a branch that has someone else's migration: delete your generated
  migration and snapshot, restore `_journal.json` from the base branch, and run
  `pnpm db:generate` again. The "in step with the schema" test tells you when you have not.
  The migration runner applies a migration by its own timestamp, so one that is merged late
  with an earlier timestamp still runs.
- **Personal data in your tables** must be erased in the same transaction as
  `eraseExpertPersonalData` (see [Deletion, erasure and retention](#deletion-erasure-and-retention)),
  and every writer must follow the [user lock order](#lock-order).
- **A file you link to an expert** needs a composite FK to `files(id, owner_user_id)`, so
  erasure finds it.
- **Write events only through the API's `recordEvent`.** The database does not check
  payloads for personal data.

| Error                                                                                                                                           | Handling                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `23505` on `applications_expert_job_unique`, `assessment_attempts_one_open_idx`, `contracts_one_open_idx`, `project_assignments_one_active_idx` | Report the corresponding duplicate or outstanding record.                                                                                                                                                                                                                                                                |
| `23514`, `assessment_attempts_max_attempts`                                                                                                     | The cap is full. Hold the expert lock and void the old attempt in one statement before restoring its replacement in a second statement in the same transaction.                                                                                                                                                          |
| `23514`, `assessment_attempts_published_version` or `contracts_published_template_version`                                                      | The version is missing or a draft.                                                                                                                                                                                                                                                                                       |
| `23503`, `contracts_signed_file_fk` or `expert_profiles_cv_file_fk`                                                                             | A link may name a missing file or one with a different owner. Changing the owner or ID of a referenced file can also fail. Contract links can also block hard deletion with this error. CV links clear only `cv_file_id` on deletion.                                                                                    |
| `23503` for a user or application dependency                                                                                                    | For a parent being created in another transaction, retry only after confirming it committed. Limited, non-voided attempts and independently guarded writes can fail early when the parent is invisible. Unlimited assessments skip the cap lock and cap isolation check. Their personal-data guards and FKs still apply. |
| `23001`, `expert_personal_data_erased`                                                                                                          | Terminal for this write. Drop the job or result.                                                                                                                                                                                                                                                                         |
| `23001`, `users_anonymized_at_on_insert`                                                                                                        | Create accounts with a null erasure marker.                                                                                                                                                                                                                                                                              |
| `23001`, `contracts_signed_file_available` or `expert_profiles_cv_file_available`                                                               | Use a file that is still available for signing or CV attachment.                                                                                                                                                                                                                                                         |
| `23001`, `files_deleted_on_insert`, `files_deleted_immutable`, `files_purge_order` or `files_no_truncate`                                       | Insert with null deletion markers. Retire by updating the existing row, and acknowledge the purge once in a later update. Keep every tombstone.                                                                                                                                                                          |
| `23001`, `files_signed_pdf_held`                                                                                                                | Keep the PDF. Every signed contract referencing it needs a saved release.                                                                                                                                                                                                                                                |
| `23001`, `contracts_hold_release_immutable` or `contracts_no_truncate`                                                                          | Keep the signed records. This version can't release a hold, so escalate.                                                                                                                                                                                                                                                 |
| `23505`, `files_storage_key_unique`                                                                                                             | Allocate a fresh opaque key for a new file. Keep the old row and key reserved.                                                                                                                                                                                                                                           |
| Other `23001`                                                                                                                                   | Respect the frozen-record protections, including `contracts_signed_frozen`, `contracts_signed_erasure_only` and `application_steps_identity_frozen`.                                                                                                                                                                     |
| `25000`, `assessment_attempts_read_committed`, `users_erasure_read_committed` or `files_hold_read_committed`                                    | Correct the caller to use READ COMMITTED.                                                                                                                                                                                                                                                                                |
| `55000`, `contracts_signed_erasure_only`                                                                                                        | The expert must be erased before the clear function can run. This version can't release a hold. Ignore the error's hint to call `eraseExpertPersonalData`, and escalate.                                                                                                                                                 |
| `40P01` or `40001`                                                                                                                              | Retry from the start of the transaction. Hand off external side effects after commit.                                                                                                                                                                                                                                    |

## Migrations

- Generated by `drizzle-kit generate` from the schema files, timestamp-prefixed. Three files
  make up the baseline: extensions and functions (hand-written), tables (generated),
  triggers and rules (hand-written). They only create objects on empty tables, so nothing
  in them holds a lock that matters. The baseline is fixed now: every change is a new
  migration.
- `20261201010800_integrity_rules` and the four `file_owner` files after it upgrade a
  database at `ca6df7f`. `integrity_rules` changes no rows. Its last step checks the rows
  that are already there: draft versions, attempt limits, and personal data
  left on erased experts. If any breaks a rule, it fails with constraint
  `integrity_rules_existing_rows`, lists row ids (never personal data) and rolls the file
  back. It blocks writes to the tables it adds triggers to while it checks, so run it
  off-peak on a large database. The attempt-limit check only reports attempts that no
  version's limit could have allowed. If it lists erased experts, stop the upgrade and
  escalate. This version has no supported way to erase them again. The database error can
  tell you to run `eraseExpertPersonalData`. Ignore that hint, because it clears only the
  core data. Otherwise, fix the rows by hand, then run the migration again.
- `20261201022857_contract_pdf_holds` follows the five integrity and file-ownership
  migrations. Existing releases have no durable proof, so the new column starts null on
  every contract. This version can't record a historical release. If one needs to be
  recorded, keep its approval and exact contract IDs, stop the upgrade and escalate.
- After `20261201045045_assessment_results`, apply `20261201060106_cv_attachments` and
  then `20261201060107_fake_operations`. Run them with existing writers paused and verify that the newly reserved
  `staging/` namespace is unused outside pending uploads before enabling its lifecycle. CV DDL
  takes locks on `files` and `applications` through validation and index creation. The
  backfill reserves canonical old upload keys, leaves old bytes unchecked, and leaves
  historical application links null. The provider migration reserves valid old fake
  references and leaves existing PDF reservations intact with zero completed probes and no claim token. The CV trigger functions use
  `pg_catalog, pg_temp` and qualify application tables explicitly.
- **Databases built from the first baseline (`6ca6500`)** cannot be migrated forward. The
  runner recognises them by their journal timestamps and stops before it changes anything.
  `pnpm db:reset` deletes the data and rebuilds the database.
- Applied by `pnpm db:migrate`, which calls `runMigrations` in `packages/db/src/migrate.ts`.
  It reads the same folder and keeps the same bookkeeping table
  (`drizzle.__drizzle_migrations`) as Drizzle's own migrator, and replaces it because that
  one is not safe on a live database shared by several teams:

  |                                                    | Drizzle's migrator                   | `runMigrations`                                                          |
  | -------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------ |
  | Transactions                                       | one for the whole run                | one per file                                                             |
  | `CREATE INDEX CONCURRENTLY`                        | impossible (always in a transaction) | put `-- aptura:no-transaction` in the file                               |
  | `lock_timeout`                                     | whatever the file sets               | `5s` by default, with a local `2s` override for the file ownership check |
  | `search_path`                                      | whatever the session has             | set for every file, put back afterwards even on failure                  |
  | Two deploys at once                                | both run the DDL                     | serialised by an advisory lock, which the second one polls for           |
  | An invalid index left by a failed concurrent build | recorded as applied on retry         | never recorded; the error says how to recover                            |
  | A migration merged late with an older timestamp    | silently skipped                     | applied                                                                  |
  | An applied file edited afterwards                  | not noticed                          | error                                                                    |

  The second deploy polls (`pg_try_advisory_lock`) because waiting inside one statement
  keeps a snapshot open. `CREATE INDEX CONCURRENTLY` waits for old snapshots, so a deploy
  that was only queueing deadlocked with the one ahead of it (reproduced in
  `migrate-safety.test.ts`).

- **`search_path` during a migration** is `public`, then the schemas that hold `vector`,
  `citext` and `pg_trgm` (looked up in the catalog, so they can be installed anywhere), then
  `pg_temp`. A migration that uses another extension must add it to `setMigrationSettings`
  in `migrate.ts`. Keep `public`, and any extension schema, writable only by trusted owners.
  For a separate extension schema, the extension installer grants `USAGE` to the
  migration owner and each app or reader role that uses it. For example, run
  `GRANT USAGE ON SCHEMA extensions TO aptura_owner, aptura_app, aptura_eraser, aptura_readonly`.
  Set `search_path = public, extensions` for the application roles and reconnect.
  Without schema access and resolution, migrations can fail to find extension types,
  and applications can miss vector operators or use case-sensitive text comparisons.

- `CREATE EXTENSION vector` needs a superuser (it is not a trusted extension). Locally the
  Docker init script and the `aptura` superuser cover it; on RDS run the three
  `CREATE EXTENSION` statements once per database as a member of `rds_superuser` before the
  first deploy. The migration uses `IF NOT EXISTS`, so the migration role needs no special
  rights afterwards. The baseline fails with a clear message if pgvector is older than
  0.8.0 (needed for `hnsw.iterative_scan`); confirm with `pg_available_extension_versions` that the chosen RDS minor version ships it.
- **Rules for later migrations on live tables:**
  - New index on a table with data: its own file, marked `-- aptura:no-transaction`,
    containing `CREATE INDEX CONCURRENTLY IF NOT EXISTS ...`. drizzle-kit does not emit
    `CONCURRENTLY`; edit the generated SQL by hand. A plain `CREATE INDEX` blocks writes for
    the whole build. If a concurrent build fails it leaves an `INVALID` index, and
    `IF NOT EXISTS` would skip it on the next run. So the runner does not record a
    no-transaction file while **any** index outside the system schemas is invalid. Its error
    lists each one with the `DROP INDEX CONCURRENTLY` to run, and it drops nothing itself.
    Fix the cause (duplicates, or a transaction that held a lock longer than 5 seconds),
    drop the index, and migrate again. If a build is still running in another session, let
    it finish instead.
  - New constraint: `ADD CONSTRAINT ... NOT VALID`, then `VALIDATE CONSTRAINT` in a separate
    file (one file is one transaction, so in the same file the first lock would be held
    during the check). drizzle-kit emits a plain `ADD CONSTRAINT`; edit it. The
    `file_owner` files illustrate this DDL sequence. Their upgrade requires the
    full maintenance window below.
  - New value in a value list (a `text` + `CHECK` column): `DROP CONSTRAINT`, then
    `ADD CONSTRAINT ... NOT VALID`, then `VALIDATE`, in one file. There is no table rewrite.
    An exclusive lock is held through validation and commit, so its duration includes the
    validation scan. Follow the same steps after a backfill to remove a value.
  - New `NOT NULL` column: add nullable, backfill in batches, add a `CHECK (col IS NOT NULL)
NOT VALID`, validate, then `SET NOT NULL` (Postgres uses the check to skip the scan).
  - Never edit an applied migration; the runner refuses to continue.

### Running migrations on AWS

Run migrations once per deployment in a dedicated task before the services roll out.
The API image contains the migration runner (`node migrate.js`). Serialize migration and
rollout together per environment. Until the separate database roles task lands, the API,
worker and migration task share the master-derived credentials and retain owner authority.

1. Before the first deployment only: run the three `CREATE EXTENSION` statements (above).
2. Push both images with the new tag. Set `SMTP_URL` to an implicit TLS or STARTTLS endpoint and `EMAIL_FROM` to a valid sender mailbox before rollout.
3. Copy the current `api` task definition into a separate family (`aptura-<stage>-migrate`),
   change only the image to the new tag, and register it. A one-off task cannot override its
   image, and reusing the `api` family would create a revision that CDK does not know about.
4. Run it once (`aws ecs run-task`) in the private subnets with the API's security group and
   the command `["node", "migrate.js"]`. Wait for it to stop.
5. **Continue only if the container's exit code is 0.** If it is not, stop here and keep the API
   and worker stopped. Files that were already applied stay applied; the one that failed is rolled
   back, unless it is marked `aptura:no-transaction`. The task reports a fixed failure diagnostic.
6. Deploy the services stack with the new `imageTag`.

For the first release, register the one-off migration task from the synthesized API task
definition with its own family, run it successfully, and then roll out the services. The API
must verify the database schema before listening. Each of its three startup probes can
wait up to ten seconds, giving a silent database exchange time to retire before the next
attempt. The running service answers `/readyz` within two seconds. ALB and ECS use
`/healthz` for liveness. A nonessential sampler checks DB-only `/readyz` and emits a separate CloudWatch signal. API
servers stay up during a shared database outage. Requests that require the database return 503. Queue status is reported separately. The circuit breaker rolls back a failed rollout.
Design migrations to remain compatible with the previous code, since rollback only replaces
the tasks. The migration advisory lock serializes DDL, while the deployment pipeline must
serialize rollouts.

Sign-up deliberately reports `email_taken` under the existing limits. This reveals
whether the address already has an account. Email verification is needed to remove that
disclosure. Sign-in must give the same response for an unknown account and a wrong password.

Every AWS stage runs with `NODE_ENV=production`. Set the CDK context
`llmProvider`, `embeddingProvider`, `identityProvider`, `esignProvider`, and
`transcriptionProvider` for that stage. CDK uses `unconfigured` for each omitted
or blank setting. Synth still works without credentials, and API and worker startup
name the first missing or unapproved provider setting. Production requires an
explicitly approved registration for each of the five providers and any
stage-specific credentials. Built-in fakes reject production construction and
calls, including calls through a registered wrapper. Local and test defaults are
fake. The migration task does not construct providers.

The API uses a one-result S3 list under the exact upload key only when a HEAD returns an
ambiguous 403. Its role lists only `staging/cv/` and `staging/document/`. The
worker can list those staging prefixes and the existing `cv/`, `document/` and
`video/` cleanup prefixes. Both grants require `s3:max-keys = 1`.

WAF metrics are enabled with request sampling disabled. The uploads bucket omits access
logs, which can contain presigned URLs. PostgreSQL exports operational logs with routine
SQL errors, statements and bind values suppressed. Performance Insights query capture
is disabled. VPC reject flow logs contain network metadata. Check these sinks with synthetic
markers before a hosted rollout.

Still to do in `infra`: a dedicated migration task definition that connects as `aptura_owner`
(see [Roles and grants](#roles-and-grants)). Until then the task uses the same database user as
the app.

### Releasing the upgrade from `ca6df7f`

If a database already recorded an earlier revision of the integrity, ownership index or
ownership key migration, the runner refuses the changed file by hash. Recover to the
pre-upgrade point or use a reviewed forward migration from the versions actually applied.
Rebuild disposable databases that applied the superseded pay migration. For a persistent
database that applied it, use checked recovery or a reviewed forward migration before
starting this release.

**Full maintenance window required.** Before the first new migration, stop apps, workers,
erasure runners, hold releases, file deletion jobs, reports, maintenance jobs and other
readers and writers. Block new traffic and drain all transactions, including waiting
sessions and sessions idle in a transaction. Stop old migration runners, including
sessions queued on the advisory lock. Their snapshots can stall concurrent index builds.
Keep traffic paused through all migrations, role setup, deletion reconciliation and the
app update. If any step fails, keep the pause in place through recovery and deployment.

1. Take a checked recovery point that predates `20261201010800_integrity_rules`.
   Preserve unprocessed external work and held objects. With the baseline still in
   place, audit cross-owner links and retired metadata as the database owner.

   ```sql
   SELECT c.id AS contract_id, c.expert_id, f.id AS file_id, f.owner_user_id, f.deleted_at
   FROM public.contracts AS c
   JOIN public.files AS f ON f.id = c.signed_file_id
   WHERE f.owner_user_id <> c.expert_id;

   SELECT p.user_id, f.id AS file_id, f.owner_user_id
   FROM public.expert_profiles AS p
   JOIN public.files AS f ON f.id = p.cv_file_id
   WHERE f.owner_user_id <> p.user_id;

   SELECT id FROM public.files
   WHERE deleted_at IS NOT NULL AND (original_filename IS NOT NULL OR sha256 IS NOT NULL);
   ```

   Review legacy storage keys in restricted tooling for embedded names or other direct
   identifiers. An already queued key is the address of an outstanding delete. Keep it
   reserved and out of logs or operator output. If a key contains personal data, stop
   for authorized privacy reconciliation of the object, queues and backups before
   proceeding. In-place renaming would lose the reservation. For approved legacy
   tombstones, scrub only the filename and hash before installing the guard. In
   `psql`, set `retired_id` to the audited UUID for each approved row and run the
   following in a transaction, checking the result before commit.

   ```sql
   UPDATE public.files SET original_filename = NULL, sha256 = NULL
   WHERE id = :'retired_id'::uuid AND deleted_at IS NOT NULL
   RETURNING id;
   ```

2. Reconcile bad CV links by clearing `cv_file_id` for the reviewed profile or
   attaching a verified, available CV that it owns. For a frozen contract, verify
   from the original envelope, object and hash that the exact PDF belongs to the
   signing expert. Inspect every contract and profile referencing that file.
   Proceed only when those references agree once any approved CV corrections are
   made. Keep the object, key, hash and contract unchanged. Run this owner-only
   repair **before** `integrity_rules`, including for a signer already erased.
   In `psql`, set `pdf_id`, `old_owner_id`, `signer_id` and `contract_id`
   to the verified UUIDs. Start a transaction, run the following update, confirm
   that it returns exactly the approved file, and rerun the audit before commit.
   Roll back if any check fails.

   ```sql
   UPDATE public.files AS f
   SET owner_user_id = :'signer_id'::uuid
   WHERE f.id = :'pdf_id'::uuid
     AND f.owner_user_id = :'old_owner_id'::uuid
     AND f.kind = 'contract'
     AND f.deleted_at IS NULL
     AND EXISTS (
       SELECT 1 FROM public.contracts AS c
       WHERE c.id = :'contract_id'::uuid AND c.signed_file_id = f.id
         AND c.expert_id = :'signer_id'::uuid AND c.signed_at IS NOT NULL
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.contracts AS c
       WHERE c.signed_file_id = f.id AND c.expert_id <> :'signer_id'::uuid
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.expert_profiles AS p
       WHERE p.cv_file_id = f.id AND p.user_id <> :'signer_id'::uuid
     )
   RETURNING f.id, f.owner_user_id;
   ```

   If the verified evidence or remaining references disagree, stop and restore a
   checked backup. If `integrity_rules` is already recorded and a file owner must
   change from or to an erased user, the file guard rejects that update. Keep the
   window in effect, restore the checked pre-integrity backup, verify its baseline
   journal and undamaged objects, then perform the approved repair and replay the
   upgrade. Keep frozen evidence protection enabled throughout. If there is no
   checked backup, stop and escalate recovery.

3. Run `pnpm db:migrate` with the new runner as `aptura_owner`. The integrity migration commits first.
   The indexes build concurrently next. The ownership migration takes
   `SHARE ROW EXCLUSIVE` on `expert_profiles`, then `contracts`, and
   `ACCESS EXCLUSIVE` on `files`. The locked audit, unique index promotion and
   two `NOT VALID` FKs commit with its journal entry. The original FKs stay in
   place through validation. The validation scans allow writes at the database lock level.
   Dropping the original keys takes exclusive locks. The runner applies `contract_pdf_holds` and then
   [the pay-unit migration](#pay-unit-migration).
4. On `55P03` or `40P01`, find and remove the competing transaction and retry.
   The ownership migration waits up to two seconds per lock. Earlier locks stay
   held through later waits, the scan, DDL and commit. A competing transaction can
   lock a file and then wait on a child table already locked by the migration.
   An ownership error (`23514`, `file_owner_keys_existing_rows`) rolls back that
   file and its journal entry. Re-audit and follow the repair or backup recovery above.
   For an interrupted concurrent index build, confirm it has stopped and follow
   the invalid-index recovery instructions before retrying. For a pay migration failure,
   complete the rollback checks below before retrying. Keep the full pause in place.
5. Verify that every migration in the journal was applied, including pay, and that both FKs
   are validated.
   Apply the grants below after the last migration and before any writer restarts.
   Keep legacy deletion jobs and consumers paused while auditing previously marked files.

   ```sql
   SELECT f.id AS file_id, f.deleted_at, f.purged_at, c.id AS contract_id
   FROM public.files AS f
   JOIN public.contracts AS c ON c.signed_file_id = f.id
   WHERE f.deleted_at IS NOT NULL AND c.signed_at IS NOT NULL AND c.hold_released_at IS NULL
   ORDER BY f.id, c.id;
   ```

   If the query returns rows, quarantine those file IDs and their queued jobs, including
   retries and jobs with no purge acknowledgement. Verify object existence and integrity
   against the signed evidence using authorized storage access. Preserve any object that
   remains. Treat an absent or unverifiable object as a legal and data integrity incident.
   Check authorized versions or backups with the incident owner before considering any
   recovery. Keep tombstone markers and evidence intact. Resume cleanup only with the
   deployed eligibility check and any unresolved files quarantined. Escalate misqueued
   evidence to legal. This version can't record a release. Don't record one by hand.

6. Deploy the unit-aware ops and expert apps, API and workers together with their
   intended roles. Once migration, grants, reconciliation and app deployment are
   complete, resume readers, writers and consumers. Restart signing jobs with the
   updated app. Keep erasure and hold release jobs stopped, because this version can't
   run either. Keep exact hold approval IDs, and escalate if any job is waiting. Resume
   file cleanup using the [object deletion procedure](#object-deletion), including the
   wait for upload expiry and in-flight uploads.
   If deployment cannot proceed, recover the checked pre-upgrade database with the
   matching app version and preserve external work for replay.

### Pay-unit migration

`20261201024636_pay_units.sql` uses the runner's transaction, five-second lock acquisition
timeout and fixed migration search path. It schema-qualifies both tables. The nullable
column addition takes `ACCESS EXCLUSIVE` on `jobs`. Under that lock the table owner briefly
disables only `jobs_set_updated_at`, the trigger that maintains the modification timestamp,
and re-enables it before adding the checks. This needs no superuser privilege. No other
session can write to the table in that interval, and rollback restores the original trigger
state. The update assigns `hour` only where either bound was already set.

The pay-unit change uses one migration file. The new listing checks are added as
`NOT VALID` and validated in the same transaction, an exception to the separate-file rule
for new checks.
Replacing the offer check takes `ACCESS EXCLUSIVE` on `offers` after locking `jobs`.
Both locks block reads and writes on their tables until commit. The listing backfill
changes only `jobs.rate_unit` and takes no user row locks. Application transactions follow
the [ordered user and row locks](#lock-order). Adding the column needs no table rewrite.
The backfill scans `jobs`, creates new row versions for paid listings and produces WAL.
Validation scans both tables. On large tables, size the maintenance window for those scans,
the backfill and any replica lag.

The reader drain in the release window prevents reports from taking locks in the reverse
order. A report can deadlock if it reads `offers` first and then needs `jobs` while the
migration holds its exclusive lock on `jobs` and waits for `offers`.

The runner sets `lock_timeout` to five seconds for each individual lock wait in a migration
statement. The backfill, scans and time holding locks are outside that limit. The runner
rolls back the entire pay file if a lock wait times out or a deadlock aborts it, and exits
with the error. Run it again manually after recovery. The runner's advisory lock for
serializing migration runs is acquired separately by polling.

Keep the maintenance pause in place after a failure. Use `pg_stat_activity` and `pg_locks`
to identify remaining sessions holding or waiting for locks on the two tables.
`pg_blocking_pids` identifies blockers while a wait is live. Coordinate with the session
owners to finish or roll back their transactions and confirm the locks are released.
If an abandoned session must be terminated, have an authorized operator verify the
session and its work before terminating it, which rolls back its open transaction.

After rollback, check that `drizzle.__drizzle_migrations` has no entry for the pay file's
journal timestamp (`1796093196022`). Use `information_schema.columns` to confirm that
`public.jobs.rate_unit` is absent. Confirm that the `jobs_set_updated_at` trigger on
`public.jobs` is enabled (`pg_trigger.tgenabled = 'O'`) and that `pg_get_constraintdef`
for `offers_rate_unit_check` on `public.offers` still lists only `hour`, `day` and `fixed`.
The pay file saves its journal entry in the same transaction as the schema and backfill,
so these changes roll back together. Earlier committed files stay applied. Once the checks
and drain are complete, rerun `pnpm db:migrate`. If a lost connection left the outcome
uncertain, verify the journal and schema first. The runner skips an already committed file
after checking its hash.

Keep the old application and workers stopped even when their SQL would succeed. For
example, an old writer could edit the amount of a per-case listing as if it were an
hourly rate. PostgreSQL would accept the new amount and keep the listing per case.
An old writer can also fail when inserting paid terms without a unit, and an old reader
can mislabel a new unit. Once migration succeeds, follow the cutover above before resuming
consumers and other database work.

## Roles and grants

**Don't connect as `aptura_eraser` in this version.** It's only for full erasure, which
isn't available yet. Never call `clear_signed_contract_personal_data` by hand.

The schema does not create roles (they are cluster-wide and belong to the infrastructure
code), but its guarantees assume this split. Until it exists, the application is the table
owner and could switch its own guard rails off with DDL.

| Role              | Used by                                                 | Rights                                                                                                                                                                                                               |
| ----------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aptura_owner`    | `pnpm db:migrate` in the deploy pipeline only           | owns every object; member of `rds_superuser` only if also responsible for the one-off `CREATE EXTENSION`                                                                                                             |
| `aptura_app`      | API and workers                                         | `SELECT, INSERT, UPDATE, DELETE` on tables, except as limited below, no DDL; on `events` only `SELECT, INSERT`; on `users` no `UPDATE` of `anonymized_at`. Not a member of `aptura_owner` or `aptura_eraser`         |
| `aptura_eraser`   | only the connection that runs `eraseExpertPersonalData` | as `aptura_app`, with its own limits below and the extra rights granted there (such as `DELETE` on `assessment_adjustments`), plus `UPDATE` on all of `users` and `EXECUTE` on `clear_signed_contract_personal_data` |
| `aptura_readonly` | analysts, support tooling                               | `SELECT` on the listed tables and columns, with no default access.                                                                                                                                                   |

```sql
-- Run as aptura_owner after the last migration, before restarting any writer.
REVOKE ALL ON SCHEMA drizzle FROM PUBLIC, aptura_app, aptura_eraser, aptura_readonly;
GRANT USAGE ON SCHEMA public TO aptura_app, aptura_eraser, aptura_readonly;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO aptura_app, aptura_eraser;
REVOKE UPDATE, DELETE, TRUNCATE ON events, expert_cv_attachments, fake_operations FROM aptura_app, aptura_eraser;
REVOKE TRUNCATE ON files, contracts, assessment_attempts FROM aptura_app, aptura_eraser;
REVOKE DELETE ON assessment_attempts FROM aptura_app, aptura_eraser;
REVOKE UPDATE, DELETE, TRUNCATE ON assessment_result_baselines FROM aptura_app, aptura_eraser;
-- Reconcile explicitly prelocks baseline sources. The append-only trigger rejects updates.
GRANT UPDATE (id) ON assessment_result_baselines TO aptura_app;
REVOKE UPDATE, DELETE, TRUNCATE ON assessment_attempt_grants FROM aptura_app, aptura_eraser;
GRANT UPDATE (reason, input_hash) ON assessment_attempt_grants TO aptura_eraser;
-- Assessment history is append-only. Only erasure may clear its private columns.
REVOKE UPDATE, DELETE, TRUNCATE ON assessment_start_receipts, assessment_decisions, assessment_attempt_actions FROM aptura_app, aptura_eraser;
GRANT UPDATE (input_hash) ON assessment_start_receipts TO aptura_eraser;
GRANT UPDATE (marks, feedback, internal_note, reason, input_hash) ON assessment_decisions TO aptura_eraser;
GRANT UPDATE (reason, input_hash) ON assessment_attempt_actions TO aptura_eraser;
REVOKE DELETE, TRUNCATE ON assessment_attempt_delivery FROM aptura_app, aptura_eraser;
-- The app decides extra time. Only erasure deletes it.
REVOKE DELETE, TRUNCATE ON assessment_adjustments FROM aptura_app;
REVOKE TRUNCATE ON assessment_adjustments FROM aptura_eraser;

REVOKE DELETE, TRUNCATE ON upload_objects FROM aptura_app, aptura_eraser;
REVOKE DELETE, TRUNCATE ON agreement_addenda, project_assignment_terms, step_waivers
  FROM aptura_app, aptura_eraser;
-- Only erasure changes a saved request, and nothing may lock one: that needs UPDATE.
REVOKE UPDATE, DELETE, TRUNCATE ON application_decision_requests FROM aptura_app, aptura_eraser;
GRANT UPDATE (review_version) ON application_decision_requests TO aptura_eraser;
-- The app may change accounts but not mark one as erased. It needs UPDATE on at
-- least one column of users: the guard triggers lock rows there as the caller.
REVOKE UPDATE ON users FROM aptura_app;
GRANT UPDATE (email, password_hash, full_name, status, updated_at) ON users TO aptura_app;
GRANT EXECUTE ON FUNCTION public.clear_signed_contract_personal_data(uuid, uuid[]) TO aptura_eraser;
GRANT USAGE ON SCHEMA drizzle TO aptura_app;
GRANT SELECT ON drizzle.__drizzle_migrations TO aptura_app;
ALTER DEFAULT PRIVILEGES FOR ROLE aptura_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aptura_app, aptura_eraser;
```

```sql
-- aptura_readonly reads only the tables listed here. Remove any wider access first.
BEGIN;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM aptura_readonly;
ALTER DEFAULT PRIVILEGES FOR ROLE aptura_owner IN SCHEMA public
  REVOKE ALL ON TABLES FROM aptura_readonly;
ALTER DEFAULT PRIVILEGES FOR ROLE aptura_owner
  REVOKE ALL ON TABLES FROM aptura_readonly;
GRANT SELECT ON
  application_steps, applications, assessment_attempt_grants, assessment_attempts,
  assessment_result_baselines, assessment_versions, assessments, contract_template_versions,
  contract_templates, contracts, events, expert_cv_attachments,
  expert_step_results, fake_operations, fake_pdf_artifacts, fake_provider_states, files,
  identity_verifications, integrity_signals, job_dedupe_keys, job_steps, jobs, notes,
  notifications, offers, outbox_messages, processed_jobs,
  project_match_rules, projects, rate_limits, recovery_leases, sessions, upload_objects, users
TO aptura_readonly;
GRANT SELECT (user_id, role, details_completed_at, created_at)
ON public.expert_profiles TO aptura_readonly;
GRANT SELECT (id, project_id, expert_id, application_id, offer_id, status, assigned_by,
  assigned_at, ended_at, created_at, updated_at)
ON public.project_assignments TO aptura_readonly;
COMMIT;
```

**Never use `ON ALL TABLES` or default access to let `aptura_readonly` read tables.** Both
would open the private Talent tables. New tables stay closed until someone reviews them
and adds them to this list, which `talent-readonly.test.ts` reads directly. Never make the
role a member of `aptura_owner`, `aptura_app` or `aptura_eraser`. These statements don't
remove access from `PUBLIC` or other roles it belongs to. **Before real data is used, run
the same checks on the real roles, and decide whether this role needs the sensitive
tables still listed**, such as `users` (`password_hash`), `sessions` (`token_hash`),
`notes` and `identity_verifications`.

| Table                 | Column                   | Access and reason                                       |
| --------------------- | ------------------------ | ------------------------------------------------------- |
| `expert_profiles`     | `user_id`                | Allow. Joins the profile to its account.                |
|                       | `role`                   | Allow. Fixed expert role.                               |
|                       | `details_completed_at`   | Allow. Records completion of the profile step.          |
|                       | `created_at`             | Allow. Records row creation.                            |
|                       | `pool_status`            | Exclude. Can show that someone is paused or blocked.    |
|                       | `updated_at`             | Exclude. Can reveal when a CV was processed.            |
|                       | `legal_name`             | Exclude. Legal identity.                                |
|                       | `phone`                  | Exclude. Private contact details.                       |
|                       | `phone_normalized`       | Exclude. The same private number in normalized form.    |
|                       | `country_code`           | Exclude. Personal location.                             |
|                       | `timezone`               | Exclude. Personal location information.                 |
|                       | `linkedin_url`           | Exclude. Personal profile link.                         |
|                       | `headline`               | Exclude. Free text about the expert.                    |
|                       | `summary`                | Exclude. Free text about the expert.                    |
|                       | `years_experience`       | Exclude. Unconfirmed experience.                        |
|                       | `skills`                 | Exclude. Can contain unconfirmed terms.                 |
|                       | `domains`                | Exclude. Can contain unconfirmed terms.                 |
|                       | `hourly_rate_minor`      | Exclude. Private rate expectation.                      |
|                       | `rate_currency`          | Exclude. Part of the private rate expectation.          |
|                       | `weekly_hours_available` | Exclude. Self-reported availability.                    |
|                       | `cv_file_id`             | Exclude. Links to the expert's CV.                      |
|                       | `parsed_cv`              | Exclude. Contains CV content.                           |
|                       | `parsed_cv_at`           | Exclude. Reveals CV processing activity.                |
|                       | `embedding`              | Exclude. Derived from CV content.                       |
|                       | `embedding_model`        | Exclude. Reveals CV embedding metadata.                 |
|                       | `embedded_at`            | Exclude. Reveals CV embedding activity.                 |
| `project_assignments` | `id`                     | Allow. Identifies the assignment.                       |
|                       | `project_id`             | Allow. Links to its project.                            |
|                       | `expert_id`              | Allow. Links to the assigned account.                   |
|                       | `application_id`         | Allow. Links to the source application.                 |
|                       | `offer_id`               | Allow. Links to the source offer.                       |
|                       | `status`                 | Allow. Records the assignment lifecycle.                |
|                       | `role_title`             | Exclude. Free text about the expert's role.             |
|                       | `assigned_by`            | Allow. Identifies the actor who created the assignment. |
|                       | `assigned_at`            | Allow. Records when the assignment started.             |
|                       | `ended_at`               | Allow. Records when the assignment ended.               |
|                       | `removal_reason`         | Exclude. Records why the expert left.                   |
|                       | `removal_note`           | Exclude. Private free text about the removal.           |
|                       | `removed_by`             | Exclude. Can hint at why the expert left.               |
|                       | `created_at`             | Allow. Records row creation.                            |
|                       | `updated_at`             | Allow. Records the last row update.                     |

With the proposed role split the append-only guarantee has two independent layers (no privilege, and
`ENABLE ALWAYS` triggers), and removing either takes owner DDL, which only the deploy
pipeline can run and which shows up in the migration history.

The same migration role owns the tables, the private `drizzle.contract_hold_release`
view, and `clear_signed_contract_personal_data(uuid, uuid[])`. Keep the `drizzle` schema
private to the migration role. The public-table grants above include SELECT on
`contracts.hold_released_at` and the UPDATE privileges needed for row locks on
`contracts`, `files` and `users`. The contract trigger enforces the narrower write rule
for the release column, including when a Drizzle insert supplies DEFAULT.

### What the guards can and cannot enforce

The eraser role calls the approved function with exact IDs. Its private command trigger
checks that the signer is erased and that each signed row belongs to that signer. It saves
a release only as it clears the personal columns. Direct app, eraser and owner writes
cannot forge, overwrite or undo the saved release. Setting `aptura.erasing_expert` has
no effect on this process.

The owner can execute the approved function or its private command directly, grant
it to another role, change the trigger or function with DDL, drop objects, or restore an
older database. Treat use of the owner connection as privileged. A caller with the eraser
connection can supply approvals, so the system that authorizes those IDs must protect
that connection. The deletion service needs separate storage access controls. PostgreSQL
cannot stop a caller with object-delete rights from ignoring the queue and deleting a key
directly. `plain-owner.test.ts` exercises the role setup after migration on stock PostgreSQL.

The same test installs the extensions with a separate administrator, then runs every
migration and the seed as a database owner without superuser rights. That shows stock
Postgres 16 needs no superuser for them. It does not cover `rds_superuser`, or the
extensions and versions RDS offers.

## Invariants the database does not enforce

Stated so nobody assumes otherwise. Each is cheap to check in the app and expensive or
rigid to express in SQL.

| Invariant                                                                                         | Where it is enforced                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Application status transitions                                                                    | `@aptura/domain` `canTransition`                                                                                                                                                                                                                  |
| Steps unlock in order                                                                             | `@aptura/domain` `resolveSteps`                                                                                                                                                                                                                   |
| An attempt's assessment is the one its application step asks for                                  | assessment runner (step, application and expert are tied by FKs; the assessment is not)                                                                                                                                                           |
| Retake cooldown (`retake_cooldown_hours`)                                                         | assessment runner                                                                                                                                                                                                                                 |
| `events.payload` and `events.request_id` hold no personal data                                    | the API's `recordEvent`: registered types, strict payloads. The database only checks that a payload is an object of at most 8 kB. Owner-reviewed vocabularies and provenance checks apply. Legacy seed payloads require explicit reader handling. |
| Text that names an expert without a link to them (for example in a notification to ops) is erased | nobody; do not write it. Join names in at read time                                                                                                                                                                                               |
| `staffed` application ⇔ an `active` assignment exists                                             | staffing service, in one transaction                                                                                                                                                                                                              |
| `headcount_target` is not exceeded                                                                | staffing service; it is a target, not a cap                                                                                                                                                                                                       |
| An offer's `project_id` is the project of the application's job                                   | offer service                                                                                                                                                                                                                                     |
| An integrity signal for a pair is stored once, not once per direction                             | detector: insert with the newer account as `expert_id`                                                                                                                                                                                            |

Enforced by the database since the review, and no longer on this list: the attempt limit, a
step belonging to its application's job, tags being lower-case and trimmed.

## Seed data

`pnpm db:seed` fills an empty database; `pnpm db:reset` wipes, migrates and seeds, and can
be run any number of times. Neither runs when `NODE_ENV=production`. Local reset uses owner DDL to drop and
recreate the tables on a disposable database. The wipe helper is internal to the CLI
and tests. There is no row-level reset flag or role exception for tombstones.
Ordinary owner writes still hit the tombstone triggers, including in replica mode.
Owner DDL can disable or remove those triggers, drop tables, or alter the unique
key constraint. Run production application and erasure connections without ownership
or DDL rights. The seed creates:

- 2 ops users and 12 experts, with at least one expert at each of the ten application
  statuses;
- 3 projects, 5 jobs (1 evergreen, 2 draft, 1 with a `project_test` step), covering hourly,
  per-task and per-case rates. Financial model auditor pays in JPY per task and stays in
  draft until the written test is available. The other listings use USD. Seed offers use
  the listing's minimum, currency and unit.
  The offer-sent event and the linked signed contract carry those same terms;
- 3 assessments, one of each kind, each with a published version 1;
- the MSA contract template with a published version 1;
- the rows that make the pipeline stages real: CV files, attempts, step results, offers,
  an identity check in progress, signed contracts, two active assignments and one ended
  one (with a removal reason), notes, notifications, and an event for every state change;
- one returning expert whose second application had every step carried over;
- one duplicate account (a declined expert back under a plus-address alias) with two open
  integrity signals.

Logins are listed in `packages/db/README.md`. Every seed account uses the password in
`SEED_PASSWORD`. Normal reset checks synthetic CV bytes with the upload checker, writes them
directly to reserved demo keys, and attaches them to the seeded profiles. Regular
uploads use a staging grant and confirmation. Standalone `db:seed` creates
metadata. Seeded signed-contract metadata still has no PDF object, and
seeded profiles have no embedding. Use a disposable database and uploads bucket for resets.

## Review decisions

An independent review of the first version of this model (2026-12-01) confirmed the defects
below by running them against Postgres, and fixed them in the baseline migrations (nothing
was deployed, so the three baseline files were rewritten instead of stacking corrections).
Each fix has a test in `packages/db/src/hardening.test.ts`, `erasure.test.ts` or
`migrate.test.ts`.

**Changed**

| What was wrong                                                                                                                                                                                                                          | What it is now                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `events` could be deleted from with `SET session_replication_role = replica`                                                                                                                                                            | Both triggers are `ENABLE ALWAYS`; roles and grants documented                                                                                                                                                                                                                             |
| Events of one transaction share `occurred_at`; paging on it alone skips rows                                                                                                                                                            | Timeline and subject indexes end in `id DESC`; keyset on `(occurred_at, id)`                                                                                                                                                                                                               |
| A published assessment or template version could be deleted and re-created with other content                                                                                                                                           | `DELETE` of a published version is refused                                                                                                                                                                                                                                                 |
| An attempt or contract could point at a draft version, which is still editable                                                                                                                                                          | Triggers require a published version                                                                                                                                                                                                                                                       |
| A signed contract could be repointed, re-dated, re-hashed or deleted                                                                                                                                                                    | Evidence columns frozen once signed; delete refused                                                                                                                                                                                                                                        |
| A job step could be switched to another assessment after experts had passed it                                                                                                                                                          | `kind` and `assessment_id` frozen once an application uses the step                                                                                                                                                                                                                        |
| `max_attempts` was only a convention; any writer could exceed it                                                                                                                                                                        | Enforced by trigger under a row lock; 20 racing inserts with a limit of 3 let 3 through                                                                                                                                                                                                    |
| Nothing stopped two open contracts for the same expert, template and application                                                                                                                                                        | Partial unique index                                                                                                                                                                                                                                                                       |
| An application step could belong to another job; an attempt, contract or assignment could cite another expert's application                                                                                                             | Composite foreign keys                                                                                                                                                                                                                                                                     |
| `Python` and `python` were different tags, so search silently missed rows                                                                                                                                                               | `tags_are_normalized` CHECK on all six tag columns                                                                                                                                                                                                                                         |
| `status_changed_at` depended on every writer remembering it; steps had no such clock, so "stuck since when" had no answer                                                                                                               | Trigger on both tables; `application_steps.status_changed_at` and a partial index for the stuck query                                                                                                                                                                                      |
| Erasure was prose, and wrong in three places: `erased+<id>@` made every erased user a duplicate of every other, `merge_data = NULL` violates `NOT NULL`, and attempt answers, integrity evidence and free-text reasons were not covered | `eraseExpertPersonalData`, tested by searching every column of every table                                                                                                                                                                                                                 |
| Migrations ran in one transaction, so `CREATE INDEX CONCURRENTLY` had no supported path; two deploys could run DDL at once; a migration merged late with an older timestamp was silently skipped                                        | `runMigrations` (see [Migrations](#migrations))                                                                                                                                                                                                                                            |
| Tables added later with `updated_at` silently got no trigger; nothing detected schema files and migrations drifting apart                                                                                                               | Catalog tests that cover every table in `public`                                                                                                                                                                                                                                           |
| `(type, occurred_at)` B-tree on `events` served no product query                                                                                                                                                                        | Dropped; BRIN on `occurred_at` (32 kB at 2M rows) for time-range scans                                                                                                                                                                                                                     |
| Smaller gaps                                                                                                                                                                                                                            | CHECKs: `withdrawn`/`declined` applications, `sent`/answered offers, `voided` contracts and submitted attempts need their timestamp; `carried_over` implies passed; an assignment cannot end before it starts; event payload is an object of at most 8 kB; pgvector must be 0.8.0 or newer |

**Changed after the second review**

A second review, from the code only, found 11 more problems and 3 minor ones. The schema,
erasure and runner problems were reproduced against Postgres before they were fixed; the
events finding was a wrong claim in the docs, and two minor ones were gaps in the tests. The
schema fixes are in new migrations because `ca6df7f` was already in use. Tests: `attempt-limit.test.ts`, `frozen-records.test.ts`,
`erasure-races.test.ts`, `migrate-safety.test.ts`, `plain-owner.test.ts`.

| What was wrong                                                                                                                                                                                                                     | What it is now                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Updating an attempt (un-voiding or moving it) skipped the attempt limit                                                                                                                                                            | Checked on every write that adds to an expert's count                                                                                      |
| At REPEATABLE READ, two attempts could both pass a limit of one (two SERIALIZABLE transactions could not: the second failed with `40001`); so could two attempts for an expert who was not committed yet (found while fixing this) | Refused outside READ COMMITTED, and while the expert cannot be locked                                                                      |
| An attempt followed by its event could deadlock with erasure                                                                                                                                                                       | One lock, the `users` row, with a documented [order](#lock-order)                                                                          |
| A draft version committed between the trigger and the FK check was accepted                                                                                                                                                        | A missing version is refused as well as a draft                                                                                            |
| A passed application step could move to another requirement                                                                                                                                                                        | Its identity is frozen                                                                                                                     |
| A voided contract could be reinstated, and anyone could rewrite its signer or merge data                                                                                                                                           | Voiding is one-way; only erasure can clear that data, and nobody can replace it. See [its limits](#what-the-guards-can-and-cannot-enforce) |
| The docs suggested the database kept personal data out of events                                                                                                                                                                   | Corrected: that is `recordEvent`'s job, and a test shows the database does not do it                                                       |
| Late grading, identity results and profile edits brought data back after erasure, and erasure accepted a plain `Db`                                                                                                                | `lockExpertForPersonalData`, guard triggers on 13 tables, and `Tx` only                                                                    |
| A signed PDF or CV owned by another user was missed by erasure                                                                                                                                                                     | Composite FKs to the file's owner                                                                                                          |
| A retry could record an invalid index as applied. A second deploy that was only queueing could cause one (found while fixing this)                                                                                                 | Never recorded, recovery steps in the error, and the second deploy polls for its lock                                                      |
| A `6ca6500` database failed with a confusing error                                                                                                                                                                                 | Detected before anything changes                                                                                                           |
| Migrations depended on the session's `search_path`                                                                                                                                                                                 | Set for each file and put back; fixed on every function                                                                                    |
| `status_changed_at` could move backwards                                                                                                                                                                                           | `clock_timestamp()`                                                                                                                        |

**Deliberately left as it was**

- `events` is not partitioned. Reasons and the trigger to revisit are in the `events` section.
- `text` + `CHECK` for value lists, not Postgres enums. Adding a value is a metadata-only
  change with a short lock; the procedure is in [Migrations](#migrations).
- `skills` / `domains` as `text[]` with GIN. Measured at 2 to 5 ms for combined filters.
- Every JSONB column. Each holds data whose shape varies by kind or vendor and that SQL never
  filters on.
- Money as `integer` minor units. An hourly or daily rate cannot overflow it; a `fixed` fee
  above 21 million units of a 2-decimal currency would. Widen `offers.rate_minor` to `bigint`
  if fixed fees of that size appear.
- HNSW on full-precision vectors with default parameters (see the sizing note above).
- No roles are created by the migrations; the split is specified in
  [Roles and grants](#roles-and-grants) for the infrastructure code to implement.
- Naming is not fully uniform (`created_by` / `author_user_id` / `actor_user_id`;
  `offers.currency` next to `rate_currency` elsewhere; `application_steps.status` typed by
  `APPLICATION_STEP_STATES`). Renaming would touch every consumer for no change in behaviour.
- `notes.application_id` and `notes.project_id` are not tied to the note's expert; a wrong
  context link on an internal note misleads nobody about whose record it is.
- Soft-deleted `notes` and `files` are not hidden by a view or a partial index; readers
  filter `deleted_at IS NULL`. Ops needs to see deleted notes in the audit view.
- No `COMMENT ON COLUMN` sensitivity labels in the catalog; the PII map above is the register.

### API platform migration

`20261201031941_platform_tables` runs after `20261201024636_pay_units`. Reapply roles
and grants after it, before restarting writers. The API checks every shipped migration
timestamp before listening. Reset any disposable database that ran the superseded API
migration. Persistent databases require checked recovery or a reviewed forward migration.
Use the staged upgrade instructions above for databases that predate the ownership or pay
changes.

## Task 5b delivery handoff

Module registries validate and bind job handlers to their owners. The relay validates saved
envelopes before transport. Modules still need their schema export slots and scheduler
contracts. Keep every new event definition with its subject and ownership check. Review the
meaning of IDs, enum labels, dates and numeric fields before registering them.

Reconcile share-locks requirement rows while reading their positions, and locks
the attempts, pinned versions and baselines it can use before projecting any
result. It reevaluates later steps in the same phase in position order, including
saved decisions and carried passes.

Switch writers to `pipeline.reconcile_attempt` and use current saved attempts. Deploy
compatible workers before enabling that producer. This foundation has no deployed legacy
step backlog. Use the outbox recovery command for saved jobs once the platform is deployed.
The worker runs `objects.cleanup` through the Postgres recovery scheduler. A pass
checks up to eight fake PDFs and then up to 64 uploads. The batched operations retain
their cancellation and per-key fencing. The scheduled fake PDF path validates recovery
ownership before committing each claim, extension and acknowledgement. Workers jitter startup
and the ten-second pause between passes by up to two seconds. They sample each hook's last success
(Unix milliseconds), failed pass count and stuck state using worker JSON log metrics.
Drain workers that still write placeholder profile facts before deploying this build.
The compatibility `profile.parse` handler acknowledges deliveries without writing facts.
No one can grant a signed-evidence release in this version. Once full erasure is ready, the
erasure owner must save the exact approved contract IDs when granting a release. Any retry
must reuse that list. A later approval needs a new decision and list.

### Recovery hooks and reset

A cancelled pass that remains active emits the stuck metric at cancellation
and every five seconds. After ten seconds the worker stops taking work, drains
in-flight jobs, and exits with a failure code for restart. The stuck pass
retains its lease until it returns or the lease expires.

Add a module's registration in its own `hooks.ts`. Startup validates names and schedules
in the static module catalog. Each hook gets one `recovery_leases` row with a fresh token
and a 15-second expiry based on `clock_timestamp()`. The worker renews every five seconds
and releases only the matching live token. A crash leaves the row reclaimable at expiry.
The runner holds no database transaction or connection across the hook. It signals
cancellation on loss, timeout or shutdown and waits at most ten seconds for a hook to
settle during shutdown, alongside job drain. It records success only for an uncancelled
pass whose release confirms it still owned the lease. Stuck monitoring ends as soon
as the hook returns. Lease release has its own eight-second deadline.

Recovery hooks persist progress in their own durable rows using keyset order. Write
progress with the same short transaction as its database effects. Prepare expensive
work outside that transaction. Use `recoveryPassFence` from
`apps/api/src/core/recovery/fence.ts` with the original hook signal.

```ts
const fence = recoveryPassFence(signal);
await fence.write(async (tx) => {
  await lockExpertForPersonalData(tx, expertId);
  await publishBatchAndAdvanceCursor(tx, batch);
});
```

The final statement locks the lease row and checks the token and expiry against the
database clock, after domain locks. A stale pass rolls back the entire write. Keep the
callback database-only and take user locks before domain rows. External calls need their
own durable operation IDs, resource claims and repeat-safe reconciliation, since a late
response can arrive after cancellation. A lease only governs work in a pass, and its token
must never be copied into a queue payload.

Local reset gathers all module CV byte fixtures before publishing any final CV. It then
runs module `afterCoreSeed` hooks in catalog order. Hooks own repeat-safe writes and use
synthetic data. Any failed stage fails the reset. The command checks production before
creating a database or blob connection.

The notification module has an ordered writer for live recipients. T5b still owns
recipient selection, connecting the dispatch job, and SMTP outcome handling. Treat an
`unknown` SMTP result as ambiguous and reconcile delivery before a resend.

For each file view, the API authorizes
and charges the per-person and per-file limits, signs outside the transaction, then locks
the users in ID order and rechecks the file before committing `file.viewed`
with `{ fileId, purpose }` and its notification job before returning the URL. This
records link issuance for both experts and ops. The ops actor's `FOR SHARE`
lock serializes authorization with suspension. The same lock covers upload
reservation and confirmation. A link issued before later erasure
is usable while its 60-second signature remains valid and the object is available.
The generic files routes refuse signed evidence regardless of its stored file kind.
For the contract route, lock the active actor and signer in user-ID order, then the
profile, contract and PDF. Recheck the signed link, hold and PDF before recording
the audit. Active ops can review a retained hold after the signer is erased, with
`contract_review` and no signer data in the payload. Experts use `self_service`
while their account and the hold are active. The reader normalizes historical kind-based
payloads using the recorded actor role.

### Assessment results migration

Run `assessment_results` after the reviewed `platform_tables` migration. The result and
baseline decision and expiry times, attempt start, due, submission, grade, end and creation
times, and grant creation time must be finite and within UTC years 1 through 9999.
Nullable timestamps keep their existing meaning. The migration checks existing rows under
table locks before changing schema or data and reports the table, row ID and column on failure.
If the platform snapshot changes, regenerate the new migration. Keep the marked timestamp
preflight before generated DDL and the marked backfill and trigger block before the generated
source and progress checks. Reapply roles before restarting writers.
The local practice quiz saves a version-pinned attempt, a due time and revisioned
answers. Start and extra-attempt grants use the same quota query as the insert
guard. A timed sitting closes at the saved due time plus five seconds. The
delayed outbox job uses that cutoff even when a worker receives it late.
Start, answer changes, hand-in, cutoff and void enqueue
`pipeline.reconcile_attempt { attemptId }` in their write transactions.
Each change has a distinct outbox mutation key. The worker locks the expert,
re-reads the saved facts and only changes a projection or step when its values
differ. Closed and waived steps retain their recorded state. Start checks live
result validity even while a saved projection is catching up.

Deploy workers with `pipeline.reconcile_attempt` before enabling its producers.
Keep the compatibility `step.completed` job registered through the replay
window so queued jobs are acknowledged. The practice routes and automatic
practice cutoff are disabled in production.

Stage B needs project requirements and a foreign key to the exact consent
generation on both forms of project-backed attempt. Durable Start replay needs
a request ID and input fingerprint bound to the saved outcome. The ops end
action needs storage for its private reason and replay identity. Historical
terminal attempts with unknown end times continue to have a null `ended_at`.

The generic file route opens checked supporting documents only, with
`document_review` for ops and `self_service` for the expert owner. The CV original
route allows the owner with `self_service` or ops reviewing an attached CV with
`cv_original`. The ops application CV route uses the immutable application link
and `application_review`. The signed-contract route requires a linked PDF with
matching signed hash and an unreleased hold. It records `contract_review` for ops
and `self_service` for the expert owner. Identity evidence and video need a
separately authorized scope. Generic video reservations are disabled.
The reader normalizes historical kind-based payloads using the recorded actor role.
