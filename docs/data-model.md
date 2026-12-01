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
| `skills`, `domains`                   | text[]            | Tags, default `{}`. GIN index each. CK `tags_are_normalized`: lower-case, trimmed, not empty, no duplicates. |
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
| `required_skills`, `required_domains` | text[]  | Input to matching. CK `tags_are_normalized`, as on profiles.         |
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
| `skills`, `domains`                                 | text[]                    | Listing tags. CK `tags_are_normalized`.                                                        |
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
| `status_changed_at`                          | timestamptz | When `status` last changed. Set by trigger on a status change unless the writer sets it in the same statement.                                        |
| `submitted_at`, `decided_at`, `withdrawn_at` | timestamptz | CK: any status other than `draft`/`withdrawn` requires `submitted_at`; `withdrawn` requires `withdrawn_at`; `declined` requires `decided_at`.        |
| `decided_by`                                 | uuid        | FK `users` **RESTRICT**. Partial index.                                                                                                              |
| `decline_reason`                             | text        |                                                                                                                                                      |

- **UQ `(expert_id, job_id)`**: one application per expert per job, enforced by constraint.
  Re-applying to the same job after a decline reuses the same application row. The earlier pass through
  the pipeline is in `events`.
- UQ `(id, job_id)` and UQ `(id, expert_id)`: redundant for uniqueness, they are the targets
  of composite FKs. A child row that repeats `job_id` or `expert_id` (`application_steps`,
  `assessment_attempts`, `contracts`, `project_assignments`) is forced to agree with the
  application it cites, so one expert's attempt, contract or assignment cannot be filed under
  another expert's application.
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

| Column                                              | Type              | Notes                                                                                                        |
| --------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------ |
| `expert_id`                                         | uuid              | FK `expert_profiles` **RESTRICT**.                                                                           |
| `assessment_id`, `assessment_version_id`            | uuid              | Composite FK `(assessment_version_id, assessment_id) → assessment_versions(id, assessment_id)` **RESTRICT**. |
| `application_step_id`, `application_id`             | uuid              | Both or neither (CK). Composite FK `(application_step_id, application_id) → application_steps(id, application_id)` and `(application_id, expert_id) → applications(id, expert_id)`, both **RESTRICT**. Null for project-level tests. Partial indexes. |
| `project_id`                                        | uuid              | FK `projects` **RESTRICT**. Set for project-level tests. Partial index.                                      |
| `attempt_number`                                    | smallint          | CK ≥ 1.                                                                                                      |
| `status`                                            | text              | CK in `in_progress`, `submitted`, `graded`, `expired`, `voided`.                                             |
| `started_at`, `due_at`, `submitted_at`, `graded_at` | timestamptz       |                                                                                                              |
| `auto_score`, `final_score`                         | numeric(5,2)      | CK 0–100. Machine grade and the grade after ops review.                                                      |
| `passed`                                            | boolean           | CK: `graded` requires `final_score`, `passed`, `graded_at`; `submitted`/`graded` require `submitted_at`.     |
| `responses`                                         | jsonb             | The expert's answers.                                                                                        |
| `grading`                                           | jsonb             | Per-question grading detail and model feedback.                                                              |
| `reviewed_by`, `reviewed_at`                        | uuid, timestamptz | FK `users` **RESTRICT**. Partial index.                                                                      |

- **The attempt limit is enforced by the database** (`assessment_attempts_enforce_rules`
  trigger). On insert it locks the expert's `expert_profiles` row (`FOR NO KEY UPDATE`, which
  does not block other inserts' foreign-key checks; a row lock rather than an advisory lock
  so that a bulk import cannot exhaust the server's lock table),
  counts that expert's attempts on the assessment that are not `voided`, and rejects the row
  with SQLSTATE `23514`, constraint name `assessment_attempts_max_attempts`, when the count
  has reached the version's `max_attempts`. Twenty concurrent inserts with a limit of 3 let
  exactly 3 through (tested). The limit spans versions on purpose: a new version of a quiz
  does not hand out fresh tries. `voided` is how ops gives a try back. The lock serialises
  writers at READ COMMITTED (the default); do not start attempts in a REPEATABLE READ
  transaction.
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
| `sent_at`, `expires_at`, `responded_at` | timestamptz      | CK: every status except `draft`/`withdrawn` requires `sent_at`; `accepted`/`declined` require `responded_at`. |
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
**RESTRICT**, indexed). UQ `(id, template_id)` is the target of the composite FK from
`contracts`. Immutable and undeletable once published (same trigger as assessment versions).

### `contracts`

One agreement sent to one expert.

| Column                              | Type        | Notes                                                                        |
| ----------------------------------- | ----------- | ---------------------------------------------------------------------------- |
| `expert_id`                         | uuid        | FK `expert_profiles` **RESTRICT**. Indexed with `status`.                    |
| `template_id`, `template_version_id` | uuid       | Composite FK `(template_version_id, template_id) → contract_template_versions(id, template_id)` **RESTRICT**. Indexed. The version must be published (trigger). |
| `application_id`                    | uuid        | Composite FK `(application_id, expert_id) → applications(id, expert_id)` **RESTRICT**: the application must be this expert's. Partial index. |
| `offer_id`                          | uuid        | FK `offers` **RESTRICT**. Context. Partial index.                            |
| `status`                            | text        | CK in `draft`, `sent`, `signed`, `declined`, `voided`.                       |
| `merge_data`                        | jsonb       | The values merged into the template.                                         |
| `esign_provider`, `esign_reference` | text        | CK both-or-neither. Partial UQ on the pair: webhook lookups and idempotency. |
| `sent_at`, `signed_at`, `voided_at` | timestamptz | CK `signed` requires `signed_at`; `voided` requires `voided_at`.             |
| `signer_name`, `signer_ip`          | text, inet  | Evidence of signature.                                                       |
| `signed_file_id`                    | uuid        | FK `files` **RESTRICT**. The signed PDF. Partial index.                      |
| `signed_sha256`                     | text        | Hash of the signed PDF; proves the stored file is the one signed.            |
| `void_reason`                       | text        |                                                                              |

- Partial UQ `(expert_id, template_id, coalesce(application_id, zero-uuid)) WHERE status IN
  ('draft', 'sent')`: one open contract per expert, template and application. A double
  click on "send contract" gets a unique violation instead of a second e-sign envelope.
  Signed and voided contracts are history and do not block the next one.
- **A signed contract is evidence and is frozen** (`contracts_freeze_signed` trigger): once
  signed, `expert_id`, `template_id`, `template_version_id`, `signed_at`, `signed_sha256`,
  `signed_file_id` and the e-sign reference cannot change, the only status left is `voided`,
  and the row cannot be deleted (`contracts_keep_signed`). `merge_data`, `signer_name` and
  `signer_ip` stay writable so an erasure request can be honoured.

**JSONB `merge_data`** (CK: a JSON object): the merge fields depend on the template (an MSA needs name and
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
| `application_id`             | uuid              | Composite FK `(application_id, expert_id) → applications(id, expert_id)` **RESTRICT**: must be this expert's application. Partial index. |
| `offer_id`                   | uuid              | FK `offers` **RESTRICT**. The accepted terms. Partial index.                                                                        |
| `status`                     | text              | CK in `active`, `completed`, `removed`.                                                                                             |
| `role_title`                 | text              |                                                                                                                                     |
| `assigned_by`, `assigned_at` | uuid, timestamptz | FK `users` **RESTRICT**. Indexed.                                                                                                   |
| `ended_at`                   | timestamptz       | CK: required unless `active`; not before `assigned_at`.                                                                             |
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
- **Payload rule: ids and non-personal facts only** (old status, new status, score, ids).
  Because rows are immutable, personal data written here could never be erased. Names and
  emails are joined in at read time. The database cannot read meaning, so this stays a
  code-review rule, but the 8 kB cap means nobody can park a CV, a transcript or an answer
  text in an event.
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

| Column | Type | Notes |
|---|---|---|
| `id` | uuid | PK. Also the job id that handlers de-duplicate on; it stays the same however often the row is sent. |
| `job_name` | text | `<entity>.<verb>`, same format CK as `events.type`. |
| `payload` | jsonb | CK: a JSON object, at most 8 kB as text. Same rule as `events.payload`: ids and non-personal facts only. |
| `request_id` | text | The API request or job that queued it. |
| `next_attempt_at` | timestamptz | When the row may next be claimed. A claim moves it 30 seconds ahead; that is the lease. |
| `lease_token` | uuid | New for each claim. Only its holder can mark the row sent or failed. |
| `attempts` | integer | CK ≥ 0. Counted when claimed, so crashes count too. |
| `last_error` | text | Error class and code only. Never a message: those can quote data. |
| `sent_at` | timestamptz | When the relay recorded that SQS accepted the send. |
| `completed_at` | timestamptz | When the handler finished or decided the work was obsolete. |
| `quarantined_at` | timestamptz | When the relay rejected an invalid or retired payload. |
| `available_at` | timestamptz | Original scheduled time for this send cycle, also used for the unsent-age alarm. |
| `created_at` | timestamptz | When the mutation first queued the job. |
| `mutation_key_hash`, `fingerprint` | text | Optional unique SHA-256 mutation key and digest of the job name, canonical payload and requested delay. |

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
sockets have no exchange deadline. A socket that starts closing has one second to
finish before it is destroyed. This also covers idle connections retiring at the end
of their lifetime and peer half-closes.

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

| Column | Type | Notes |
|---|---|---|
| `job_id`, `effect` | text | PK. `job_id` is text because a job sent without the outbox uses the queue's message id. `effect` is `<job>/<effect>`; one job can have several. |
| `processed_at` | timestamptz | Indexed for cleanup. |
| `fingerprint` | text | Canonical job name and payload digest on the reserved `@delivery` identity row. A different delivery under the same ID is rejected before its handler runs. |

### `job_dedupe_keys`

The queue adapter's short-lived `DedupeStore`. An unexpired claim only suppresses an
exact repeat. The relay uses the transactional outbox for mutation keys.

| Column | Type | Notes |
|---|---|---|
| `key_hash` | text | PK. SHA-256 of the key, CK 64 hex characters. Callers choose the key, so the key itself is not stored. |
| `expires_at` | timestamptz | An expired key can be claimed again. Indexed for cleanup. |
| `created_at` | timestamptz | When the key was first stored. |
| `token`, `fingerprint` | uuid, text | Per-claim token fences release. The digest covers the job name, payload, delay and explicit ID. |

### `rate_limits`

Sliding-window limits (sign-in, sign-up, upload requests) that hold across API processes.

| Column | Type | Notes |
|---|---|---|
| `key_hash` | text | PK. HMAC-SHA256, keyed with `SESSION_SECRET`, of the limit's name and subject. CK 64 hex characters. |
| `hits` | timestamptz[] | The allowed attempts inside the window. CK 1 to 1000 entries. |
| `expires_at` | timestamptz | When the newest hit leaves the window. Indexed for the cleanup. |

- Checking and counting are one `INSERT ... ON CONFLICT DO UPDATE ... WHERE`. Postgres locks
  the row, so requests that arrive together cannot get past the limit.
- An array instead of a counter, because a fixed window allows twice the limit around its
  edge. Blocked attempts do not grow the array. On conflict, one timestamp taken after
  acquiring the row lock supplies both the accepted hit and its expiry.
- The hash is keyed because emails and IPs are easy to guess from a plain hash.

### `fake_provider_states`

What the fake identity and e-sign providers remember, so that the API and the worker agree.
It stands in for the vendor's own database and is empty when real providers are configured.

| Column | Type | Notes |
|---|---|---|
| `ref` | text | PK. The provider reference. |
| `expert_id` | uuid | FK `expert_profiles` **CASCADE**. Indexed. The only person who may open the fake page. |
| `value` | jsonb | CK: a JSON object. Each fake adapter has its own shape and validates it on read. **Holds personal data** (signer, contract text). |

- `expert_id` is required, because both access and erasure depend on it. For e-sign it is the
  contract's expert, so the `contracts` row must be committed before the envelope is created.
- Answers only ever update a row, and only if it still holds what was read. The first answer
  wins, and a late one cannot bring back a row that erasure deleted.
- `CASCADE`: like `sessions`, it is worthless without its owner.
- Index `(created_at)`: the cleanup.

### `fake_pdf_artifacts`

Fake e-sign reserves a random key before starting a PUT. The reservation fence lasts 30
seconds. The signer stops waiting and aborts the SDK request after 10 seconds, including time
to reserve the key. One S3 request is issued without SDK retries. Sixteen active reservations
per envelope can hold places until the reservation expires. Promotion locks the exact live
reservation and removes it in the transaction that saves the first answer. Erasure detaches
remaining reservations and records unfiled signed keys in the same transaction.

The worker claims due keys in batches of eight, fences promotion and deletes without a
database transaction open. A crashed claim is due again after five minutes. The first
scheduled cleanup runs after the reservation window and a 30-second grace period. A
successful PUT response settles the only request. For a timed-out or ambiguous PUT, the
SDK can cancel the client and local socket, but S3 or a compatible endpoint can still
finish server-side. The worker keeps those key-only records and deletes again daily
after successful cleanup. These deletes address the current key on versioned storage.
Version-aware purging, including repeated delete markers, remains T5b work.

## Database functions and triggers

| Object                          | On                                                  | What it does                                                                                                    | Why in the database                                                           |
| ------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `normalize_email(text)`         | `users.email_normalized`                            | Lower-cases, drops `+tag`, and for `gmail.com`/`googlemail.com` drops dots and unifies the domain. `IMMUTABLE`. | Used by a generated column, so it cannot be skipped.                          |
| `set_updated_at()`              | every table with `updated_at`                       | `BEFORE UPDATE`: sets `updated_at = now()`.                                                                     | Same behaviour for ORM and raw SQL.                                           |
| `create_expert_profile()`       | `users`                                             | `AFTER INSERT WHEN role = 'expert'`: inserts the empty profile.                                                 | Guarantees the 1:1 invariant for every writer.                                |
| `tags_are_normalized(text[])`   | CHECKs on every `skills`/`domains` column           | True when every tag is lower-case, trimmed, not empty and unique. `IMMUTABLE`.                                  | GIN matching is exact; a mixed-case tag is a silent search miss.              |
| `forbid_events_change()`        | `events`                                            | `BEFORE UPDATE OR DELETE` (row) and `BEFORE TRUNCATE` (statement), both `ENABLE ALWAYS`: raises SQLSTATE `23001`. | Append-only must hold against any client, in any replication mode.          |
| `forbid_change_after_publish()` | `assessment_versions`, `contract_template_versions` | `BEFORE UPDATE OR DELETE`: raises SQLSTATE `23001` when `OLD.published_at` is set.                              | Graded attempts and signed contracts must keep pointing at unchanged content. |
| `enforce_attempt_rules()`       | `assessment_attempts`                               | `BEFORE INSERT OR UPDATE OF assessment_version_id`: the version must be published; on insert, the attempt limit (row lock on the expert profile + count). Raises `23514` with constraint name `assessment_attempts_published_version` or `assessment_attempts_max_attempts`. | The limit must hold under concurrency and for every writer. |
| `require_published_template_version()` | `contracts`                                  | `BEFORE INSERT OR UPDATE OF template_version_id`: raises `23514` (`contracts_published_template_version`) for a draft version. | A contract must be rendered from text that can no longer change. |
| `freeze_signed_contract()`, `forbid_signed_contract_delete()` | `contracts`           | `BEFORE UPDATE` / `BEFORE DELETE` on a signed contract: raises `23001` if evidence columns change, the status leaves `signed`/`voided`, or the row is deleted. | A signed contract is legal evidence. |
| `freeze_used_job_step()`        | `job_steps`                                         | `BEFORE UPDATE` when `kind` or `assessment_id` changes: raises `23001` if any `application_steps` row uses the step. | Passed steps must keep meaning what they meant.                           |
| `touch_status_changed_at()`     | `applications`, `application_steps`                 | `BEFORE UPDATE` when `status` changes and the writer left `status_changed_at` alone: sets it to `now()`.        | Every queue sorts by it; one forgetful writer would misorder all of them.     |

A table added later with an `updated_at` column must create its own trigger (the baseline
loop only covers tables that existed when it ran); a test fails until it does:

```sql
CREATE TRIGGER <table>_set_updated_at BEFORE UPDATE ON <table>
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
```

Changing `normalize_email` later means dropping and re-adding the generated column (a
rewrite of `users`); plan it as an off-peak migration.

## Deletion, erasure and retention

**Hard delete of a user** works only while the user has no history. `sessions`,
`notifications` and the `expert_profiles` row cascade. Anything else (an application, a
file, an event) blocks the delete with a foreign-key error. This is the documented rule
tested in `constraints.test.ts`.

**Erasure request (GDPR Art. 17 and similar).** History rows are kept; personal data is
removed. The procedure is code, not prose: `eraseExpertPersonalData(tx, expertId, options)`
in `packages/db/src/erasure.ts`, exported from `@aptura/db`. Its test seeds the database,
erases an expert and then searches **every column of every table** for the expert's name,
email and phone; it must find nothing. In one transaction the function:

1. `users`: `email` → `erased-<id>@erased.invalid`, `full_name` → `Erased user`,
   `password_hash` → an unusable value, `status` → `deactivated`, `anonymized_at` → now.
   (No `+` in the address: `normalize_email` drops a `+tag`, which would give every erased
   user the same `email_normalized` and flag them all as duplicates of each other.)
2. `expert_profiles`: nulls every personal column, `parsed_cv` and `embedding`, empties the
   tag arrays, sets `pool_status = 'blocked'` so the row never shows up for staffing.
3. `files` owned by the expert: sets `deleted_at`, nulls `original_filename` and `sha256`.
   It returns the storage keys; the caller deletes the S3 objects and sets `purged_at`.
4. `notes` on the expert: blanks `body`, sets `deleted_at`.
5. `contracts`: sets `merge_data` to `{}`, nulls `signer_name`, `signer_ip`, `void_reason`.
   **Signed contracts and their PDF are kept by default** (`keepSignedContracts: true`): a
   signed agreement is normally retained under a legal obligation, which is an exemption
   from erasure. Run the function again with `keepSignedContracts: false` when the
   retention period ends.
6. `assessment_attempts`: `responses` → `{}`, `grading` → null. Scores stay.
7. `identity_verifications`: nulls document type, country, failure reason and the result
   summary. It returns `(provider, provider_reference)` so the caller can ask the vendor to
   delete its copy; the reference itself stays (it is the unique key and the audit link).
8. `integrity_signals` that name the expert on either side: `evidence` → `{}`,
   `resolution_note` → null.
9. Free text about the person: `applications.decline_reason`, `offers.message`,
   `project_assignments.removal_note` and `role_title` → null.
10. `sessions`, `notifications`, `fake_provider_states`: deleted. The erasure transaction
    returns pending and signed PDF keys with no `files` row and retains key-only cleanup
    records for the worker. PDFs with a row follow step 3 and the legal hold in step 5.
11. `events`: untouched (ids only, which no longer resolve to a person), plus one new
    `user.erased` event so the erasure itself is on the record.

`outbox_messages`, `processed_jobs`, `job_dedupe_keys` and `rate_limits` need no step: they
hold ids, keyed or plain hashes and error codes, and each has a retention limit below. A job
that is still waiting when its expert is erased must finish without writing personal data;
`writeParsedProfile` shows how.

A feature team whose tables hold personal data erases it in the same transaction, right
after calling the function. Recordings and other large objects are `files` rows, so step 3
already covers them.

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
| `events`                                    | 7 years                                         | convert to yearly partitions before the first purge, then drop the oldest (see `events`) |
| Soft-deleted `files`                        | S3 object purged within 30 days of `deleted_at` | row stays as a tombstone                |
| `outbox_messages`                           | Completed and last sent more than 30 days ago | Delete completed rows. Keep unresolved and quarantined jobs for recovery. |
| `processed_jobs`                            | 30 days and until the job's outbox row is removed | Delete expired receipts after supported replay is over. |
| `job_dedupe_keys`, `rate_limits`            | until `expires_at`                              | delete                                  |
| `fake_provider_states`                      | 90 days for unreferenced state without a reserved or signed PDF key | Delete eligible rows. Erasure handles retained provider state and collects unfiled PDF keys. |

The last four rows and `sessions` are enforced today: the worker runs
`apps/api/src/core/cleanup.ts` when it starts and then every hour, in small batches.
The standard SQS queues retain messages for up to 14 days from the first send. Thirty days
of terminal retention covers an ambiguous send or repeat delivery. Unresolved jobs and their
receipts can outlive it.

## PII map

| Sensitivity | Where |
|---|---|
| **High** (identity, legal, credentials) | `users.password_hash`, `sessions.token_hash`, the S3 objects behind `files` of kind `identity_document` / `contract` / `cv` / `video`, `contracts.merge_data`, `contracts.signer_name`, `contracts.signer_ip`, `contracts.esign_reference`, `identity_verifications.*` (including `provider_reference`, the key to the vendor's copy of the document) |
| **Medium** (contact, professional, opinions about a person) | `users.email`, `users.email_normalized`, `users.full_name`, `expert_profiles.legal_name`, `phone`, `phone_normalized`, `country_code`, `timezone`, `linkedin_url`, `headline`, `summary`, `parsed_cv`, `hourly_rate_minor`, `embedding` (derived from the CV), `files.original_filename`, `files.sha256` (fingerprint of a personal document), `sessions.ip`, `sessions.user_agent`, `notes.body`, `assessment_attempts.responses`, `assessment_attempts.grading`, `applications.decline_reason`, `offers.message`, `project_assignments.removal_note`, `integrity_signals.evidence`, `integrity_signals.resolution_note`, `notifications.title/body/data`, `fake_provider_states.value` |
| **Pseudonymous** (an id that points at a person until erasure) | every `expert_id`, `*_user_id`, `*_by` column, `files.storage_key` (contains the expert id), `events.subject_id`, ids inside `events.payload` and `outbox_messages.payload`, `rate_limits.key_hash` (keyed hash of an email and network; gone after the window) |
| **None by rule** | any other content of `events.payload` and `outbox_messages.payload` (both capped at 8 kB). `recordEvent` and `enqueueInTx` only accept registered payloads made of ids, enums, numbers, booleans and dates. |

Every column in the first two rows is cleared by `eraseExpertPersonalData`, and the test
described above fails if one is missed for seeded data.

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

| Query the product needs | Plan observed | Time |
|---|---|---|
| Expert record timeline, `ORDER BY occurred_at DESC, id DESC LIMIT 50` (busiest expert) | Index Scan on `events_expert_timeline_idx`, no sort | 4.1 ms first page, 0.14 ms next page by keyset |
| Applicants of the largest job, one status, oldest first | Index Scan on `applications_job_pipeline_idx`, no sort | 0.07 ms |
| Who is stuck: oldest `available` steps with the step kind | Index Scan on `application_steps_waiting_idx`, nested loop to `job_steps` | 0.30 ms |
| Ops review queue | Index Scan on `application_steps_review_queue_idx` | 0.07 ms |
| Pool search: 2 skills + 2 domains + passed assessment with score ≥ 80 + worked on a project | `BitmapAnd` of both GIN indexes, hash semi join to `project_assignments_project_status_idx`, index probe of `expert_step_results_expert_step_unique` | 4.6 ms |
| Pool search: skills + domains only, with names | `BitmapAnd` of both GIN indexes, PK lookups on `users` | 2.1 ms |
| Past score alone, `score >= 90 ORDER BY score DESC LIMIT 50` | Index Scan on `expert_step_results_assessment_score_idx`, no sort | 0.07 ms |
| Past project alone (4,859 experts) | Bitmap scan on `project_assignments_project_status_idx` | 0.33 ms |
| Name search, selective term (`ILIKE '%eiko1 nakamura2%'`) | Bitmap scan on `users_full_name_trgm_idx` | 4.1 ms |
| Name search, common term with `LIMIT 50` | Seq Scan that stops after 50 matches (the planner is right: matches are everywhere) | 0.6 ms |
| Vector top-20 where `pool_status = 'active'` (94% of rows) | Index Scan on `expert_profiles_embedding_hnsw_idx`, filter | 3.7 ms |
| Vector top-20 where `pool_status = 'paused'` (5% of rows), `hnsw.iterative_scan = relaxed_order` | same index, 432 rows filtered out, 20 returned | 29 ms |
| Duplicate account by `email_normalized` / `phone_normalized` | Index Scan on `users_email_normalized_idx` / `expert_profiles_phone_normalized_idx` | 0.02 ms each |
| Carry-over: an expert's passed, unexpired results | Index Scan on `expert_step_results_expert_step_unique` | 0.01 ms |
| Attempt count for the limit | Index Scan on `assessment_attempts_number_unique` | 0.02 ms |
| Unread notifications, newest 20 / unread count | Index Scan / Index Only Scan on `notifications_unread_idx`, no sort, no heap fetch for the count | 0.02 ms / 0.01 ms |
| History of one subject | Index Only Scan on `events_subject_idx` | 0.8 ms |

Sizes at that volume, because they drive instance sizing:

| Object | Size |
|---|---|
| `expert_profiles_embedding_hnsw_idx` | **1,563 MB** (7.8 kB per expert) |
| `expert_profiles` with TOAST (vectors, parsed CVs) and indexes | 2,955 MB |
| `events` heap / with indexes | 391 MB / 809 MB (about 400 bytes per event all in) |
| `events_occurred_at_brin_idx` | 32 kB |
| `application_steps` heap / its three unique indexes | 216 MB / 209 MB |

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
  `eraseExpertPersonalData` (see [Deletion, erasure and retention](#deletion-erasure-and-retention)).
- **Constraint errors to map to API errors**: `23505` on `applications_expert_job_unique`
  (already applied), `assessment_attempts_one_open_idx` (attempt already open),
  `contracts_one_open_idx` (contract already out), `project_assignments_one_active_idx`
  (already staffed); `23514` with constraint `assessment_attempts_max_attempts` (no attempts
  left); `23001` for anything frozen (events, published versions, signed contracts, used
  job steps).

## Migrations

- Generated by `drizzle-kit generate` from the schema files, timestamp-prefixed. Three files
  make up the baseline: extensions and functions (hand-written), tables (generated),
  triggers and rules (hand-written). They only create objects on empty tables, so nothing
  in them holds a lock that matters.
- Applied by `pnpm db:migrate`, which calls `runMigrations` in `packages/db/src/migrate.ts`.
  It reads the same folder and keeps the same bookkeeping table
  (`drizzle.__drizzle_migrations`) as Drizzle's own migrator, and replaces it because that
  one is not safe on a live database shared by several teams:

  | | Drizzle's migrator | `runMigrations` |
  |---|---|---|
  | Transactions | one for the whole run | one per file |
  | `CREATE INDEX CONCURRENTLY` | impossible (always in a transaction) | put `-- aptura:no-transaction` in the file |
  | `lock_timeout` | whatever the file sets | `5s` for every file, set by the runner |
  | Two deploys at once | both run the DDL | serialised by an advisory lock |
  | A migration merged late with an older timestamp | silently skipped | applied |
  | An applied file edited afterwards | not noticed | error |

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
    the whole build. If a concurrent build fails it leaves an `INVALID` index: drop it and
    run the migration again.
  - New constraint: `ADD CONSTRAINT ... NOT VALID`, then `VALIDATE CONSTRAINT` in a second
    statement. drizzle-kit emits a plain `ADD CONSTRAINT`; edit it.
  - New value in a value list (a `text` + `CHECK` column): `DROP CONSTRAINT`, then
    `ADD CONSTRAINT ... NOT VALID`, then `VALIDATE`, in one file. No table rewrite; the
    exclusive lock is held for milliseconds. Removing a value is the same, after a backfill.
  - New `NOT NULL` column: add nullable, backfill in batches, add a `CHECK (col IS NOT NULL)
    NOT VALID`, validate, then `SET NOT NULL` (Postgres uses the check to skip the scan).
  - Never edit an applied migration; the runner refuses to continue.

### Running migrations on AWS

Run migrations once per deployment in a dedicated task before the services roll out.
The API image contains the migration runner (`node migrate.js`). Serialize migration and
rollout together per environment. Until the separate database roles task lands, the API,
worker and migration task share the master-derived credentials and retain owner authority.

1. Before the first deployment only: run the three `CREATE EXTENSION` statements (above).
2. Push both images with the new tag.
3. Copy the current `api` task definition into a separate family (`aptura-<stage>-migrate`),
   change only the image to the new tag, and register it. A one-off task cannot override its
   image, and reusing the `api` family would create a revision that CDK does not know about.
4. Run it once (`aws ecs run-task`) in the private subnets with the API's security group and
   the command `["node", "migrate.js"]`. Wait for it to stop.
5. **Continue only if the container's exit code is 0.** If it is not, stop here: the old version is
   still running. Files that were already applied stay applied; the one that failed is rolled
   back, unless it is marked `aptura:no-transaction`. The logs show the SQLSTATE.
6. Deploy the services stack with the new `imageTag`.

For the first release, register the one-off migration task from the synthesized API task
definition with its own family, run it successfully, and then roll out the services. The API
must verify the database schema before listening. Each of its three startup probes can
wait up to ten seconds, giving a silent database exchange time to retire before the next
attempt. The running service answers `/readyz` within two seconds. ALB and ECS use
`/healthz` for liveness. A nonessential sampler checks DB-only `/readyz` and emits a separate CloudWatch signal. API
servers stay up during a shared database outage. Requests that require the database return
503. Queue status is reported separately. The circuit breaker rolls back a failed rollout.
Design migrations to remain compatible with the previous code, since rollback only replaces
the tasks. The migration advisory lock serializes DDL, while the deployment pipeline must
serialize rollouts.

Sign-up deliberately reports `email_taken` under the existing limits. This reveals
whether the address already has an account. Email verification is needed to remove that
disclosure. Sign-in must give the same response for an unknown account and a wrong password.

Every AWS stage runs with `NODE_ENV=production`. Set the CDK context `identityProvider`
and `esignProvider` to the registered real adapters for that stage. The synth defaults are
`unconfigured`, so credential-free synth remains available. The AWS service cannot run
until both real adapters are registered and their stage-specific credentials are wired.
Selecting `fake` fails production API and worker startup. The migration task does
not construct onboarding adapters.

The API uses a one-result S3 list under the exact upload key only when a HEAD returns an
ambiguous 403. Its task role limits listing to `cv/`, `document/` and `video/` prefixes and
`s3:max-keys = 1`.

WAF metrics are enabled with request sampling disabled. The uploads bucket omits access
logs, which can contain presigned URLs. PostgreSQL exports operational logs with routine
SQL errors, statements and bind values suppressed. Performance Insights query capture
is disabled. VPC reject flow logs contain network metadata. Check these sinks with synthetic
markers before a hosted rollout.

Still to do in `infra`: a dedicated migration task definition that connects as `aptura_owner`
(see [Roles and grants](#roles-and-grants)). Until then the task uses the same database user as
the app.

## Roles and grants

The schema does not create roles (they are cluster-wide and belong to the infrastructure
code), but its guarantees assume this split. Until it exists, the application is the table
owner and could switch its own guard rails off with DDL.

| Role | Used by | Rights |
|---|---|---|
| `aptura_owner` | `pnpm db:migrate` in the deploy pipeline only | owns every object; member of `rds_superuser` only for the one-off `CREATE EXTENSION` |
| `aptura_app` | API and workers | `SELECT, INSERT, UPDATE, DELETE` on tables, no DDL, and on `events` only `SELECT, INSERT` |
| `aptura_readonly` | analysts, support tooling | `SELECT`; consider column grants that leave out the **High** columns in the PII map |

```sql
-- run once as aptura_owner, after the first migration
GRANT USAGE ON SCHEMA public TO aptura_app, aptura_readonly;
GRANT USAGE ON SCHEMA drizzle TO aptura_app;
GRANT SELECT ON drizzle.__drizzle_migrations TO aptura_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO aptura_app;
REVOKE UPDATE, DELETE, TRUNCATE ON events FROM aptura_app;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO aptura_readonly;
ALTER DEFAULT PRIVILEGES FOR ROLE aptura_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aptura_app;
ALTER DEFAULT PRIVILEGES FOR ROLE aptura_owner IN SCHEMA public
  GRANT SELECT ON TABLES TO aptura_readonly;
```

With the proposed role split the append-only guarantee has two independent layers (no privilege, and
`ENABLE ALWAYS` triggers), and removing either takes owner DDL, which only the deploy
pipeline can run and which shows up in the migration history.

## Invariants the database does not enforce

Stated so nobody assumes otherwise. Each is cheap to check in the app and expensive or
rigid to express in SQL.

| Invariant | Where it is enforced |
|---|---|
| Application status transitions | `@aptura/domain` `canTransition` |
| Steps unlock in order | `@aptura/domain` `resolveSteps` |
| An attempt's assessment is the one its application step asks for | assessment runner (step, application and expert are tied by FKs; the assessment is not) |
| Retake cooldown (`retake_cooldown_hours`) | assessment runner |
| `events.payload` holds no personal data | Owner-reviewed static vocabularies and field meanings, registered writer checks and a size CHECK. UUID syntax alone says nothing about provenance. Existing seed shapes require explicit reader handling. |
| `staffed` application ⇔ an `active` assignment exists | staffing service, in one transaction |
| `headcount_target` is not exceeded | staffing service; it is a target, not a cap |
| An offer's `project_id` is the project of the application's job | offer service |
| An integrity signal for a pair is stored once, not once per direction | detector: insert with the newer account as `expert_id` |

Enforced by the database since the review, and no longer on this list: the attempt limit, a
step belonging to its application's job, tags being lower-case and trimmed.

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

## Review decisions

An independent review of the first version of this model (2026-12-01) confirmed the defects
below by running them against Postgres, and fixed them in the baseline migrations (nothing
was deployed, so the three baseline files were rewritten instead of stacking corrections).
Each fix has a test in `packages/db/src/hardening.test.ts`, `erasure.test.ts` or
`migrate.test.ts`.

**Changed**

| What was wrong | What it is now |
|---|---|
| `events` could be deleted from with `SET session_replication_role = replica` | Both triggers are `ENABLE ALWAYS`; roles and grants documented |
| Events of one transaction share `occurred_at`; paging on it alone skips rows | Timeline and subject indexes end in `id DESC`; keyset on `(occurred_at, id)` |
| A published assessment or template version could be deleted and re-created with other content | `DELETE` of a published version is refused |
| An attempt or contract could point at a draft version, which is still editable | Triggers require a published version |
| A signed contract could be repointed, re-dated, re-hashed or deleted | Evidence columns frozen once signed; delete refused |
| A job step could be switched to another assessment after experts had passed it | `kind` and `assessment_id` frozen once an application uses the step |
| `max_attempts` was only a convention; any writer could exceed it | Enforced by trigger under a row lock; 20 racing inserts with a limit of 3 let 3 through |
| Nothing stopped two open contracts for the same expert, template and application | Partial unique index |
| An application step could belong to another job; an attempt, contract or assignment could cite another expert's application | Composite foreign keys |
| `Python` and `python` were different tags, so search silently missed rows | `tags_are_normalized` CHECK on all six tag columns |
| `status_changed_at` depended on every writer remembering it; steps had no such clock, so "stuck since when" had no answer | Trigger on both tables; `application_steps.status_changed_at` and a partial index for the stuck query |
| Erasure was prose, and wrong in three places: `erased+<id>@` made every erased user a duplicate of every other, `merge_data = NULL` violates `NOT NULL`, and attempt answers, integrity evidence and free-text reasons were not covered | `eraseExpertPersonalData`, tested by searching every column of every table |
| Migrations ran in one transaction, so `CREATE INDEX CONCURRENTLY` had no supported path; two deploys could run DDL at once; a migration merged late with an older timestamp was silently skipped | `runMigrations` (see [Migrations](#migrations)) |
| Tables added later with `updated_at` silently got no trigger; nothing detected schema files and migrations drifting apart | Catalog tests that cover every table in `public` |
| `(type, occurred_at)` B-tree on `events` served no product query | Dropped; BRIN on `occurred_at` (32 kB at 2M rows) for time-range scans |
| Smaller gaps | CHECKs: `withdrawn`/`declined` applications, `sent`/answered offers, `voided` contracts and submitted attempts need their timestamp; `carried_over` implies passed; an assignment cannot end before it starts; event payload is an object of at most 8 kB; pgvector must be 0.8.0 or newer |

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


## Task 5b delivery handoff

Module registries validate and bind job handlers to their owners. The relay validates saved
envelopes before transport. Modules still need their schema export slots and scheduler
contracts. Keep every new event definition with its subject and ownership check. Review the
meaning of IDs, enum labels, dates and numeric fields before registering them.

Switch writers to `pipeline.reconcile_attempt` and use current saved attempts. Deploy
compatible workers before enabling that producer. This foundation has no deployed legacy
step backlog. Use the outbox recovery command for saved jobs once the platform is deployed.
T5b still owns the immutable final CV copy, byte validation, abandoned upload cleanup and
durable external deletion. Confirmation currently checks metadata, size and existence.
An unexpired presigned PUT can replace or recreate the staging object. Version-aware S3
deletion remains part of the agreed storage work. For each file view, the API authorizes
and charges the per-person and per-file limits, signs outside the transaction, then locks
and rechecks the file and commits `file.viewed`
with `{ fileId, purpose }` and its notification job before returning the URL. This
records link issuance for both experts and ops. A link issued before later erasure
is usable while its 60-second signature remains valid and the object is available.
The generic ops file route uses `document_review` for opening a file as a document.
The expert's own-file route uses `self_service`. The reader normalizes historical kind-based
payloads using the recorded actor role.
