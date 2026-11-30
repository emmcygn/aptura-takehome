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
10. [Invariants the database does not enforce](#invariants-the-database-does-not-enforce)
11. [Seed data](#seed-data)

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

### `expert_profiles`

The expert as a professional: details entered once, the parsed CV, and everything search
runs on. PK is `user_id` (1:1 with `users`, shared key).

| Column                                | Type              | Notes                                                                                                     |
| ------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------- |
| `user_id`                             | uuid              | PK.                                                                                                       |
| `role`                                | text              | Always `'expert'` (default + CK). With `user_id` forms the composite FK to `users(id, role)` **CASCADE**. |
| `legal_name`                          | text              | For contracts and identity checks; may differ from `users.full_name`.                                     |
| `phone`                               | text              | As entered.                                                                                               |
| `phone_normalized`                    | text              | **Generated**: digits of `phone` only. Partial index.                                                     |
| `country_code`                        | char(2)           | ISO 3166-1 alpha-2, CK upper-case.                                                                        |
| `timezone`                            | text              | IANA name.                                                                                                |
| `linkedin_url`, `headline`, `summary` | text              |                                                                                                           |
| `years_experience`                    | smallint          | CK 0–80.                                                                                                  |
| `skills`, `domains`                   | text[]            | Lower-case tags, default `{}`. GIN index each.                                                            |
| `hourly_rate_minor`, `rate_currency`  | integer, char(3)  | Expected rate. CK both-or-neither.                                                                        |
| `weekly_hours_available`              | smallint          | CK 0–168.                                                                                                 |
| `pool_status`                         | text              | CK in `active`, `paused`, `blocked`. Ops-controlled availability for staffing.                            |
| `details_completed_at`                | timestamptz       | When the "details" step was first completed.                                                              |
| `cv_file_id`                          | uuid              | FK `files` **SET NULL**. Current CV. Partial index.                                                       |
| `parsed_cv`                           | jsonb             | Structured output of the CV parser.                                                                       |
| `parsed_cv_at`                        | timestamptz       |                                                                                                           |
| `embedding`                           | vector(1024)      | HNSW index, cosine distance.                                                                              |
| `embedding_model`, `embedded_at`      | text, timestamptz | Which model produced the vector, so a model change can re-embed selectively.                              |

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
  without touching this one (tags are matched by value).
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
| `storage_key`       | text        | UQ. S3 object key.                                                                                   |
| `content_type`      | text        |                                                                                                      |
| `size_bytes`        | bigint      | CK ≥ 0.                                                                                              |
| `sha256`            | text        | CK 64 hex chars. Partial index: the same CV uploaded by two accounts is an integrity signal.         |
| `original_filename` | text        | PII (people put their name in file names).                                                           |
| `uploaded_at`       | timestamptz | Null until the client confirms the presigned upload.                                                 |
| `deleted_at`        | timestamptz | Soft delete.                                                                                         |
| `purged_at`         | timestamptz | When the S3 object was actually removed. CK `purged_at` requires `deleted_at`.                       |

Soft delete is justified here: the row is referenced by contracts and events, the S3
delete is asynchronous, and "this document existed, was deleted on this date, by this
process" is itself an audit fact. The tombstone holds no document content.

### `projects`

A client engagement that needs experts.

| Column                                | Type    | Notes                                                                |
| ------------------------------------- | ------- | -------------------------------------------------------------------- |
| `name`, `client_name`, `description`  | text    |                                                                      |
| `status`                              | text    | CK in `draft`, `active`, `paused`, `completed`, `archived`. Indexed. |
| `required_skills`, `required_domains` | text[]  | Input to matching. Same tag convention as profiles.                  |
| `headcount_target`                    | integer | CK > 0.                                                              |
| `starts_on`, `ends_on`                | date    | CK `ends_on >= starts_on`.                                           |
| `created_by`                          | uuid    | FK `users` **RESTRICT**. Indexed.                                    |

Projects are archived, never deleted: assignments and offers point at them.

### `jobs`

A public listing experts apply to.

| Column                                              | Type                      | Notes                                                                                          |
| --------------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------- |
| `project_id`                                        | uuid                      | **Nullable.** FK `projects` **RESTRICT**. Null = evergreen talent-pool listing. Partial index. |
| `title`, `description`                              | text                      |                                                                                                |
| `status`                                            | text                      | CK in `draft`, `published`, `closed`.                                                          |
| `skills`, `domains`                                 | text[]                    | Listing tags.                                                                                  |
| `rate_min_minor`, `rate_max_minor`, `rate_currency` | integer, integer, char(3) | Advertised hourly range. CK min ≤ max, currency present iff a rate is.                         |
| `published_at`, `closed_at`                         | timestamptz               | CK `published` requires `published_at`; `closed` requires `closed_at`.                         |
| `created_by`                                        | uuid                      | FK `users` **RESTRICT**. Indexed.                                                              |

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
| `status_changed_at`                          | timestamptz | Set with every status change.                                                                                                                        |
| `submitted_at`, `decided_at`, `withdrawn_at` | timestamptz | CK: any status other than `draft`/`withdrawn` requires `submitted_at`.                                                                               |
| `decided_by`                                 | uuid        | FK `users` **RESTRICT**. Partial index.                                                                                                              |
| `decline_reason`                             | text        |                                                                                                                                                      |

- **UQ `(expert_id, job_id)`**: one application per expert per job, enforced by constraint.
  Re-applying to the same job after a decline reopens the same row; the earlier pass through
  the pipeline is in `events`.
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
| `application_id`                             | uuid              | FK `applications` **CASCADE**.                                                                                                                 |
| `job_step_id`                                | uuid              | FK `job_steps` **RESTRICT**. Indexed.                                                                                                          |
| `status`                                     | text              | CK in `APPLICATION_STEP_STATES`: `locked`, `available`, `in_progress`, `passed`, `failed`, `waived` (same values as the domain's `StepState`). |
| `carried_over`                               | boolean           | True when satisfied by an earlier `expert_step_results` row.                                                                                   |
| `score`                                      | numeric(5,2)      | CK 0–100.                                                                                                                                      |
| `started_at`, `submitted_at`, `completed_at` | timestamptz       | `in_progress` with `submitted_at` set = waiting for ops review.                                                                                |
| `reviewed_by`, `reviewed_at`                 | uuid, timestamptz | FK `users` **RESTRICT**. Partial index.                                                                                                        |

UQ `(application_id, job_step_id)`. Partial index `(submitted_at) WHERE status =
'in_progress' AND submitted_at IS NOT NULL` is the ops review queue.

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

- UQ `(expert_id, kind, assessment_id) NULLS NOT DISTINCT`: exactly one current result per
  expert per step key. The key is the kind for `cv`/`details`/`identity`/`contract`, and
  kind + assessment for assessments. Writers upsert. History of earlier results is in
  `assessment_attempts` and `events`.
- Partial index `(assessment_id, score DESC) WHERE status = 'passed'` answers "experts who
  scored at least X on assessment Y" for pool search.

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
  `UPDATE` once `published_at` is set). A score is only meaningful against the content it
  was graded on.
- UQ `(id, assessment_id)` exists as the target of the composite FK from attempts.
- The current version is the highest `version` with `published_at IS NOT NULL`; the unique
  index on `(assessment_id, version)` serves that lookup.
- **JSONB `content`**: a quiz is a list of questions with options and keys, a written
  assessment is prompts plus a rubric, a video interview is a question script and follow-up
  rules. Three different shapes, owned and validated (zod) by the assessments team, read
  whole, never filtered in SQL.

### `assessment_attempts`

One sitting of one assessment version by one expert.

| Column                                              | Type              | Notes                                                                                                        |
| --------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------ |
| `expert_id`                                         | uuid              | FK `expert_profiles` **RESTRICT**.                                                                           |
| `assessment_id`, `assessment_version_id`            | uuid              | Composite FK `(assessment_version_id, assessment_id) → assessment_versions(id, assessment_id)` **RESTRICT**. |
| `application_step_id`                               | uuid              | FK `application_steps` **RESTRICT**. Null for project-level tests. Partial index.                            |
| `project_id`                                        | uuid              | FK `projects` **RESTRICT**. Set for project-level tests. Partial index.                                      |
| `attempt_number`                                    | smallint          | CK ≥ 1.                                                                                                      |
| `status`                                            | text              | CK in `in_progress`, `submitted`, `graded`, `expired`, `voided`.                                             |
| `started_at`, `due_at`, `submitted_at`, `graded_at` | timestamptz       |                                                                                                              |
| `auto_score`, `final_score`                         | numeric(5,2)      | CK 0–100. Machine grade and the grade after ops review.                                                      |
| `passed`                                            | boolean           | CK: `graded` requires `final_score`, `passed`, `graded_at`.                                                  |
| `responses`                                         | jsonb             | The expert's answers.                                                                                        |
| `grading`                                           | jsonb             | Per-question grading detail and model feedback.                                                              |
| `reviewed_by`, `reviewed_at`                        | uuid, timestamptz | FK `users` **RESTRICT**. Partial index.                                                                      |

- **Attempt limits are race-safe.** `assessment_id` is carried on the attempt (kept honest by
  the composite FK) so that UQ `(expert_id, assessment_id, attempt_number)` can exist. Two
  concurrent "start attempt" requests both compute `n + 1`; one hits the unique constraint
  and is rejected. The limit spans versions on purpose: a new version of a quiz does not
  hand out fresh tries.
- Partial UQ `(expert_id, assessment_id) WHERE status = 'in_progress'`: at most one open
  attempt.
- Partial index `(submitted_at) WHERE status = 'submitted'`: the grading queue.
- **JSONB `responses` / `grading`**: shaped by the version's `content` (see above), written
  once, read whole. Recordings are `files` rows; the assessments team links them from its own
  table.

### `offers`

Terms proposed to an expert after they pass.

| Column                                  | Type             | Notes                                                                  |
| --------------------------------------- | ---------------- | ---------------------------------------------------------------------- |
| `application_id`                        | uuid             | FK `applications` **RESTRICT**. Indexed.                               |
| `project_id`                            | uuid             | FK `projects` **RESTRICT**. Partial index.                             |
| `status`                                | text             | CK in `draft`, `sent`, `accepted`, `declined`, `expired`, `withdrawn`. |
| `rate_minor`, `currency`                | integer, char(3) | Both required. CK ≥ 0, upper-case code.                                |
| `rate_unit`                             | text             | CK in `hour`, `day`, `fixed`.                                          |
| `hours_per_week`                        | smallint         | CK 1–168.                                                              |
| `starts_on`                             | date             |                                                                        |
| `message`                               | text             |                                                                        |
| `sent_at`, `expires_at`, `responded_at` | timestamptz      |                                                                        |
| `created_by`                            | uuid             | FK `users` **RESTRICT**. Indexed.                                      |

Partial UQ `(application_id) WHERE status IN ('draft', 'sent', 'accepted')`: one live
offer per application; superseded offers stay as history.

### `contract_templates` and `contract_template_versions`

Same identity/version split as assessments, for the same reason: a signed contract must
point at the exact text that was signed.

`contract_templates`: `key` (text, UQ, e.g. `msa`; CK lower-case slug), `name`,
`created_by` (FK `users` **RESTRICT**, indexed).

`contract_template_versions`: `template_id` (FK **CASCADE**), `version` (CK ≥ 1, UQ with
`template_id`), `body` (text with merge fields), `published_at`, `created_by` (FK `users`
**RESTRICT**, indexed). Immutable once published (same trigger as assessment versions).

### `contracts`

One agreement sent to one expert.

| Column                              | Type        | Notes                                                                        |
| ----------------------------------- | ----------- | ---------------------------------------------------------------------------- |
| `expert_id`                         | uuid        | FK `expert_profiles` **RESTRICT**. Indexed with `status`.                    |
| `template_version_id`               | uuid        | FK `contract_template_versions` **RESTRICT**. Indexed.                       |
| `application_id`, `offer_id`        | uuid        | FK **RESTRICT**. Context. Partial indexes.                                   |
| `status`                            | text        | CK in `draft`, `sent`, `signed`, `declined`, `voided`.                       |
| `merge_data`                        | jsonb       | The values merged into the template.                                         |
| `esign_provider`, `esign_reference` | text        | CK both-or-neither. Partial UQ on the pair: webhook lookups and idempotency. |
| `sent_at`, `signed_at`, `voided_at` | timestamptz | CK `signed` requires `signed_at`.                                            |
| `signer_name`, `signer_ip`          | text, inet  | Evidence of signature.                                                       |
| `signed_file_id`                    | uuid        | FK `files` **RESTRICT**. The signed PDF. Partial index.                      |
| `signed_sha256`                     | text        | Hash of the signed PDF; proves the stored file is the one signed.            |
| `void_reason`                       | text        |                                                                              |

**JSONB `merge_data`**: the merge fields depend on the template (an MSA needs name and
address, a statement of work needs rate and dates). Stored so the exact document can be
re-rendered from `template_version.body + merge_data`. Contains PII.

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

| Column                       | Type              | Notes                                                                                                                               |
| ---------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `project_id`                 | uuid              | FK `projects` **RESTRICT**. Indexed with `status`.                                                                                  |
| `expert_id`                  | uuid              | FK `expert_profiles` **RESTRICT**. Indexed with `assigned_at`.                                                                      |
| `application_id`, `offer_id` | uuid              | FK **RESTRICT**. How they got here. Partial indexes.                                                                                |
| `status`                     | text              | CK in `active`, `completed`, `removed`.                                                                                             |
| `role_title`                 | text              |                                                                                                                                     |
| `assigned_by`, `assigned_at` | uuid, timestamptz | FK `users` **RESTRICT**. Indexed.                                                                                                   |
| `ended_at`                   | timestamptz       | CK: required unless `active`.                                                                                                       |
| `removal_reason`             | text              | CK in `performance`, `availability`, `project_ended`, `expert_request`, `integrity`, `other`. CK: present iff `status = 'removed'`. |
| `removal_note`               | text              |                                                                                                                                     |
| `removed_by`                 | uuid              | FK `users` **RESTRICT**. Partial index.                                                                                             |

Partial UQ `(project_id, expert_id) WHERE status = 'active'`: an expert is on a project at
most once at a time, and can return later as a new row, which keeps the history of each stint.
"Past projects" search reads `(expert_id, assigned_at DESC)`.

### `notes`

Free-text notes ops staff keep on an expert.

| Column                         | Type        | Notes                                                                    |
| ------------------------------ | ----------- | ------------------------------------------------------------------------ |
| `expert_id`                    | uuid        | FK `expert_profiles` **RESTRICT**. Index `(expert_id, created_at DESC)`. |
| `author_user_id`               | uuid        | FK `users` **RESTRICT**. Indexed.                                        |
| `application_id`, `project_id` | uuid        | FK **SET NULL**. Optional context. Partial indexes.                      |
| `body` | text | CK not blank while the note is live (erasure blanks it). |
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
| `payload`       | jsonb       | Default `{}`.                                                                                                                              |
| `request_id`    | text        | Correlates with API logs.                                                                                                                  |

- **No updates, no deletes, no truncate**: `events_append_only` (row trigger) and
  `events_no_truncate` (statement trigger) raise. Corrections are new events.
- FKs use `RESTRICT`, never `SET NULL` or `CASCADE`: both would have to rewrite or remove
  event rows, which the trigger forbids. A user or expert that appears in the log cannot be
  hard-deleted; they are anonymised in place.
- **Payload rule: ids and non-personal facts only** (old status, new status, score, ids).
  Because rows are immutable, personal data written here could never be erased. Names and
  emails are joined in at read time.
- **JSONB `payload`**: each event type has its own fields, and feature teams add event types
  without a migration. This is the textbook case for JSONB.
- Indexes:
  - `(expert_id, occurred_at DESC) WHERE expert_id IS NOT NULL`: the expert timeline.
  - `(subject_type, subject_id, occurred_at DESC)`: history of one application, contract…
  - `(actor_user_id, occurred_at DESC) WHERE actor_user_id IS NOT NULL`: "what did this
    staff member do", and the FK index.
  - `(type, occurred_at DESC)`: integrity scans and reporting by event type.
- **Growth.** Roughly 50–100 events per expert over a lifecycle; at 500k experts that is tens
  of millions of rows, comfortable for a single B-tree-indexed table. Beyond ~200M rows,
  convert to monthly range partitions on `occurred_at` (the PK becomes `(id, occurred_at)`).
  Nothing references `events.id` except `notifications.event_id` and
  `integrity_signals.source_event_id`, which keeps that door open.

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
  `(recipient_user_id) WHERE channel = 'in_app' AND read_at IS NULL`: the unread badge.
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

## Database functions and triggers

| Object                          | On                                                  | What it does                                                                                                    | Why in the database                                                           |
| ------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `normalize_email(text)`         | `users.email_normalized`                            | Lower-cases, drops `+tag`, and for `gmail.com`/`googlemail.com` drops dots and unifies the domain. `IMMUTABLE`. | Used by a generated column, so it cannot be skipped.                          |
| `set_updated_at()`              | every table with `updated_at`                       | `BEFORE UPDATE`: sets `updated_at = now()`.                                                                     | Same behaviour for ORM and raw SQL.                                           |
| `create_expert_profile()`       | `users`                                             | `AFTER INSERT WHEN role = 'expert'`: inserts the empty profile.                                                 | Guarantees the 1:1 invariant for every writer.                                |
| `forbid_events_change()`        | `events`                                            | `BEFORE UPDATE OR DELETE` (row) and `BEFORE TRUNCATE` (statement): raises SQLSTATE `23001`.                     | Append-only must hold against any client.                                     |
| `forbid_change_after_publish()` | `assessment_versions`, `contract_template_versions` | `BEFORE UPDATE`: raises SQLSTATE `23001` when `OLD.published_at` is set.                                        | Graded attempts and signed contracts must keep pointing at unchanged content. |

Changing `normalize_email` later means dropping and re-adding the generated column (a
rewrite of `users`); plan it as an off-peak migration.

## Deletion, erasure and retention

**Hard delete of a user** works only while the user has no history. `sessions`,
`notifications` and the `expert_profiles` row cascade. Anything else (an application, a
file, an event) blocks the delete with a foreign-key error. This is the documented rule
tested in `constraints.test.ts`.

**Erasure request (GDPR Art. 17 and similar).** History rows are kept; personal data is
removed:

1. `users`: `email` → `erased+<id>@erased.invalid`, `full_name` → `Erased user`,
   `password_hash` → an unusable value, `status` → `deactivated`, `anonymized_at` → now.
2. `expert_profiles`: null every personal column, `parsed_cv`, `embedding`; empty the arrays.
3. `files`: set `deleted_at`, delete the S3 objects, set `purged_at`, null
   `original_filename`.
4. `notes` on the expert: blank `body`, set `deleted_at`.
5. `contracts`: null `merge_data`, `signer_name`, `signer_ip` unless a legal hold applies
   (signed contracts usually must be kept; see retention).
6. `sessions`, `notifications`: delete.
7. `events`: untouched. They hold ids only (payload rule), which no longer resolve to a person.

**Retention defaults** (to be confirmed with legal before launch; enforced by scheduled jobs
the platform team owns, not by the schema):

| Data                                        | Keep                                            | Then                                    |
| ------------------------------------------- | ----------------------------------------------- | --------------------------------------- |
| `sessions`                                  | 30 days after `expires_at`                      | delete                                  |
| `notifications`                             | 180 days                                        | delete                                  |
| CV files, profile                           | life of the account + 24 months inactive        | erase as above                          |
| Identity documents (if stored)              | 30 days after the decision                      | purge the file, keep the outcome row    |
| `identity_verifications`                    | 6 years after the last engagement               | delete                                  |
| Signed contracts and their files            | 7 years after the contract ends                 | purge                                   |
| `assessment_attempts.responses`, recordings | 24 months                                       | null the JSON, purge files, keep scores |
| `events`                                    | 7 years                                         | drop old partitions                     |
| Soft-deleted `files`                        | S3 object purged within 30 days of `deleted_at` | row stays as a tombstone                |

## PII map

| Sensitivity                             | Where                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **High** (identity, legal, credentials) | `users.password_hash`, `sessions.token_hash`, `files` of kind `identity_document` / `contract` / `cv` / `video` (the objects in S3), `contracts.merge_data`, `contracts.signer_*`, `identity_verifications.*`                                                                                                                                                              |
| **Medium** (contact, professional)      | `users.email`, `users.email_normalized`, `users.full_name`, `expert_profiles.legal_name`, `phone`, `phone_normalized`, `linkedin_url`, `parsed_cv`, `summary`, `embedding` (derived from the CV), `files.original_filename`, `sessions.ip`, `sessions.user_agent`, `notes.body`, `assessment_attempts.responses`, `integrity_signals.evidence`, `notifications.title/body` |
| **None by rule**                        | `events.payload` (ids only)                                                                                                                                                                                                                                                                                                                                                |

Controls outside the schema: RDS encryption at rest and TLS in transit, private S3 buckets
with short-lived presigned URLs, ops access to high-sensitivity files recorded as events
(`file.viewed`). Column-level encryption is not used: the high-sensitivity content lives in
S3, and the columns we would encrypt (`email`, `phone`) are the ones we must index.

## Search and timeline query plans

Measured on a synthetic copy of the schema: 200,000 experts, 2,000,000 events (10 per
expert), 200,000 quiz results, 20,000 embeddings; `ANALYZE`d, warm cache, local Docker
Postgres 16. `events` was 893 MB with its indexes; the `expert_profiles` heap was 72 MB
(vectors and parsed CVs sit in TOAST, which is the point of the storage note above).

| Query | Predicate | Plan observed | Time |
|---|---|---|---|
| Pool by skills and domain | `skills @> '{python,sql}' AND domains && '{finance}'` | `BitmapAnd` of `expert_profiles_skills_gin_idx` and `expert_profiles_domains_gin_idx`, then PK lookup of `users` | 21.5 ms |
| Name search | `full_name ILIKE '%nakamura 12%'` | Bitmap scan on `users_full_name_trgm_idx` | 1.5 ms |
| Semantic match | `ORDER BY embedding <=> $1 LIMIT 20` | Index scan on `expert_profiles_embedding_hnsw_idx` | 22.6 ms |
| Past scores | `assessment_id = $1 AND status = 'passed' AND score >= 95 ORDER BY score DESC LIMIT 50` | Index scan on `expert_step_results_assessment_score_idx`, no sort | 0.2 ms |
| Expert timeline | `expert_id = $1 ORDER BY occurred_at DESC LIMIT 50` | Index scan on `events_expert_timeline_idx`, no sort | 0.1 ms |
| Duplicate email | `email_normalized = $1` | Index scan on `users_email_normalized_idx` | 0.4 ms |
| Duplicate phone | `phone_normalized = $1` | Index scan on `expert_profiles_phone_normalized_idx` | <0.1 ms |
| Sign-in | `email = $1` (any letter case) | Index scan on `users_email_unique` | 0.4 ms |

"Past projects" (`project_assignments` by `project_id` or `expert_id`) was not load-tested;
both are plain B-tree lookups on `project_assignments_project_status_idx` and
`project_assignments_expert_idx`.

The timeline plan, as an example of what to expect:

```
Limit (actual rows=10 loops=1)
  ->  Index Scan using events_expert_timeline_idx on events (actual rows=10 loops=1)
        Index Cond: (expert_id = '063699bf-...'::uuid)
Execution Time: 0.122 ms
```

Notes for whoever builds search:

- Combine filters in one statement; Postgres ANDs the GIN bitmaps (first row above).
- **Descending indexes are declared `DESC NULLS FIRST`**, which is what a plain
  `ORDER BY col DESC` asks for. Drizzle's `.desc()` alone emits `DESC NULLS LAST`; an index
  built that way cannot serve `ORDER BY col DESC` and the planner falls back to a sort.
  Always write `.desc().nullsFirst()` in schema files. A test checks the timeline index.
- With a filter **and** vector ordering, HNSW applies the filter after the index scan and can
  return fewer than `k` rows. pgvector 0.8 has `hnsw.iterative_scan = relaxed_order`; set
  it for filtered semantic queries. The Docker image ships 0.8.x.
- HNSW parameters are the defaults (`m = 16`, `ef_construction = 64`): right for a few
  hundred thousand rows. Cosine distance, because embedding providers return normalised
  vectors.
- Page the timeline by keyset (`occurred_at < $last`), not `OFFSET`.
- The trigram index needs at least three characters in the search term to be selective.

## How feature teams extend the model

- **Add tables in your own schema file and your own migration.** Reference core tables by FK
  (`expert_id → expert_profiles.user_id`, `assessment_attempt_id`, `file_id`, …). Do not
  alter core tables; ask data engineering if you think you must.
- **New event, notification or signal kinds** need no migration (format checks only).
- **Per-kind settings** go in the existing JSONB columns (`job_steps.config`,
  `assessment_versions.content`, `notifications.data`) with a zod schema in your module.
- **Things deliberately left to you:** notification preferences, assessment media links,
  proctoring events, skill taxonomy, project embeddings and rank caches, login rate limits,
  queue dedupe store.
- Every FK you add needs an index and an explicit `ON DELETE`.

## Migrations

- Generated by `drizzle-kit generate` from the schema files, timestamp-prefixed, applied by
  `pnpm db:migrate` (Drizzle's migrator; one transaction per run, tracked in
  `drizzle.__drizzle_migrations`).
- Three files make up the baseline: extensions and functions, tables, triggers. They only
  create objects on empty tables, so nothing in them holds a lock that matters.
- `CREATE EXTENSION vector` needs a superuser (it is not a trusted extension). Locally the
  Docker init script and the `aptura` superuser cover it; on RDS run it once as
  `rds_superuser`. The migration uses `IF NOT EXISTS`, so it is a no-op afterwards.
- **Rules for later migrations on live tables:**
  - New index: `CREATE INDEX CONCURRENTLY` in its own migration file, outside a transaction.
    drizzle-kit does not emit `CONCURRENTLY`; edit the generated SQL by hand and apply that
    file with `psql`, then record it. A plain `CREATE INDEX` blocks writes for the build.
  - New constraint: add `NOT VALID`, then `VALIDATE CONSTRAINT` in a second statement.
  - New `NOT NULL` column: add nullable, backfill in batches, then add the constraint via a
    validated `CHECK`.
  - Set `lock_timeout` (5 s) in every migration so a blocked DDL fails instead of queueing
    behind a long transaction and stalling all traffic.

## Invariants the database does not enforce

Stated so nobody assumes otherwise. Each is cheap to check in the app and expensive or
rigid to express in SQL.

| Invariant                                                             | Where it is enforced                                                                                                                                           |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Application status transitions                                        | `@aptura/domain` `canTransition`                                                                                                                               |
| An `application_steps.job_step_id` belongs to the application's job   | the step engine creates steps only from the job's own `job_steps`                                                                                              |
| Steps unlock in order                                                 | `@aptura/domain` `resolveSteps`                                                                                                                                |
| `max_attempts` is not exceeded                                        | the assessment runner counts attempts in the same transaction as the insert; the unique `(expert_id, assessment_id, attempt_number)` makes the count race-safe |
| An attempt's `application_step_id` is a step whose assessment matches | assessment runner                                                                                                                                              |
| Tags in `skills`/`domains` are lower-case and trimmed                 | profile writer                                                                                                                                                 |
| `events.payload` holds no personal data                               | code review; `recordEvent` callers                                                                                                                             |
| `staffed` application ⇔ an `active` assignment exists                 | staffing service, in one transaction                                                                                                                           |

## Seed data

`pnpm db:seed` fills an empty database; `pnpm db:reset` wipes, migrates and seeds, and can
be run any number of times. Neither runs when `NODE_ENV=production`. The seed creates:

- 2 ops users and 12 experts, with at least one expert at each of the ten application
  statuses;
- 3 projects, 5 jobs (1 evergreen, 1 draft, 1 with a `project_test` step);
- 3 assessments, one of each kind, each with a published version 1;
- the MSA contract template with a published version 1;
- the rows that make the pipeline stages real: CV files, attempts, step results, offers,
  an identity check in progress, signed contracts, two active assignments and one ended
  one (with a removal reason), notes, notifications, and an event for every state change;
- one returning expert whose second application had every step carried over;
- one duplicate account (a declined expert back under a Gmail alias) with two open
  integrity signals.

Logins are listed in `packages/db/README.md`. Every seed account uses the password in
`SEED_PASSWORD`. Seeded `files` rows have no objects behind them in S3, and seeded
profiles have no embedding (the embedding provider belongs to the matching team).
