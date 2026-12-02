# Talent intelligence implementation plan (Strand 2)

**Build gate.** Begin only after this plan is reviewed, the whole foundation is ready, and the
orchestrator sends a separate build authorization. This includes work that can run offline.
[Design](../specs/2026-11-30-talent-intelligence-design.md) sections are referenced as §N.
Use approved `strand-contracts.md`, with Emmanuel’s pay decision in rulings §11 first. Consume
the linked shared exports and substitutes. The orchestrator owns shared composition and migrations
integration, branch operations and service runs.

**Stage A** delivers real PDF, DOCX and text from upload through exact evidence and explained
ranking, project rules, credential review and S1 assignment. Pay per hour/task/case is part of A.
**Stage B** adds corrections, CV analysis per job, talent pool search and invitations/group staffing.
A11 runs Talent's focused checks with the real bindings alongside the orchestrator's merged
browser gate. Stage B can start after A8 while A11 awaits the merge.

## Current order

**Updated on 1 December. If anything below differs, follow this section** and the design's
[current scope](../specs/2026-11-30-talent-intelligence-design.md#current-scope). Older tasks are
kept as a record. Tasks for the five cuts aren't part of this version: CV credentials, CV difference
alerts, manual CV retry, rule preview, and text and related-term search.

1. **Set 1:** shared reader, picker and event; ranking and rules; demo terms; pages; schema tests.
   - Remove each filter, event and rule check once, each in its own new copy. Record which test fails.
   - Full erasure is postponed (task A6a), but **required before real people's data is used**. Don't
     build or register the hook. Its tests, `erase.db.test.ts` and `picker-erasure.db.test.ts` in
     `profiles/`, are kept but not committed or handed over. Nothing that saves private Talent data
     can merge until the orchestrator's shared refusal in `eraseExpert` is on `main`. All guard tests
     and the checks that hide erased experts stay.
   - No Talent table can reach `main` until the schema tests pass and a new Opus reviewer approves the
     final migrations. `talent-review-order.test.ts` fails until the `credential_reviews.created_at`
     default changes from `now()` to `clock_timestamp()`. The migration upgrade tests need the final
     migration order.
   - The exact files handed over must pass a type check and build by themselves. CI and an Opus
     reviewer must check that exact version.
2. **Pool search**, with no migration or shared changes.
3. **Set 2:** private suggestions, PDF, then DOCX, then intake. Run the old-parser tests before any
   new parser edits.

These files stay out of Set 1: `matching.test.ts`, `reviews.ts`, `fact-hash.ts`, `claims.ts` and its
tests, `cv-router.ts`, `profiles/service.ts`, `read-profile.ts`, and everything in `talent/parse/`.
Moved tests are listed at handover.

## Checks and paths

- API paths below start at `apps/api/src/modules/`. Expert and ops Talent UI paths start at
  `apps/expert/src/strands/talent/` and `apps/ops/src/strands/talent/`. Follow the landed T6b
  names. Each Talent-owned new page has a same-basename `.route.ts` and `.page.tsx` and
  uses `definePage` with a `$param` path. Fill existing page views and contribute
  `*.slot.tsx` to Pipeline pages through `PageSlot`. Keep shared route registration in T6b.
  Other paths are repo-relative. All files listed under a task are its edit scope. The
  orchestrator integrates shared files, including
  `apps/api/src/{seams,registry,router,job-handlers}.ts`, DB schema exports and the migration
  journal. No worker edits another module's internals.
- **Offline** applies to all implementation workers. **Code-only** tasks have no DB or network
  calls in the feature they build. Start with the listed failing tests. Run pure tests using
  `pnpm exec vitest run --config apps/api/src/modules/profiles/vitest.offline.config.ts <listed unit paths>`
  after A0, and `pnpm typecheck`, `pnpm exec eslint <changed TS/TSX paths>`,
  `pnpm exec prettier --check <changed paths>`, and `git diff --check`. Use installed
  `node_modules/.bin` binaries if pnpm fails. The isolated Vitest config uses `envDir: false`, reaches only the selected unit files
  and never runs service setup. Write service tests first and mark them
  **Not run** in offline reports. No installs, Docker, databases, browser, AWS or credentials
  for build workers. Do not commit or change branches.
- For orchestrator checks, **DB/API** means
  `pnpm --filter @aptura/api exec vitest run <listed paths relative to apps/api>` for API tests
  and `pnpm --filter @aptura/db exec vitest run <listed paths relative to packages/db>` for DB
  tests. Use the package Vitest configs with isolated test Postgres (including pgvector),
  storage and queue where relevant. **Browser**
  means `pnpm exec playwright test -c e2e/playwright.config.ts <listed spec>` in the T7 environment.
  Use `pnpm dev:up`, `pnpm db:reset` and `pnpm dev` in isolated local service configuration.
  Seed and use only synthetic accounts. Never load the shared development database or queue.
- Integration races use independent connections or injected barriers around claim/finish, signing
  and worker deliveries. Wait for a lock or explicit signal, then release the other operation.
  For expiry use deterministic fixture deadlines or a controlled database time seam. Assert
  unchanged rows, event counts and outbox counts where an operation refuses or replays.
- Use strict input and output schemas, fixed error reasons, configured environment via
  `@aptura/config` and §5 lock order. Never log user content. A failure of a shared prerequisite
  goes to the orchestrator with evidence. No substitute local contracts or bypasses.

## Stage A dependencies and parallel work

| Task                           | Exact prerequisites                                                                                                                       | Independent work with disjoint files                |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| A0 Platform check              | Review, complete foundation T2/T5/T5b/T6b/T7, separate build authorization                                                                | None                                                |
| A1 Local contracts             | A0                                                                                                                                        | A2, A4a                                             |
| A2 Storage                     | A0, final T2 file-owner key, T5b schema exports                                                                                           | A1, A3, A4a; finalize migrations serially           |
| A3 Extraction                  | A0, A1, orchestrator installs, bounded BlobStore, Linux hard-limit runtime for production test                                            | A2, A4a, A4b once its normal fixtures are available |
| A4a Evaluation corpus          | A0                                                                                                                                        | A1–A3                                               |
| A4b Parser                     | A1, A4a normal split                                                                                                                      | A3, A5a, A6a                                        |
| A5a Legacy migration and merge | A1, A2                                                                                                                                    | A4b, A6a, A7a; shared migration integration serial  |
| A6a Erasure                    | A1, A2, shared T2/T5b erasure                                                                                                             | A4b, A5a, A7a                                       |
| A5 Worker and intake           | A2, A3, A4b, A5a, A6a, shared attachment/ledger, CV read and job hooks                                                                    | A7a                                                 |
| A6 Read access and profile UI  | A5, A6a, exact CV projection, bounded final files, error/view registry, T6b                                                               | A7                                                  |
| A7a Score and eligibility      | A1 and shared result types                                                                                                                | A2–A6a where their prerequisites hold; A5           |
| A7 Ranking reads/UI            | A5, A7a, shared result SQL and V1–V12, foundation `project_assignment_terms` SQL substitute, T6b                                          | A6                                                  |
| A9 Rules and reviews           | A6, A7, shared errors and user locks                                                                                                      | A8a                                                 |
| A10 Assign                     | A9, shared staffing binding, label map and pay, T6b                                                                                       | A8a                                                 |
| A8a Reset data                 | A5, A6, final-file and demo hooks                                                                                                         | A7, A9, A10                                         |
| A8 Standalone A gate           | A6, A7, A8a, A9, A10, runtime A3, T7, shared attachment and Profile slot, exact CV, result SQL, assignment terms and staffing substitutes | None                                                |
| A11 Merged A gate              | A8 and all three merged strands with real bindings                                                                                        | Stage B after A8                                    |

### Order changed on 1 Dec: the picker journey first

**This order replaces the table above where they differ.** Nothing is cut, and the CV journey is
still part of Stage A. If it isn't ready and fully checked, it stays out of `main`.

1. **Picker journey.** An expert adds skills, ops save a rule, and the ranking explains the match.
   It doesn't need intake, so it must be called matching on **skills experts add**, not CV
   matching. It needs the frozen parser, saved-fact checks, erasure hook, reviewed migrations,
   ranking limit, pages and a browser test. The API, pages and hook go in together. Rule editing
   stays in. Rule preview stays hidden until it works, and comes after this journey.
2. **CV journey.** Extraction, demo CVs, intake, recovery, claim confirmation and the full test.

In the picker journey, pages say that CV reading isn't available yet. They don't say "reading",
offer a retry or promise that a CV will fill in the profile. CV upload still works. Unknown hours
stay unknown, and "needs checking" is explained. Nothing in this set can create a parse row, parse
job or parser file. If that changes, stop and ask.

**Saved facts (A4c, A6, A9).** Move `cvFacts` to `talent/cv-facts.ts` and add one `currentFact`
check. Its checked facts are a required input. Keep a CV fact only if it comes from the current
ready parse, has at least one quote, and the value, start, end, text and context of every quote
match today's reading. Use today's strength, which can cancel an old review.

- If a CV headline or year is refused, a core column can't bring it back. If a headline's saved
  row is invalid, hide it. An unknown headline stays only if there's no row, or a valid row has
  a different value. Expert-entered facts keep their rules.
- **Found by reading the code, not reproduced:** the held merge can turn a `parsed_cv` credential
  with no matching fact into an unknown one. Intake needs a test that fails first, and a fix.
- Give the held queue code and the claims API different file names. Intake must stop old
  suggestions from reporting facts we no longer accept.

**Review locks (A9).** Take each lock once: the expert `FOR UPDATE` and the ops actor `FOR SHARE`, in
ID order. Then take the profile, `talent_profiles`, the current ready parse (if there is one) and
the credentials field, all `FOR SHARE`. A CV credential must come from that locked parse, and its
review saves that parse's ID. An expert-entered credential doesn't need a CV, and its review saves
a null parse ID. Recheck the fact and deadline before saving the review and its event together.
Add the order to `docs/data-model.md` in the same commit, and test the waits on real Postgres.

**Ranking (A7).** Use only the credentials the project requires. Check every current CV that has one,
whatever its review or other checks say, and the CVs for the people on the page. Load 5 CVs from
Postgres at a time and check the deadline before each one and again before returning. Count all
the CVs first, each once. Above a limit chosen from measurements, refuse the whole request. There's
no cache and no partial ranking. The digest includes checked credentials, saved headline and claim
values and sources, `cv_file_id`, the current parse ID and its `updated_at`, but not unused
quotes. Replica mode can skip the trigger that sets `updated_at`.

### A0 · Platform, packages and test setup (orchestrator)

**Files.** Package installs change `apps/api/package.json` and `pnpm-lock.yaml`. A0 also creates
`profiles/vitest.offline.config.ts`. The platform owner handles `apps/worker/Dockerfile` and runtime configuration (design §15).
Use T7's `e2e/playwright.config.ts` and the landed T6b page pairs and slots. At handoff T5b
provides the standalone CV upload/attachment binding in the Pipeline Profile slot for A8.
The real Pipeline control takes over that slot at S1 A10.

**Contracts and work.** Confirm the linked CV, staffing, result SQL, recovery, reset, erasure,
error and file contracts from the final foundation. Confirm that T5b's standalone staffing
fixture exposes `project_assignment_terms` with the A1S row shape and that
the shared SQL suite covers V1–V12. T5b owns the shared attempt quota migration under
contracts item 11, and S3 owns Start and grant-action coverage. Talent consumes saved
current results. Verify the [final T2 lock guide](../../data-model.md#lock-order) and its
user-lock modes. Use Node 22 or newer as supported by the pins. Before parser workers start, verify and install:

```sh
pnpm --filter @aptura/api add --save-exact unpdf@1.9.1 mammoth@1.13.0 fflate@0.8.3
pnpm --filter @aptura/api add -D --save-exact pdf-lib@1.17.1
pnpm install --frozen-lockfile
```

Install T7's pinned Playwright tooling/browser before browser tasks. Extraction runs as a child
process in the worker container, with no added privileges (§5). It can still reach the
network, so list that as a remaining risk.
**First check:** verify each binding and run the foundation smoke with real saved attempts.
Don't turn on CV reading in production until the Linux checks in §15 pass. **Offline:** review exported files; no
install or service execution. **Orchestrator:** commands above, `pnpm test`, `pnpm build`,
`pnpm exec playwright install chromium` and `pnpm test:e2e` for the foundation smoke.

### A1 · Local types, taxonomy and registrations (code-only)

**Files.** `profiles/{public,events}.ts`,
`profiles/taxonomy/{data,index,index.test}.ts`, `profiles/parse/{types,types.test}.ts`,
`profiles/events.test.ts`.
**Interfaces/work.** Export §5 evidence/profile and extraction coverage types, per-item
`FactSource` and `SourcedTag`, `canonicalTag`, `credit`, `expandTag`, `findTerms` and
`TAXONOMY_VERSION`. Implement strict event specs from §11 using the real registry types.
**Red tests.** Financial modeling alias, narrower 1/broader 0.5/related 0.5, credential related
0, unknown terms refused as rules (and unknown saved credential rules stopping ranking), Java versus JavaScript, one-letter term boundaries, no cycles or duplicate
aliases. Test incorrect evidence offsets/shapes and extra keys, free text, bad enum and negative
count in event payloads. `cv.viewed` is absent. **Offline:** all three unit files via the A0 offline config. **Orchestrator:** A6/A9 exercise these
registrations through the real writer.

### A2 · Parse, field and rule schema

**Files.** `packages/db/src/schema/talent.ts`, `packages/db/src/talent.test.ts`, generated
migration for A talent tables under `packages/db/migrations/`.
**Interfaces/work.** Create §10 Stage A tables, indexes and checks. Use the final T2
`files_id_owner_unique` composite key. Provide generated update timestamp triggers where needed.
**Red tests.** Wrong-owner raw insert, duplicate file/order, invalid attempts or third retry,
incomplete claim, invalid state/data combinations, CV origin without a parse, two open suggestions,
history-preserving delete policies, allowed historical orders and cross-owner writes.
**Offline:** TS/lint/format and review migration intent.
**Orchestrator:** `pnpm db:generate`, review generated SQL/snapshot/journal, run
`pnpm db:migrate` on both a fresh empty DB and an existing T2 DB before
`pnpm --filter @aptura/db test` on each.

### A3 · Extraction and runtime boundary (code-only implementation)

**Files.** `profiles/extract/{index,normalize,run-process}.ts`, `profiles/extract/{extract-process,docx-archive}.mjs`,
`profiles/extract/{index,run-process}.test.ts`, `profiles/extract/built-worker.integration.test.ts`.
The orchestrator owns packaging changes in `apps/worker/build.mjs` and `apps/worker/Dockerfile`.
**Interfaces/work.** `extractText({ bytes, contentType, signal })` returns `{ ok: true, text, coverage, truncated }` or `{ ok: false, code }`
with the fixed §4 failure codes. `runProcess` allows one extraction per worker process, checks
its deadline and memory, and reaps the child. Waiting jobs don't use up an attempt or the 45
seconds. Bounded BlobStore reads are wired in A5. Preserve trustworthy document blocks
and evidence offsets as in §5. Cap the checked decoded file, stdout, actual archive
expansion, decoded PDF streams, XML size and text **before** memory can grow a lot. Mark
the result as incomplete if text could be missing or hidden, or its order is unclear.
**Red tests.** Real PDF/DOCX/text, strict encodings, idempotent normalization, encrypted/corrupt
files, mismatched signature, 31 pages, 1,001 ZIP entries, traversal and forged size above 25 MB.
A mixed PDF with one scanned page stays partial even if other pages have ample text. Hidden or
indeterminate spans supply zero facts. Hold a child before input, cancel, then assert it was
reaped and the next job can run. Start two jobs at once, and check that only one extraction runs
and the other keeps its place and attempts. Test that code in a PDF can't run and that the
image limit works. In the built worker on Linux, run a tight loop, too much output and a
sudden memory spike. The worker must survive or restart safely, its attempts must stay
limited, and the next PDF, DOCX and text files must work. Don't claim that extraction has no
network or file access.
**Offline:** normalization, archive, runner protocol and fixtures with a controlled test child. The memory spike,
worker size and Node 22 image checks are done on Linux.
**Orchestrator:** `pnpm --filter @aptura/worker run build` and DB/API command for
`apps/api/src/modules/profiles/extract/built-worker.integration.test.ts` on Linux.

### A4a · Evaluation set and metrics (code-only)

**Files.** `profiles/eval/{labels,projects,searches,metrics,metrics.test,report}.ts`,
`profiles/eval/cvs/{finance-01,finance-02,finance-03,finance-04,health-01,health-02,health-03,health-04,legal-01,legal-02,legal-03,legal-04}.ts`.
**Interfaces/work.** Fixture builders produce synthetic PDF/DOCX/text and expected evidence. An
independent reviewer creates and seals four fixture modules, one project and three searches
before parser tuning. Only release eight CVs and the corresponding normal labels to A4b, with
the holdout remaining inaccessible to the parser author until B6.
**Red tests.** Hand-calculate precision, recall, reciprocal rank and NDCG, including empty and
tied lists. Cover every §12 evaluation target and attack in the corpus.
**Offline:** run metrics and validate normal fixtures. **Orchestrator:** retain the frozen
holdout snapshot and verify split integrity before tuning.

### A4b · Parser and evidence rules (code-only)

**Changed on 1 Dec.** The design's "Rules parser (`rules-v2`)" section replaces the first plan.
**Files.** `apps/api/src/talent/parse/` (`rules`, `read`, `lists`, `entries`, `held`, `titles`,
`evidence`, `screen` and their tests), plus `talent/claimable.ts`, `claims.ts` and
`read-profile.ts`.
**Interfaces/work.** `parseWithRules(text, asOf)`, `readText(text, asOf)`,
`checkEvidence(text, parsed, today)`, `hasInstructionLikeText` and `PARSER_VERSION`. For a saved
CV, always pass `checkEvidence` a `readText` result that used the CV's acceptance time. Every fact
from a CV is unscored. Use `mergeClaims`, `currentTags`, `readableClaims`, `addCurrentQuotes` and
`coreTags` for skills and domains, and `countsTowardsScore` as the only check for whether a fact
counts. `screenProfessionalText` and `screenTag` are gone. **Don't bring them back, or add more
word lists.**
**Tests.** An independent author who hasn't seen the parser writes `privacy.test.ts`. Only they
may edit it, and it must run in full with nothing skipped. The other tests cover lists, headings,
labels, text after bullets, complete credential lines, dates, older facts, and claims when the CV
changes. Each rule's tests must fail when that rule is removed. **Before the freeze:** a coverage
review and a run of every suite. Then the independent set, and one full Opus review with one check
of its fixes. Automatic scores and years are reported as turned off, not met.

### A4c · Experts confirm or add skills

**Files.** `modules/profiles/{claims.ts,claims.db.test.ts,router.ts,events.ts,service.ts}`.
**Interfaces/work.** `profiles.decideClaim`, `addTerm` and `removeTerm`. Only the signed-in expert
can use them. They use the expert lock, the revision, the current parse and a quote checked again,
with one shared rate limit and the ID-only event `profile.skill_decided`. Only `getMine` returns
removed claims. Ops can see unconfirmed claims, but never removed ones, even in an application's
CV facts.
**Rules.**

- **Hand this over with the Talent erasure hook (A6a) and all its race tests. Don't merge it
  without them.** Cleanup and recovery come with the first code that can create parse rows, jobs
  or parser files.
- Seeded tags with no known source keep their unknown source after an expert's first change to
  another claim. They never score. Test that they aren't lost or changed.
- If core columns don't match the saved facts, some changes are refused with `stale_state`. Nothing
  is repaired automatically. Trying again won't help, so the page must say that nothing changed and
  the Aptura team needs to check the profile. Only suggest contacting the team if there's a real way
  to do it. Ops need a tested check that counts these profiles without logging personal details.
  The Opus review decides whether a support step is needed before release.

### A5a · Cutover migration and pure merge

**Files.** `profiles/{merge,merge.test}.ts`, `packages/db/src/talent-cutover.test.ts`, one
new data migration under `packages/db/migrations/`.
**Skills and domains (changed on 1 Dec).** Intake's publish step must use the same shared
`currentTags`, `mergeClaims` and `coreTags` as the claims API, under the same locks and in the
publish transaction. The saved facts and core columns must match before it commits, with no
unconfirmed claim in either column. **The held `publish.ts` (`c512307`) saves every tag, including
claims, so it can leave experts stuck on `stale_state`. Don't hand it over until this is fixed and
reviewed.** A CV never writes summaries, years or jobs. Tests must fail first on the held code:

- Publish a CV with a claim, then confirm it, replace the CV, replay the old parse and remove the
  claim. Check the facts and both columns after each step, with no `stale_state`.
- Use no confirmed facts, only entered facts, and seeded facts with no known source. Also remove
  then restore a claim, and publish the same result twice.
- Race publishing against confirm, remove, restore, CV replacement and erasure, in both orders.
  Check which lock the second one waits on. Erased experts get `not_found`, and no Talent data can
  come back. Ask the orchestrator before removing a lock to show that a test fails.

**Interfaces/work.** For other fields, `planMerge` retains per-item provenance and protected clears. Clear only
the positively identified legacy fixture values under §5 using the reviewed handler's exact
output; ambiguous values become protected unknowns. Stop old writers first. Record affected
profile revisions and expire stale suggestions. The orchestrator lands this after A2 and before
the real binding.
**Red tests.** Exact marker and values disappear and cannot score; an edited or ambiguous
record preserves its value and stays excluded until confirmed. Rerunning the migration is
idempotent. Merge keeps earlier item provenance and preserves a protected empty value.
**Offline:** `merge.test.ts` and SQL review. **Orchestrator:**
`pnpm db:migrate` and `pnpm --filter @aptura/db exec vitest run src/talent-cutover.test.ts`.

### A6a · Shared erasure hook

**Files.** `profiles/{erase,erase.db.test}.ts`.
**Interfaces/work.** Implement the shared `ErasureHook` for A tables and register through
T5b before A5 is enabled. Use §12 cleanup. Core erasure owns CV-object deletion, signed evidence
retention, core data and the `user.erased` event. B3 registers its search cleanup separately.
**Lock rules.** The hook runs in `run`, after core has locked integrity signals. It must never
lock a shared row that comes before them, such as a user, project, profile or file, even
through a foreign key or trigger:

- Update each `cv_parses` row only once, to `erased`, with its private data cleared in the same
  statement. A second update in one transaction can lock its parent rows again.
- Never change the expert or file a parse points to.
- Delete suggestions, reviews, grants, fields and the Talent profile directly. Don't update
  them first. Lock and delete rows in each table by ID.
- If the hook ever needs a shared row, stop and ask the orchestrator. Don't add a lock.

**Approved on 1 Dec.** Write this in a new file from this plan, not from the held hook. Opus gets
the history of both. Ask before editing any shared file or registering the hook.

- **Six tables hold expert data:** `talent_profiles`, `cv_parses`, `cv_work_grants`,
  `profile_fields`, `profile_suggestions` and `credential_reviews`. Never lock or change
  `project_match_rules` or `talent_sweep_positions`. Test that the rules stay the same,
  including `updated_by` and `updated_at`, and that the sweep table stays empty. Before
  intake is handed over, show which ID the sweep table holds and whether erasure must clear it.
- **Locks, in order:** `talent_profiles` `FOR UPDATE`, `cv_parses` `FOR NO KEY UPDATE`, then
  fields, suggestions, reviews and grants `FOR UPDATE`. Use ID order, or field order for
  fields. Add the place of grants to `docs/data-model.md`.
- **Every run** also finishes erasing any parse that isn't erased yet and deletes everything left
  in the other five tables. Don't use cascades, `beforeErase` or `discoverUsers`.
- **Some parse data stays:** IDs, the file ID, order, counts and times. `updated_at` changes only
  when the parse is first erased. Linked with other data, these could still identify someone,
  so don't call them anonymous. `credential.reviewed` events also keep their decision. List
  every Talent event and what it keeps. Opus must check all of this.

**Extra tests.** Use the real `eraseExpert` with the real hook, not just the hook by itself. Start
with every parse status the database allows, and reviews with and without a parse. Force a
failure at each step, and test repeat runs with a row left in each table. Don't turn off a guard
to set up a test. Race add, remove, restore, confirm, review and rule saves in both orders,
using separate transactions. If two changes don't share a lock, don't claim that one waits.

**Lock tests.** Use the real hook, not a copy of it. Race two experts' erasures that share an
integrity signal, a first erasure against a repeat one. Race erasure against a CV save and a
credential review in both orders, with different people as the reviewer and the actor. Check
that the hook takes no locks on shared rows. Turn off transaction retries in these tests, so
they can't hide a deadlock.
**Red tests.** Force rollback after module cleanup and verify data and events return to their
prior state. Erase twice and assert one event, no private values in any talent table, and
repeat-safe cleanup. Hold immutable confirmation outside its transaction, erase then release:
no key publishes, and cleanup covers the candidate and staging URL lifetime.
**Offline:** compile and review hook/test order. **Orchestrator:** DB/API on
`profiles/erase.db.test.ts` using the public shared erasure entry point.

### A5 · Intake, claims, worker and recovery

**Files.** `profiles/{intake,claims,store,jobs,handlers,recovery,index}.ts`,
`profiles/{intake,jobs,recovery}.db.test.ts`.
**Interfaces/work.** Implement `CvIntake.accept`, `talent.parse_cv`, legacy `profile.parse`
compatibility, `RecoveryHook` and `requestParseRetry`. Use §5's stable IDs/order, claims, time
budgets, retries and grants. Page both selected files and saved application links. Use the
published final file and `BlobStore.get(key, { maxBytes, signal })`. Save result and live
fields under one claim fence, and expire old suggestions when selection changes. The
orchestrator swaps bindings only after A6a and the cutover migration.
**Red integration tests.**

- Hold first attach under the user lock while a duplicate waits; simulate a lost reply. The second returns the
  same ID and order, with one attach event and job. Roll back the first transaction and assert
  no pointer, ledger or outbox write survives. Attach A, then B, then replay A after a lost
  reply. Return
  `cv_older_file`, leave B selected, preserve original identities and emit no new event/job.
- Attach A and B with two applications, hold A's finish, complete B, then finish A. B owns
  live fields and A is `superseded` with exact evidence. Replay the old job before B has a
  parse row and after B fails: neither permits A to update live fields. A withdrawn application
  still yields its original CV link and recovery creates only one parse.
- Pause claim at attempt five and expire it, then run recovery and replay delivery. One
  `failed` state and no sixth claim. Reclaim an expired earlier lease, finish the new one,
  then release the old finish: no change to the row, profile or events. Race retries at the
  daily limit: one last grant, one `daily_limit`; the attachment still succeeds. Test each
  retry and terminal state, including two manual retries and recovery of a lost queued job.
- Pause reads past the byte bound or cancellation and assert the stream actually stops.
  Pause after claim, during the read and before finish in separate tests. Erase and then release
  the paused operation: no private write, event or parse job is restored. Reverse finish and
  erasure: cleanup clears the committed data.

**Offline:** static checks; run adapter-independent tests from A3/A5a.
**Orchestrator:** DB/API on the three listed tests with the shared erasure binding.

### A6 · Exact CV access and profile pages

**Files.** `profiles/{service,router}.ts`, `profiles/{service,access,privacy}.db.test.ts`;
expert `profile.page.tsx` and `source-view.tsx`; ops
`expert-profile.route.ts` / `expert-profile.page.tsx` and
`application-evidence.route.ts` / `application-evidence.page.tsx`, and the
`experts.slot.tsx` and `applicants.slot.tsx` contributions; same-basename `.test.tsx` for
views, slots and components.
**Interfaces/work.** Fill the expert `talent/profile` pair (`/profile`) and preserve its
`profile` slot for Pipeline's upload in `apps/expert/src/strands/pipeline/profile.slot.tsx`.
Register the Talent-owned ops evidence pages at `/profiles/experts/$expertId` and
`/profiles/applications/$applicationId`. The Talent contributions to Pipeline's existing
`experts` and `applicants` slots link to the corresponding Talent pages with the selected
ID. Pipeline owns its page views and supplies the selected ID when one is in scope.
Use Stage A `profiles.*` from §9, including exclusive application/parse identifiers for `openCv`.
Audit original/text purposes once before release, sign outside the transaction, then recheck
current authorization and exact file key.
**Red tests.** Two distinct application CVs, each with its own evidence; a withdrawn application
and one with no parse can open only their saved original. Verify no CV, missing, pending,
ready, superseded, failed and erased states. Hold signing, erase and release: no URL and
`cv_not_available`; audit remains committed. Reverse order: the released link lasts no longer
than deletion or 60 seconds. Audit failure releases neither text nor a link. Attempt overwrite
using a still-valid staging URL and verify the original and quotes still match. Reject wrong
role/owner, generic routes for protected kinds, unconfirmed files and parse mismatches. Capture
real HTTP and worker logs for §11 privacy. Verify the registered evidence links open the
correct view, a missing selection issues no evidence request, and the Profile upload slot
still renders. Screens stop polling at final
states, expose next actor and render malicious markup as text.
**Offline:** route unit tests. **Orchestrator:** DB/API for listed tests, including real HTTP.

### A7a · Scoring and eligibility (code-only)

**Files.** `matching/{requirements,eligibility,score,reasons}.ts` and
`matching/{requirements,eligibility,score,reasons}.test.ts`.
**Interfaces/work.** Use shared `CurrentResult`. Implement `newestResults`, `checkEligibility`,
`scoreExpert` and `toReasons` with typed contribution records and the §7 ordering tuple.
Use a single authoritative latest eligible stint per project and saved assignment hours. `scoreExpert(project, expert)`
returns the expert ID, total, ordering keys, component points, contribution records and gaps.
`toReasons` maps those contributions into the seam’s `RankReason` output.
**Red tests.** Assert all §7 examples including 72.4, 72.1, 15 and 50 and displayed parts.
Unknown years earn zero, three years on eight earn 3.75 raw. Test selected prior and no-score
reasons, event/order-independent ties, repeated stints, invalid numbers, rounding 72.35 to
72.4 and displayed reason sums. Generate 500 synthetic cases for bounds and held-skill
monotonicity with fixed requirements. Test groups and unknown hours, pay exclusion, proxy
sensitivity and the no-credential shortcut. **Offline:** four unit files. **Orchestrator:** A7
checks the mappings from real DB inputs.

### A7 · Snapshot ranking and its display

**Files.** `matching/{facts,cursor,service,router,index}.ts`,
`matching/cursor.test.ts`, `matching/service.db.test.ts`; ops
`matching.route.ts` / `matching.page.tsx`, `matching.page.test.tsx`, `projects.slot.tsx` and
`projects.slot.test.tsx`.
**Interfaces/work.** Bind `MatchingService.rank` and `matching.list` to one implementation.
Consume the shared result SQL with one statement clock and the §7 streaming, fingerprint and page
logic. Left join `project_assignment_terms` by assignment ID in that statement. Use the
foundation SQL substitute with the same assignment-ID key and nullable `hours_per_week`
for standalone work. A missing legacy row or null hours means unknown hours. S1 A1S owns the
production relation and S1 A8 writes it in the assignment transaction. A7 uses the foundation
binding before S1 is merged. Use shared example results.
Register the Talent matching pair at `/matching/$projectId` and link to it from
`talent/projects.slot.tsx` on Pipeline's projects page with the selected project. Show all
groups and link All ready experts to Pipeline's T6b staffing page at
`/projects/$projectId/staffing`.
**Red tests.** A second connection replaces and restores a result after the snapshot starts,
while changing provenance. A statement that acquired its snapshot before the writes gives all old
facts. Run it again after commit and assert all new facts. Replay after a committed relevant change gives `results_changed`. Advance through a
result expiry with no DB update and a late worker: next page returns `results_changed`.
Change evidence, review or membership without changing rank order and get the same error. Add a first relevant decision after the
cursor time and assert `results_changed` even if shared SQL at the cursor time still has no row.
Validate cursor scope/time and tampering. V1–V12 include failed results, exact expiry, void,
corrections, competing kinds and null score. A pool over 25,000 including 501+ result owners
ranks without truncation or per-person reads. Verify `rank` and `list` agree. Exercise
statement buffering bounds and `EXPLAIN` on representative facts. Verify a known
assignment-hours deduction and that missing legacy terms and a null value each keep
availability unknown. A committed change to saved hours invalidates the cursor even
when the order is unchanged.
**Offline:** cursor and route tests. **Orchestrator:** DB/API on `matching/service.db.test.ts`
against the approved substitute SQL, and again against real SQL at A11.

### A9 · Project rules and credential reviews

**Files.** `matching/{reviews,service,router}.ts`, `matching/{rules,reviews}.db.test.ts`; ops
`{matching.page,rules-editor,credential-review}.tsx` and matching `.test.tsx` files.
**Interfaces/work.** `getRules`, `previewRules`, `saveRules`, `reviewCredential` per §9.
Hash the current fact's tag, origin, source parse, evidence and check date. Ops/staff and
expert rows are prelocked in ID order, with T2 `FOR UPDATE` on the expert and `FOR SHARE`
on active staff. Hold no locks acquired late through FKs.
**Red tests.** Same-revision rule saves serialized in order yield one save and one
`stale_revision`. Preview has the same grouping as a subsequent unchanged save, with no
writes. Block invalid rules. Hold a review before locking, publish a changed fact, then
release: `fact_changed`. Reverse the order: the saved review remains as history but the new
fact returns to Needs checking. Two distinct reviews append and the last ordered row applies.
Test actor IDs before and after expert IDs. Hold erasure while review waits: after erase commits
the review refuses with no new row. Reverse the order: the review commits and erasure removes it.
Verify event parents precede notification writes. No private note or fact leaks through events.
**Offline:** screen tests. **Orchestrator:** DB/API on both listed tests.

### A10 · Stage A assign

**Files.** `matching/{staffing,router}.ts`, `matching/{staffing.test,staffing.db.test}.ts`; ops
`{staffing-action,matching.page}.tsx` and matching `.test.tsx` files.
**Interfaces/work.** `matching.checkStaffing` and `matching.assign` use the shared
`StaffingCheck`, `AssignExpectation` and `StaffingOutcome`. Only `can_assign_now` enables
ordinary assignment in matching, using `override: null`. For `project_full`, open S1's
staffing page and use S1's confirmation procedure with the exact issued challenge ID.
For Stage A `needs_consent`, render `StaffingCheck.staffingUrl` as returned, using S1's
published-job link or its ops project/jobs fallback when no job is published.
Respect §4 capabilities, show accepted terms with `formatPay` and no volume promise for
task/case. Keep actor server-derived. Stage A has no Invite.
**Red tests.** Exhaustive §4 statuses plus malformed/missing checks; read-only check writes
nothing, rank/group or pay changes alone cannot authorize staffing. Hold a confirmation,
change the application or consent terms, and submit: S1 refuses stale selection/terms with
no assignment. Replay after a lost success reply yields the same assignment ID where the
real binding is present. Assert that project full delegates to S1's confirmation
and that shared assign only receives `override: null`. Cover both `needs_consent` URL cases.
Rerun the delegation test with real S1 at A11. S1 A8 owns the two-tab challenge race
across a capacity change and reversal with identical displayed counts. Assert shared
formatting for hour/day/task/case/fixed, optional hours and exact task/case accepted terms. Test unranked path and role authorization.
**Offline:** unit and screen tests. **Orchestrator:** DB/API for the listed integration test,
then at A11 use real S1 for assignment, capacity and consent races.

### A8a · Demo hook, then A8 · Standalone Stage A gate

**Files.** A8a owns `profiles/{demo-data,demo-data.db.test}.ts`. A8 owns
`e2e/talent-stage-a.spec.ts` and `profiles/upload-rank.db.test.ts`. T5b owns the shared SQL
suite and V1–V12 fixtures. A8 runs that suite and A7's consumer tests.
**Interfaces/work.** A8a implements `DemoHook.cvContents` and `afterCoreSeed` with exact
synthetic final bytes, real parse and unchecked facts. A8 exercises the real UI, API, upload,
queue, worker, extraction and rank using approved foundation attachment, CV link, result SQL
and staffing substitutes, including the foundation SQL binding for `project_assignment_terms`.
Use normal app actions and open the registered matching route for the reset project.
The T5b core reset fixture supplies a ready expert with known weekly availability and an
active assignment on another project with saved `hours_per_week`. A8a validates that fixture
in `demo-data.db.test.ts`. The standalone and real SQL bindings use the same seeded rows.
**Red tests.** Repeat normal reset and assert stable business state, original bytes and quote
match; production reset refuses. Upload real PDF, DOCX and text in turn, wait for each normal
worker run and observe evidence, unchecked labels, reasons and the changed score.
Assert the seeded saved hours reduce the available hours shown in matching and that
the hours influence the expected eligibility group. An unreadable
upload preserves live facts. A full-path comparison with excluded details and instruction-like
text yields the same eligible facts, evidence-backed score and rank. Verify exact application
evidence with a second upload and a seeded saved CV link. No manual queue, forced state or
fixture moves the journey. **Offline:** write and typecheck the specs.
**Orchestrator:** Run the shared SQL/V1–V12 suite with
`pnpm --filter @aptura/db exec vitest run assessment-results` and the Talent consumer checks with
`pnpm --filter @aptura/api exec vitest run src/modules/matching/service.db.test.ts src/modules/profiles/demo-data.db.test.ts src/modules/profiles/upload-rank.db.test.ts`.
Run `pnpm exec playwright test -c e2e/playwright.config.ts e2e/talent-stage-a.spec.ts`.
This evidence covers Strand 2's upload-to-evidence-to-ranking path with the agreed substitutes.

### A11 · Talent integration checks at the merged Stage A gate

**Files.** The orchestrator owns `e2e/merged-stage-a.spec.ts` in T7's suite and the full
fresh-reset journey through `staffed`. Talent reuses its A6, A7 and A10 DB/API tests.
**Interfaces/work and red assertions.** With real bindings, confirm the worker parses the
saved application CV and ops still sees that exact evidence after another upload.
Run V1–V12 again against real result SQL and verify the same assignment terms join against
S1's A8 writer. With a held reconcile, ranking changes only
after projection publishes; a result expiry between pages restarts the traversal even with
late reconciliation. Check real S1 repeated assign and last-place races: one assignment,
with replay returning the same ID and competing stale confirmation refused. For consent
withdrawal first, assignment is refused; assignment first consumes consent and preserves terms.
S1 owns the task/case lifecycle checks for saved listing revisions and accepted terms.
**Offline:** report this gate as **Not run** until merged.
**Orchestrator:** Run A8's shared SQL command again, plus
`pnpm --filter @aptura/api exec vitest run src/modules/profiles/service.db.test.ts src/modules/matching/service.db.test.ts src/modules/matching/staffing.db.test.ts`
with real bindings. Run the full browser gate once with
`pnpm exec playwright test -c e2e/playwright.config.ts e2e/merged-stage-a.spec.ts`.

## Stage B dependencies and parallel work

| Task                      | Needs                                                                                 | Disjoint parallel work         |
| ------------------------- | ------------------------------------------------------------------------------------- | ------------------------------ |
| B1 Corrections            | A8                                                                                    | B2                             |
| B2 CV analysis            | A8, A6                                                                                | B1, B3, B4                     |
| B3 Index                  | B1, T5b worker/erasure hooks                                                          | B2                             |
| B4 Search                 | B3, A7, shared result SQL and S1 B2 requirements/phase/access slice                   | B2                             |
| B5 Staffing               | B4, A10, S1 B1 invitations and S1 B2 route integration for real project-test blockers | B2                             |
| B6 Evaluation and browser | B1–B5, independent frozen holdout                                                     | A11 if still waiting for merge |

### B1 · Corrections and suggestion decisions

**Files.** `profiles/{corrections,corrections-router,store,events}.ts`,
`profiles/corrections.db.test.ts`; expert `{profile.page,suggestion-card}.tsx`
and the paired `.test.tsx`.
**Interfaces/work.** `saveFields`, `confirm`, `resolveSuggestion` (keep/replace/list-only add).
Expose a transaction-scoped profile-change hook in `store.ts` covering parse publication as
well as edits and confirmations. B3 consumes it via composition. Enforce current revision,
current parse and exact open suggestion; preserve per-item source.
**Red tests.** Pause finish, save a correction (including a clear), then release: correction
survives and new difference becomes only a suggestion. Reverse order: stale edit returns
`stale_revision` without change, refreshed retry preserves untouched provenance. After A's
suggestion, attach B with the field omitted or equal to the protected value; refreshed
revision still cannot apply A's suggestion. Two tabs using one revision yield one saved edit
and one `stale_revision`. A retried older CV leaves corrections and open suggestions unchanged.
Commit erasure while an edit waits and verify a refusal with no restored fields or event. Only
visible confirmed items get checked. The UI starts with every choice unselected.
**Offline:** screens. **Orchestrator:** DB/API on `profiles/corrections.db.test.ts`.

### B2 · Job CV analysis

**Files.** `profiles/{analysis,analysis-router,analysis.test,analysis.db.test}.ts`; expert
`analysis.route.ts` / `analysis.page.tsx` and `analysis.page.test.tsx`; ops
`application-evidence.page.tsx` and `application-evidence.page.test.tsx`.
Register the Talent-owned expert checklist at `/profiles/applications/$applicationId/analysis`.
The ops checklist extends the A6 evidence page and keeps its registered route.
**Interfaces/work.** `analyseCv`, `profiles.analysis`, `profiles.myAnalysis`; compose router
via foundation slot, using the exact application CV and published job tags. Read one
snapshot; compute on view with no analysis writes. Toggle both expert screen and API.
**Red tests.** §6 states and scopes, two CVs across applications, withdrawn application,
later upload leaves both unchanged, no ops-only details for experts. A held read followed by
a live-profile change still produces only its saved application's findings. Test exact,
narrower, broader, related, hostile and incomplete coverage. No false Met from bare claims,
other-person achievements, hidden spans, courses, references or unsupported portions.
**Offline:** unit and screen tests. **Orchestrator:** DB/API on `profiles/analysis.db.test.ts`.

### B3 · Search documents and indexing

**Files.** `search/{concepts,document,jobs,handlers,index-jobs,recovery,erase,index}.ts`,
`search/{concepts.test,document.test,index-jobs.db.test,recovery.db.test,erase.db.test}.ts`,
`packages/db/src/schema/talent-search.ts` and one generated search migration.
**Interfaces/work.** `embedConcepts`, `buildIndexDocument`, `requestIndex(tx, expertId)`
plugged into B1's hook, `talent.index_expert { expertId, generation }`, shared recovery
and erase hooks. B3 makes no edits to profile storage or profile erasure. Implement §8
bounded repair and rollout cursor, current generation publication and taxonomy-only vectors.
**Red tests.** Unit vector length and deterministic cosine relationship. No title, employer,
hidden term, unsupported bare list or unchecked unknown tag enters the index. Included unknown
tags are screened and confirmed. Start two sweeps with the same candidates before either claims:
one generation/job. Pause old generation finish, mutate source and finish new generation,
then resume old: its write is refused. Expire fifth claim and replay: terminal failed, no
sixth claim. Empty is terminal. Pause backfill mid-batch, restart and verify every seeded
eligible profile gets indexed once semantically, and changed rows behind the cursor
use their new generation. Erase before or after finish using shared entry point; index
and core vector remain absent after cleanup. Check built output on the A8 excluded-detail CV.
**Offline:** concept and document units. **Orchestrator:** `pnpm db:generate`,
`pnpm --filter @aptura/db test` and DB/API on listed integration tests.

### B4 · Pool search and current project requirements

**Files.** `search/{query,fusion,cursor,service,router}.ts`,
`search/{fusion.test,cursor.test,query.db.test,privacy.db.test}.ts`,
`matching/facts.ts`, `matching/project-tests.db.test.ts`; ops
`{search.page,search.page.test}.tsx`.
**Interfaces/work.** `search.run` POST and `search.options`. Consume the approved shared
current-result SQL for score filters and ranking. In matching, join
`activeProjectTestRequirementsSql` over S1's `project_test_requirements` once the first
slice of S1 B2 (requirements, phase and access) is ready. S3 B2 then owns the exact-consent
migration and delivery. S1 finishes route integration and the project-test gates after
S3 delivery, using the agreed saved-attempt substitute for its standalone gate. The merged
project-test gate owns the same-source reconfirmation check. Talent's SQL check depends on
the first slice.
Fill the existing T6b `talent/search` page pair at `/search` by updating `search.page.tsx`.
Use §8 HNSW/exact, RRF, snapshot fingerprint and result reasons. Use one snapshot for all displayed data, including fallback.
**Red tests.** RRF hand calculations in §8, stable ties, duplicate inputs, all filters alone
and together, unknown hours, safe escaped name and text input, and unchanged results with pay
changes. V1–V12 plus active/inactive project requirements and newest pass/failed/null cases.
With a barrier after snapshot acquisition mutate filters, scores or provenance: the page is
internally consistent. Insert a newly qualifying expert, erase one or advance an expiry
between pages: next page returns `results_changed` even without search text. Inspect the
production-shaped plan with `EXPLAIN (ANALYZE, BUFFERS)` for HNSW on a selective cohort over
5,000, verify strict order after rerank and force underfill to compare exact fallback in
the same snapshot. Check recall@20 ≥0.95. Verify real POST and captured logs/cursors omit
search text and that expert access is refused.
**Offline:** units and screen test. **Orchestrator:** DB/API on listed search tests and
`matching/project-tests.db.test.ts`.

### B5 · Invite and group staffing from matching and search

**Files.** `matching/{staffing,router}.ts`, `search/staffing.db.test.ts`; ops
`{staffing-action,matching.page}.tsx`, `search.page.tsx` and paired `.test.tsx`.
**Interfaces/work.** `matching.invite`, `matching.inviteBatch`, `matching.assignBatch` and
shared invite and assign adapters and component from A10. Open actions
after project selection; only `can_invite` enables sending. Individual and group forms use
exact terms, per-person expected application or assignment expectation, and at most 50
distinct IDs. Preserve a valid maximum-only default's unit/currency and ask for the amount.
Mixed group defaults start blank. Each outcome belongs to one S1 transaction. Group
assignment uses ordinary assignment per person. A capacity override goes through S1's
staffing page and exact issued challenge ID, as in A10.
**Red tests.** In Stage A a direct invite returns `invitations_unavailable` and writes nothing. Stage B reuses pay and accepted-terms tests and handles unknown,
stale or repeated replies. Pause checks for project A, switch to B, then deliver A's response:
no A actions appear. Run 50 experts with a mixed refusal, assert unrelated successes remain,
and reject duplicates and 51 IDs before calling S1. Verify same pending terms return the
same invitation, and differing terms require a new invitation after withdrawal. Unranked
experts can act when S1 allows. For a real S1 B2 check returning `needs_test`,
show the needed test and keep assignment unavailable. **Offline:** screens and A10 unit tests.
**Orchestrator:** DB/API on `search/staffing.db.test.ts` with real S1; report any substitute
runs as interface/display evidence only.

### B6 · Quality and Stage B browser gate

**Files.** `profiles/eval/eval.test.ts`, `e2e/talent-stage-b.spec.ts`,
`docs/talent-intelligence-quality.md`.
**Interfaces/work.** Report §12 thresholds and normal/held-out results with exact inputs and
first-run output. Record readiness for checks requiring the merged S1 binding. Measure ranking
quality separately with labelled facts and with facts from real uploads. Calculate score and group effects of potential proxies with fixed comparison
pairs. Keep the independent holdout sealed until tuning ends.
**Red assertions.** Shuffling 20 times gives the same order; excluded-detail swaps on three
real uploads preserve eligible facts, analysis, embeddings, score and order. Shift only
experience, availability or past evaluations in paired cases and report group/score changes.
Run held-out CVs, projects and searches once; record misses without retuning. Browser exercises
corrections with a second CV, two application checklists, accessible narrow/keyboard states,
search and staffing with real S1 when merged, failures and permissions.
**Offline:** metrics and synthetic unit tests. **Orchestrator:** `pnpm lint`, `pnpm typecheck`,
`pnpm test`, `pnpm build`, DB/API on the evaluation file and Browser on
`e2e/talent-stage-b.spec.ts`.

## Stage C

Optional after A/B: real providers with separate parsing, analysis and embedding settings,
saved searches, advanced filters, saved per-job requirements, and the 200,000-expert performance
benchmark with the design §13 targets.

## For Emmanuel

- Review credentials against evidence and warn about unresolved matching rules. S1 controls
  assignment eligibility.
- Keep a separate eligible `ready` application and separate consent per project as the
  reversible trial default. S1 owns this rule.
- Enable the expert checklist in B with a reversible toggle.
- Start with `match-v1` weights of 40/20/10/20/10 and revisit after evaluation.

Design §§14–15 record the final review edits, their owners and the remaining foundation dependencies.
