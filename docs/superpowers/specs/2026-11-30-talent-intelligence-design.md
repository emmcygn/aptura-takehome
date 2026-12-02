# Talent intelligence design (Strand 2)

Date: 2026-12-01, revision 4. Owner: Strand 2. Modules: `profiles`, `matching`, `search`.
Base: [foundation design](2026-11-30-foundation-design.md) and [data model](../../data-model.md).
Plan: [implementation plan](../plans/2026-11-30-talent-intelligence.md).

Status: pending review. Build starts only after reviewed foundation and a separate orchestrator authorization.
The approved `strand-contracts.md` takes precedence over the rulings and earlier drafts, with
Emmanuel's pay decision in rulings §11 first. Shared interfaces live in
[the API contracts](../../../apps/api/src/contracts/) and enter through `ctx.seams`.

## Current scope

**Updated on 1 December. If anything below differs, follow this section.** Older sections are kept
as a record.

**Set 1: ranking without CVs.** It must not import any parser or CV code.

- Experts add and remove their own skills and fields, using exact terms from a reviewed list.
- `sharedTags` in `talent/shared.ts` is the only way a skill or field can reach ops, ranking, rules,
  evidence or search. It returns only terms we can prove the expert added. Everything from a CV or
  of unknown origin is hidden. If the saved terms and core profile don't match, it returns nothing
  for that field, and every change is refused.
- A change nobody else can see doesn't change the core row, its times, events, jobs, responses, order
  or cursors. Ranking uses only the names of shared terms, in sorted order.
- `profile.shared_facts_changed` is saved only when what's shared changes. Its payload is only
  `{ field: 'skills' | 'domains' }`. Both rows must have been written directly in the same
  transaction, which their `xmin` shows, so a write in a savepoint is refused. Events are kept for
  good. This one keeps the field, time, actor, expert and subject IDs, but not the term or whether
  it was added or removed.
- Rules can be skills, fields and one minimum number of hours. If even one saved rule can't be used,
  nobody is ranked and the rules can't be changed (`unsupported_rule`). Ops can't fix this in the
  app. If a project has no saved rules, its own known tags are used. The API says how many tags were
  left out, but never shows them. With no usable rules, nobody is ranked (`no_usable_rules`), but
  ops can still add some.
- `match_rules.updated` keeps only `revision` and `ruleCount`. There is no `credential.reviewed`
  event.
- Years rules are left out of Set 1 only. Scoring supports a years target, but one can't be saved.
- A local reset adds a fixed list of terms to ten made-up experts, using the picker's own function.
- **Full Talent erasure isn't part of this version. It must be finished before real people's data is
  used.** Emmanuel approved this on 1 December. The Talent erasure hook isn't built. `eraseExpert`
  will refuse every request before it reads or changes anything. Nothing that saves private Talent
  data can merge until that shared refusal is on `main`. Every table, database guard and guard test
  stays. Someone who's already been erased is hidden, can't change anything and is never ranked, even
  if their rows are left. This also covers pool search and Set 2, including the recovery position.

**Pool search comes after Set 1.** Ops can search everyone by shared skills and fields, past scores
and past projects. Every match says why. `checkStaffing` is only a check and never assigns anyone.

**Set 2: CVs.** An exact term from a checked CV is a **private suggestion**. Only the expert can see
it, marked "Not confirmed", with its current quote. Ops and ranking can't use it until the expert
confirms that one term. Ops can still open the original CV. Dismissing one is just as easy, and
nothing can be confirmed in bulk. A suggestion must be a whole item in a list, and an item we don't
accept affects only itself. The layout rules stay. An application's CV facts never show skills or
domains. PDF comes first, then DOCX, which is still required.

**Emmanuel approved five cuts on 1 December.** Their tables stay, and each can be added later:

| Cut                          | What it would do                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------- |
| CV credentials               | Read qualifications from CVs, let ops review the evidence and let rules require them              |
| CV difference alerts         | Say when a newer CV disagrees with the profile. A CV still never replaces what the expert entered |
| Manual CV retry              | Let someone ask for a CV to be read again. Automatic retries stay                                 |
| Rule preview                 | Show who would move group before rules are saved. Editing and checking rules stay                 |
| Text and related-term search | Search the pool by free text or related terms. Ranking still matches more specific terms          |

## 1. Intent and scope

Ops needs to answer "who should work on this, and why?" without reading 200 CVs. Experts need to see
what we understood from their CV and correct it. Every answer must point to something a person can
check: a line in a CV, a saved result, a past project or a rule ops set.

| Stage | What Strand 2 builds                                                                                                                              |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A** | Real PDF, DOCX and text CV parsing, evidence for experts and ops, and ranking with reasons. Then project rules, **Needs checking** and assignment |
| **B** | Expert corrections, CV analysis for each job, talent pool search, and invitations/group staffing                                                  |
| **C** | A short list of extras (section 13)                                                                                                               |

**Out of scope:** automatic rejection, status changes, hire or reject advice, OCR, checking
credentials with a regulator, and learning score weights from past decisions. We support English CVs.
Other languages may work, but their quality is outside the evaluation; unsupported text is labelled.

**What would make this a failure:**

- Data from `FakeLlm` or a stub appears to be a real CV result.
- A reason isn't part of the score calculation.
- Evidence comes from a different CV than the one the application used.
- "Not found" is treated as proof that someone lacks a skill.
- A high rank gets around a staffing rule.

## 2. Ownership

Use offline rules and evidence spans, per-field corrections, on-read analysis, deterministic scoring
and Postgres search with reciprocal rank fusion. The foundation owns shared composition, file
finalization, results SQL and standalone substitutes. Strand 1 owns attachment, the application CV
link, live result projection, staffing and saved assignment terms. Strand 2 reads assignment terms
in ranking and owns the evidence, matching and search views. Strand 3 owns attempt delivery and
integrity, including the duplicate-CV signal.

## 3. How it fits together

```
upload -> confirmed final copy -> Strand 1 attachCv (expert lock)
                                   -> CvIntake.accept -> talent.parse_cv {parseId}
worker: claim -> extract in a child process -> rules parser -> check evidence
                                                              |
          saved result for this exact CV <--------------------+
            |                         | only if the file is still selected
            v                         v
 application evidence,       profile fields -> matching, search index
 CV analysis (when viewed)          |
                                    +-> Strand 1 StaffingService: capability or reason
```

- **`profiles/`:** CV intake, extraction, parsing, evidence, merging, analysis and the term list.
- **`matching/`:** requirements, eligibility, scoring, credential reviews and staffing display.
- **`search/`:** index and queries.
- `matching` and `search` import only from `profiles/public.ts`.

Parsing always uses `rules-v2` and embeddings use `local-concept-v1`. Both are pure code and need no
network. **They never use `FakeLlm` or `FakeEmbedding`,** so changing provider settings can't send a
CV anywhere or change a score.

### Stage A can be finished without Strands 1 and 3

Each test level proves something different, and reports must say which one passed:

| Level                 | Uses                                                                                                                                                                                          | Proves                                                                                                                                          |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **Our part**          | Real app, upload, final copy, outbox, queue, worker, parser, database and ranking. Foundation substitutes for attachment, application CV reads, result SQL, assignment terms SQL and staffing | A PDF, DOCX or text CV becomes evidence and changes a ranking. **It doesn't prove** the application, assessment, onboarding or assignment steps |
| **All three strands** | Real bindings. The orchestrator's `e2e/merged-stage-a.spec.ts` follows a fresh expert from a published job to `staffed` in both apps                                                          | The full Stage A journey. Only possible after merging, and led by the orchestrator                                                              |

For our part, we sign in as the seeded expert who is already `ready` and upload a new CV on their
Profile page, using the foundation attachment substitute in Pipeline's upload slot. That changes
their evidence and ranking. The T5b core reset
fixture gives the ready expert an active assignment on another project and saved hours
so this gate also proves the assignment-hours deduction. No test inserts a parse or rank, or queues a
job by hand. The seeded `ready` status is a starting point and doesn't prove onboarding works.

## 4. User flows and screens

Screens use the shared UI kit and have loading, empty, error and retry states. Statuses use words as
well as colour, keyboard control works, and evidence is shown as plain text, never HTML. Every screen
says **what happens next and who needs to act**.

Use T6b's discovered `.route.ts` / `.page.tsx` pairs in each app's `src/strands/talent/`.
Fill the existing expert `profile` and ops `search` views and keep their registrations. Talent
supplies `experts.slot.tsx`, `applicants.slot.tsx` and `projects.slot.tsx` in ops for links
from Pipeline's pages. Pipeline supplies `profile.slot.tsx` in expert for CV upload on
Talent's Profile. See A6, A7 and B2 for the Talent-owned detail and analysis pairs.
Use the landed T6b names if they differ.

### Expert: profile (`/profile`)

```
Profile                                            [Upload new CV]
Check what we found in your CV
We only read known terms in your skills and domains lists. Please check each one.
If something is missing, that doesn't mean you don't have it. We don't read your
job history, dates or years of experience.
Confirmed skills and fields can be used to match you with projects.

Financial modelling   Mentioned in the CV, not confirmed
                      "Financial modeling"                     [Confirm] [Remove]
Valuation             Confirmed by you, not checked by Aptura            [Remove]
Removed by you (1)                                                       [Show]
Add a skill or field                                                     [Choose]
```

Uploads use Strand 1's `attachCv`. The page refreshes every 2 seconds and stops at a final state.
After 2 minutes it says reading is taking longer than usual, the expert can leave, and recovery is
automatic. **Stage B** adds other editing, and for each suggestion **Keep mine**, **Use new** or, for
lists only, **Add new items**. No choice is preselected.

**Confirming and adding (Stage A).** Only the signed-in expert can do this, and ops can't do it for
them. It never shows scores, rankings, ops notes or credential reviews.

- **Confirm, remove or restore a claim.** Restoring makes it unconfirmed again, so it still doesn't
  count. Only the expert can see removed claims. Restore needs the term in the current CV, with a
  quote checked again. Otherwise say "Removed by you. Not found in your current CV", but only if the
  whole CV was read.
- **When the CV changes,** a confirmation stays with its exact term and still counts. If the term
  isn't in the new CV, show "Confirmed by you. From an earlier CV" without a quote. If it is, show
  that CV's quote, but say the expert confirmed the term, not the quote. Keep the original check
  date. If the new CV is still being read, or wasn't fully read, don't say the term wasn't found.
- **Add a skill or field** from the full reviewed list, including terms we never read from a CV.
  There's no free text, and nothing is suggested from the CV. Searches stay in the browser. Say "Only
  add skills or fields you use at work. Don't add anything about your health, care, legal matters or
  personal life." These show "Added by you, not checked by Aptura". They have no CV quote.
- **Saved** appears only when the server has confirmed that exact change and the reloaded profile
  shows it. An old page gets `stale_state`. Repeating a request is safe, but an old retry can never
  undo a newer choice.

| Failure code                             | Message                                             | What to do                                              |
| ---------------------------------------- | --------------------------------------------------- | ------------------------------------------------------- |
| `no_text`                                | "We couldn't find enough text. This may be a scan." | Upload a text-based copy                                |
| `encrypted`                              | "This PDF needs a password."                        | Upload one without a password                           |
| `corrupt`, `type_mismatch`               | "We couldn't open this file."                       | Save it again and upload the new copy                   |
| `too_large`, `too_many_pages`, `timeout` | "This file is too large or complex to read."        | Upload a shorter version. `timeout` can also be retried |
| `file_missing`                           | "This file is no longer available."                 | Upload it again                                         |
| `unavailable`                            | "Something went wrong on our side."                 | Try again if retries are left, or upload a new copy     |
| `daily_limit`                            | "You've reached today's limit for reading CVs."     | Try again at the time shown. Your CV is still attached  |

A failed parse never blocks an application. Strand 1 decides whether the CV step is complete.

### Which CV each screen uses

| Screen                                   | Source                                                                                                         |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Expert Profile                           | Live profile, with each field's source CV, plus the **selected** CV status                                     |
| Ops expert profile                       | Live profile and all that expert's CVs. Label the selected file and each fact’s source separately              |
| Ops application evidence and CV analysis | **The exact CV saved with that application.** Live profile details are in a separate "Current profile" section |
| Expert CV checklist (Stage B)            | The same application CV and analysis, without ops-only details                                                 |
| Matching and search                      | Live profile only. "Why?" shows the source CV for each fact                                                    |
| Open CV                                  | Authorized parse or exact application CV, using its server-owned final copy                                    |

Application screens handle each CV state like this:

| State                                 | What is shown                                                                                              | What happens next                                                                           |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| No CV                                 | Live profile section only. No statuses                                                                     | Expert adds a CV through Strand 1                                                           |
| `queued` or `processing`              | "Reading this CV" and the live profile section                                                             | System. It refreshes automatically                                                          |
| `ready` or `superseded`               | Evidence from this CV. `superseded` says "The expert has since uploaded a newer CV"                        | Ops reviews it                                                                              |
| `failed`                              | The reason, **Open CV** if the file exists, and the live profile section                                   | Retry if allowed. Otherwise ops reads the CV, or the expert adds a new one through Strand 1 |
| No parse row (from before the switch) | "This CV hasn't been read" and **Open CV**                                                                 | Recovery adds it (section 5). It never shows another CV instead                             |
| File deleted or expert erased         | "This CV is no longer available." No quotes or file link. After erasure there is no profile section either | Nothing for the system to do. Ops follows Strand 1's application process                    |

Withdrawn applications retain their submitted CV as read-only evidence. A missing or erased link
gets its own unavailable state. Profile continues to show the selected CV and the last facts separately.

### Ops: matching (`/matching/$projectId`)

```
Matches: Financial model evaluation       As of 14:02  [Refresh] [Edit rules]
[Ranked 18] [Needs checking 3] [Doesn't meet a rule 7]
[ ] Include people who haven't finished onboarding

1  Dana Voss   72.4                                 [Why?]  [Assign]
   Skills 24.0/40  Domains 20.0/20  Experience 7.5/10
   Past scores 13.4/20  Past projects 7.5/10
   m&a isn't checked by the expert. Gap: Excel not found.
2  Omar Field  70.1                                 [Why?]
   Can't assign yet: needs the test "Model critique".
```

**Ops can always find and act on someone, even with no ranked results.** The empty state explains
why, opens the other tabs and links to Strand 1's project staffing page, which can list all suitable
experts. Scores for different projects must not be compared, and the page says so.

### Invite, Assign or a reason

Read through [`StaffingService`](../../../apps/api/src/contracts/staffing.ts) after loading rank.
Display the returned application and `staffingUrl`. The check is read-only, takes at most 100
distinct IDs in input order, and matching sends at most 50. Rank and matching groups supply context
and warnings only. The trial requires a separate eligible `ready` application and consent for each
project. S1 owns selection and validation. Its check selects the newest ready application for this project
first, otherwise the newest ready application by `status_changed_at DESC, id DESC`. Stage A assignment
requires current offer consent for that project application. Stage B can use project invitation consent.

| Check                                 | UI                                                                                                                                                                                                                |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `can_assign_now`                      | Assign with the returned application, consent, read-only terms and headcount. Submit its exact `AssignExpectation` and `override: null`                                                                           |
| `can_invite` (B)                      | Invite with the returned defaults and `expectedApplicationId`                                                                                                                                                     |
| `needs_consent` (A)                   | Explain that offer consent is needed. Use `staffingUrl` for the published-job link, or the ops project/jobs fallback when there is no published job                                                               |
| `already_invited`, `already_assigned` | Show the saved status                                                                                                                                                                                             |
| `needs_test`, `needs_renewal`         | Show needed tests or identity/MSA proof                                                                                                                                                                           |
| `not_eligible`                        | Use S1's blocker labels, including `result_updating`. For `project_full`, open S1's `/projects/$projectId/staffing` page and use its confirmation procedure with the exact issued challenge ID and private reason |
| Failed, invalid or missing check      | Show an unavailable state and retry                                                                                                                                                                               |

Use the session actor and S1 actions. Recheck after an action or lost reply. S1 compares the saved
application, consent and terms with the assignment expectation. The shared Talent assignment
call sends `override: null`. S1's confirmation procedure validates the exact issued challenge
against the saved expectation and capacity revision. A capacity change and reversal
invalidates the first tab's challenge even when its counts match a newer challenge.
Stale selection, terms or headcount require a new check and confirmation. A substitute exposes only its real
capabilities. A direct Stage A invite returns `invitations_unavailable`.

**Pay in Stage A.** Use [`formatPay` and listing defaults](../../../packages/domain/src/pay.ts) for
every terms display. Job units are hour/task/case, with all five shared units supported for saved
offers and invitations. Maximum-only listings default currency and unit with no amount. In B,
prefill only the service's invitation defaults, clear amounts after currency or unit changes, and
require complete terms before sending. Show optional hours separately and the no-volume-promise
message for task/case. Assignment uses the unchanged accepted terms. Ranking and search omit pay
(§7).

### Ops: CV evidence and analysis (`/profiles/applications/$applicationId`)

Stage A shows the application CV's evidence. Stage B adds this checklist:

```
CV check: Financial model auditor                   [Open CV]
This application used CV 1. The expert has since uploaded CV 2.
Review the evidence against the job requirements.

Met        financial modelling   "Built three-statement models..."
Unclear    valuation             Found related experience: m&a
Not found  excel                 Not in this CV. This doesn't prove a gap.

Current profile (not part of this CV check)
excel: added by the expert and checked by them
```

There is no overall CV score, sort by score or decision button. Opening a CV or its text records
`file.viewed`. Link creation happens afterwards, outside the transaction.

### Ops: search (`/search`, Stage B)

```
Search experts  [heart studies                 ] [Search]
Skills [clinical trials x]  Domains [ ]  (o) Any ( ) All
Min score [80] in [Any assessment]  Past project [Any]
Pool status [Active]  Application [Any]  Free hours [10+]
Project for adding people [Cardiology review]
[ ] Priya Raman    cardiology (related to "heart")
                   Checked by expert. 20 h/week free   [Invite]
Related matches use a built-in term list.           [Next page]
```

Keep filters in the page URL and send search text in the POST body. Choose a project to reuse the
matching actions. Stage B group actions accept up to 50 distinct people, each with their own
expectation and outcome, one service transaction per expert. Group invitations use one confirmed
set of terms. Mixed defaults start blank. A project change discards replies for the previous selection.

## 5. CV parsing

### Attachment, intake and cutover

Use [`CvContracts` and `CvIntake`](../../../apps/api/src/contracts/cv.ts) and
[the application CV projection](../../../packages/db/src/application-cvs.ts). The real and
substitute `experts.attachCv` check session owner, kind, active account and confirmed final copy
under the expert and file locks. The independent attachment ledger records
`(expert_id, file_id, first_attached_at)` once. If the final schema lacks a backfilled ledger, recover only positive attachment evidence
from the recorded attachment source during cutover; do not infer reattachment from upload time. The pointer, `expert.cv_attached { fileId }` and
intake commit together. A current-file replay returns its existing parse ID (or null with the
substitute) without a second event or job. A/B/A returns `cv_older_file` and leaves B selected.
Uploading the bytes under a new file record permits reattachment. Confirmation saves the SHA-256
of those exact final bytes before attachment emits its event. S3 can consume that hash for its
duplicate-CV check. Legacy files without verified bytes are unavailable until replaced.

`accept` uses its caller's lock, rechecks account and file, and reuses the unique
`(expert_id, file_id)` parse. A new parse gets a permanent ID and upload order under the lock.
Its order follows the ledger's first attachment order.
Save that attachment instant for date parsing. For verified legacy history without a ledger
instant, use the confirmed upload time for date parsing only.
Read the ledger in `(first_attached_at, file_id)` order. Foundation imports provable legacy
attachments before activation. Under the expert lock, allocate any missing predecessor orders
before assigning a new positive order. Keep the order in parse rows; creating one later cannot
shift an existing row. Recovery never backdates a ledger entry into the active sequence. For historical links without a reliable
ledger entry, reserve nonpositive orders using immutable application/file IDs for stable recovery
and allocate each once. A verified selected legacy file can publish only while it is still selected.
Orders indicate history. Eligibility to publish is always determined by the current pointer.

Give a new parse five attempts if it receives a work grant (ten grants per expert in a rolling 24
hours). Record `cv_parse.queued` and enqueue `talent.parse_cv { parseId }` together. At the limit,
keep the attachment, record `failed` with `daily_limit`, and schedule work only after an allowed
retry. Intake does no outside work.

The foundation handler for `profile.parse { expertId, fileId }` writes no profile values. Stop
placeholder writers before activation. The compatibility handler resolves the selected file and
the saved application link for its file, adds missing eligible parses through the same idempotent intake storage,
and acknowledges obsolete or unverifiable work. An unlinked legacy file never becomes current
through this job. Recovery pages both selected pointers and `listApplicationCvs` (max 100,
application ID keyset). Preserve historical evidence even if the application was withdrawn.

The cutover migration removes positively identified placeholder data. Require `parsed_cv = { "stub": true }` and the complete known output from
`a83c89d:apps/api/src/modules/profiles/handlers.ts`, plus absence of a field edit for each cleared value.
Preserve ambiguous or edited values as protected, unchecked unknowns and exclude them from
matching and the index until supported or confirmed. Replay and repeated recovery make no changes.
Bind real intake, compatibility job and recovery only after shared erasure is registered.

### Parse states

One row represents one accepted file. `talent.parse_cv` contains only `parseId`.

| Current state                    | What happens                                                           | Next state                                                                       |
| -------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| New                              | `accept` adds a work grant / daily limit reached                       | `queued` / `failed` (`daily_limit`)                                              |
| `queued`                         | A worker claims it when `next_attempt_at` is due and attempts are left | `processing`                                                                     |
| `queued` or expired `processing` | No attempts left                                                       | `failed` (`unavailable`)                                                         |
| `processing`                     | Success, and this file is still selected                               | `ready`, and update the live profile                                             |
| `processing`                     | Success for a historical file                                          | `superseded`. **Keep its result** for applications, but don't update the profile |
| `processing`                     | Problem with the file, including a missing one                         | `failed` with that code                                                          |
| `processing`                     | Temporary problem, with attempts left / none left                      | `queued` after a delay / `failed` (`unavailable`)                                |
| `processing`                     | Claim expires, with attempts left                                      | Recovery wakes it, and a new claim can continue                                  |
| `failed`                         | Allowed manual retry                                                   | `queued`, with the same `parseId` and order                                      |
| Any                              | Expert erasure                                                         | `erased`                                                                         |

`ready`, `superseded` and `erased` are final, except that erasure changes any state to `erased`.
A later upload doesn't change a `ready` row. `failed` is final unless a manual retry is allowed.

**Attempts.** The database counts claims, not queue messages. Each claim adds 1 to `attempts_used`
**before any work starts**, so a crash counts. Constraints enforce
`0 <= attempts_used <= attempts_allowed <= 11`.

**Manual retries.** These are allowed only for `timeout`, `unavailable` and `daily_limit`. They take
the expert lock and need a work grant. A row can have two manual retries, and each sets
`attempts_allowed` to `attempts_used + 3`. The first successful grant after `daily_limit` instead
allows 5 attempts and doesn't count as a manual retry. All grants from applications, Profile and
retries count towards the same limit of 10 per expert in 24 hours. Any accepted CV can be retried,
because an application may need an older one. Retrying doesn't change its upload order, and the selected pointer still gates live publication.

**Claim.** One short transaction:

1. Read the expert ID for `parseId` without locking, then take the expert lock.
2. Lock the needed core parents, then lock and recheck the parse row. Stop if the state is final, the retry isn't due yet, or another claim is
   still valid. **Finish the job normally**, because recovery is saved in the database.
3. Check the expert and file again. If attempts remain, count one, save a new `lease_token`, and set
   the claim to expire in 90 seconds using database time.

**Work.** No transaction is open. The whole attempt has 45 seconds. That covers reading the file,
starting the extraction process, extraction, stopping and reaping the process, and parsing.
Extraction has 20 seconds of that, with a 15-second deadline inside it. Saving and cleanup
must also fit within the worker's 60-second limit. Wait for an extraction slot **before**
claiming, so waiting doesn't use up an attempt, the claim or the 45 seconds. Wait without
holding the queue job open: put it back with a delay, and recovery will wake it if it's lost.

**Finish.** In one transaction, prelock users and the needed core parents, then lock the parse row. Save only if the expert
isn't erased, the state is `processing`, the token matches and the claim hasn't expired. Check the
file again. If it was deleted, save `failed` with `file_missing`. Recheck that the file still matches `expert_profiles.cv_file_id` before publishing live facts. Save the result, any profile changes, events and index job together.
A worker with an old claim saves nothing.

**Temporary problems** use delays of 10, 30, 60 and 120 seconds. The same transaction saves
`next_attempt_at` and queues the delayed job. Job errors contain only a code, because the queue logs
error messages.

**Recovery** runs at startup and every minute, handling at most 100 rows from a saved position:

1. Find possible rows **without locking them**: overdue queued work or expired claims.
2. For each, start a new transaction and take the expert lock **before** locking and rechecking the
   row. Mark exhausted work as failed. Otherwise, queue a job and save `woken_at` in the same
   transaction. Wait 5 minutes before waking the same row again. Waking it doesn't change its attempts.

This covers crashes before a claim, after a claim, during work and before saving, as well as lost
jobs. One bad row can't stop the others.

### Lock order

Follow the [final T2 lock guide](../../data-model.md#lock-order), landed at `5ee4694`.
Discover and deduplicate every needed user first, lock them in ascending UUID order at the
strongest required mode, then revalidate links and eligibility. Restart discovery if a link
changed. Use `FOR UPDATE` for personal-data writes and erasure, `FOR NO KEY UPDATE` for the
quota trigger and eligible non-key writes, `FOR KEY SHARE` for FK-only references, and upfront
`FOR SHARE` for active staff or recipients unless a stronger lock is needed. Where only T2
helper modes are needed, call `lockExpertsForPersonalData(tx, expertIds, referenceOnlyUserIds)`
once. Prelock mixed modes explicitly in the same order. `accept` inherits its caller's locks.

Place Talent rows after their core parents and before dependent event and outbox writes.
Lock project rules after their project, then within profile writes lock `talent_profiles`
and `cv_parses` before fields, suggestions and reviews. Search documents follow their
profile sources. Lock rows within a kind by ID and insert parents before children.
Make storage, extraction, signing and staffing calls outside Talent write transactions.

### Extraction limits

Reuse [`BlobStore.get`](../../../packages/ports/src/blob.ts) with the foundation CV maximum
(`UPLOAD_LIMITS['cv/'].maxBytes`) and an abort signal. Check the confirmed final metadata, actual bytes, type and signature. The read has a
20-second deadline. Overflow and cancellation stop the actual stream. All later file access
uses the immutable published copy. Track candidates before outside writes, and use shared
durable cleanup through staging-link expiry.

Run each extraction in its own short-lived process. It gets an empty environment, no
credentials, and bounded input and output through stdin and stdout. Each worker process runs
**one extraction at a time**, which code enforces and a test checks. Stop and reap the process
on abort, at the 15-second deadline, or if its memory can't be read. The deadline and memory
checks can't be turned off or made longer.

**Memory.** There are three layers:

1. File, page, entry, unzipped-size and text limits apply **before** memory can grow a lot.
2. V8 has a heap limit, and the worker checks the process's memory often. **The checks aren't
   a hard limit, because they can miss a sudden spike.**
3. The container's memory limit is the last hard limit. Set it from a measurement on Linux,
   with room for the worker, one extraction at its worst and a safety margin. If a spike
   reaches it, the worker must survive or restart safely. Each claim counts as an attempt
   before extraction starts, so one bad CV can't keep crashing the worker. Show this in a
   Linux container before release. On a developer's Mac, only the first two layers apply.

**Untrusted files.** Never run code from a file, follow its links or load anything from outside
it. Turn off PDF evaluation, external resources, and system or downloaded fonts. Limit image
sizes. Before release, tests must show that code in a PDF can't run and the image limit works.

**Network: remaining risk.** The extraction process **can still reach the network**, because
it shares the worker container's network. It has no credentials, and nothing in a file
should make it connect, but a bug in a PDF or DOCX library might. Don't add container
privileges to block this, because they'd create a bigger risk. The recommended next step is
a separate extraction service with no outbound network access. Until then, never say
that extraction has no network access. See §15 for deployment.

If text could be missing or hidden, or its order is unclear, mark the result as incomplete.
Never show it as a full read.

| Type | Method                                                                                                                                                                                                                                                                |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PDF  | `unpdf@1.9.1`, up to 30 pages. Preserve page, block and column boundaries. Match text spans to visible paint runs using position, clipping, opacity and paint order. Withhold spans whose visibility or reading order cannot be established and mark the page partial |
| DOCX | `fflate@0.8.3` streams actual expanded bytes. Limit to 25 MB and 1,000 entries, reject traversal and external resources, and give only checked, allowlisted document parts to `mammoth@1.13.0` for plain text. Preserve paragraph, table-cell and section boundaries  |
| Text | Strict UTF-8 or BOM-marked UTF-16. Preserve line and section boundaries                                                                                                                                                                                               |

Normalize to NFKC, LF and no control, zero-width or text-direction characters. Save at most 100,000
characters at a boundary and flag truncation. Track per-page quality, unsupported layout or
language, and partial scans. Fewer than 200 visible characters in total gives `no_text` for unreadable
documents. A readable PDF with even one unreadable page is partial, regardless of average
character count. Use only trustworthy blocks for facts. Show incomplete coverage and use
**Unclear** for unsupported or potentially missing evidence. Fully unsupported content gives
`no_text` with guidance to upload a supported text-based copy. Evidence offsets refer to the saved
normalized text.

### Parsed profile and evidence

```ts
type EvidenceContext =
  | 'introduction'
  | 'skills'
  | 'experience'
  | 'credentials'
  | 'education'
  | 'references'
  | 'courses'
  | 'other';
type Evidence = { start: number; end: number; quote: string; context: EvidenceContext }; // quote <= 240
type Parsed<T> = { value: T; confidence: number; evidence: Evidence[] };
type ParsedProfile = {
  headline: Parsed<string> | null;
  summary: Parsed<string> | null;
  yearsExperience: Parsed<number> | null;
  skills: Parsed<string>[];
  domains: Parsed<string>[];
  credentials: Parsed<string>[];
  experience: Parsed<{
    title: string;
    organisation: string | null;
    start: string | null;
    end: string | null;
    current: boolean;
  }>[]; // YYYY or YYYY-MM, precision retained
  education: Parsed<{ qualification: string; institution: string | null }>[];
};
```

**Changed on 1 Dec.** Reviews kept finding CV wording that made earlier word-list parsers count false
work or years, or show personal details. Text around a sentence, title or date can change what it
means, so more words couldn't fix this. "Done by others" can sit above "Built financial models", and
"Data Analyst, 2015 - 2019" might have been time spent caring for someone. **Stage A is matching on
skills experts confirm or enter, not automatic scoring of CVs.** Automatic evidence from CVs is
future work.

**Rules parser (`rules-v2`)**

1. **Skills and domains** come only from lists under headings we know. Items are separated by
   commas, semicolons, vertical bars or bullets, never "and" or "/". The **whole item** must be
   exactly one accepted spelling of a reviewed term, and the quote is only that item. Unknown items
   aren't saved. These are claims (`claimed`), with 0.95 confidence.
2. **If a list is unclear, stop.** "If it's unclear whose work it is, save nothing" comes before
   keeping other safe items. Apart from the learning rule, what the text says and its capital
   letters never decide how a list ends.
   - **What ends a list.** Only an exact known heading alone on its line, in any letter case, or
     the end of the file, is a clear end. `Domains: Banking` can start its own section, but isn't
     a clear end for the list above. Neither is an unknown heading.
   - **The first line has no bullet:** the list must be just that line, with a clear end. If
     any other line comes before that end, including a bullet, save nothing. This covers items
     split by commas, semicolons or vertical bars, below the heading or on its line. Lists that
     wrap save nothing. If the line ends with `.`, `!` or `?`, it's dropped. Punctuation can
     never keep a line.
   - **The first line is a bullet:** text straight after a bullet could be the rest of it. That
     bullet and everything after it are dropped, and earlier bullets stay, **whatever the text
     says**. Otherwise, someone whose bullet about their health wraps could lose more skills than
     other people. A bulleted sentence is one item, and can't change the others.
   - **Gaps.** A gap is a blank line, a line with only spaces, or a page break. After the first
     line, if anything but a bullet or a clear heading follows a gap, the **whole list** is
     dropped. This applies until the next clear heading, even if the list has already stopped.
     Later text never brings an item back. A gap before the first line, or with nothing after
     it, changes nothing. PDF and DOCX reading must keep gaps. **Check both before using
     this rule**, because losing a gap could save more.
   - **Empty items.** An extra comma, semicolon or vertical bar could mean an item is missing, as
     in `Audit, Excel,` or `| Audit | Excel |`. Without a bullet, save nothing from the list. In
     a bullet, save nothing from that bullet. Don't remove the extra separators first. An item is
     only empty if it has nothing but spaces. A vertical bar could come from a flattened table.
   - **Labels.** Any `label:` in a comma list ends it, whatever the label says. Items before it
     stay only if the list is one line with a clear end. `Python, Date of birth: …, SQL` and
     `Python, Team: Jira, SQL` both keep only Python. In a bullet, a label ends only that bullet.
     No accepted spelling has a colon, and a test fails if that changes.
   - **Learning.** Learning words end the list in both layouts, before the label rule. This can
     only save less. Some learning wording can be missed, and it doesn't need more words.
   - **Headings that drop the last item.** These could be the rest of the item above and change
     what it says: "Python" then "training" could mean they're learning it. Each one ends
     the list, with or without a gap, and drops only its last item: `training`, `courses`,
     `coursework`, `relevant coursework`, `courses and training`, `professional development`,
     `interests`, `hobbies`, `hobbies and interests`, `personal interests` and `objective`.
     Other known headings keep the last item. A gap before any known heading must give the
     same result as no gap. The rule to check every heading was approved at about 14:49 GMT on
     1 Dec. **The list wasn't approved then.** It was approved later that day, after about
     15:21. The parser and its author's notes had the same 11, but aren't separate proof.
     **Both reviewers must check every heading in both groups.**
   - **Excluded text.** After references, courses, interests or other excluded text, only an exact
     professional heading alone on its line can start a new section. `Skills: Python` can't.
   - **Known limits.** Text straight after the last bullet, such as "These are my manager's
     skills.", can leave earlier bullets as unconfirmed claims. In `- Audit`, `- Excel`, `foo`, a
     blank line, `- Python`, `bar`, Audit stays, because `bar` is straight after a bullet. A
     stricter rule could drop every skill for someone whose double-spaced bullets wrap. These
     claims don't score, and ops can see they aren't confirmed. Both reviewers must decide
     if this is acceptable. If either says no, read only lists that end at a known heading or
     the end of the file, after sending the results to the orchestrator.
3. **Some terms are never claims from a CV.** Even under a skills heading, their words could mean
   someone's own condition, treatment, care, study, device, breastfeeding or legal case. Leave out
   every accepted name for these 8 of 72 skills: clinical research, clinical trials, critical care
   nursing, litigation, nursing, oncology, patient recruitment and radiology. Also leave out these
   10 of 28 domains: cardiology, healthcare, immuno-oncology, infectious disease, legal, medical
   devices, mental health, neurology, oncology and pharmaceuticals. Experts can add them, and
   projects can ask for them. **Healthcare and legal experts lose the most from this**, so Stage A
   needs the "Add a skill or field" picker.
4. **Never read** profile text, sentences, jobs, employers, dates, years, schools or summaries.
   Nothing under references, courses or interests is read either. Years and jobs saved by older
   parsers aren't shown and don't count.
5. **A headline** must be exactly a reviewed job title on its own line above the first section, with
   no year in that part of the CV. Titles never show that someone did a job.
6. **Degrees** need a known subject or none. Save only the name, never the school or dates.
7. **Credentials** never score, and ops must always check the whole CV.
   - **A complete line.** Each line needs one credential, its own issuer, one full past date and
     held wording, and nothing else: `CFA, certified, CFA Institute, May 2019`. Two credentials
     can't share a line, so none of them is saved. Only the credential at the start is quoted,
     never its issuer. Otherwise, "CFA Institute" could add a CFA the person doesn't have.
   - **Issuers** are linked to each credential in `held.ts`. Credentials without a reviewed
     issuer, such as ACCA, CIMA, MD, PharmD, CPA and bar admission, are never read. The links add
     no new issuers, but were made from general knowledge. Four doubtful ones were removed on
     1 Dec: CPA to AICPA, ACA to ICAS, solicitor to The Law Society, and bar admission to the Bar
     Standards Board. **The Opus review must check every remaining link and its other names on
     the issuer's official page.** Remove any it can't verify, and count who loses out by country
     and profession.
   - **Dates** need a month and year, or a real day, month and year, such as `14 May 2019`. A
     year alone or `04/05/2019` isn't enough. Today counts, and with no day, so does the
     current month. Use the CV's saved acceptance time in UTC, not the clock. **Dates before
     1950 are refused**, because they could be a date of birth. This was a new decision on
     1 Dec. Later dates could be one too, so every other rule still applies. Both reviewers
     must check that the limit is fair to older experts.
   - **Nearby lines.** Read a credential only if every line so far in its section, and the next
     line, is clear. An unclear heading after the section counts as the next line. The wording
     rule was approved at 12:39 on 1 Dec: "Any unclear line could be a status." This exact method
     came later and wasn't part of that approval. The Opus review must check that it lets no
     status through, for every layout we accept. **If it can't be shown to be safe, save no
     credentials from CVs.** Don't add more patterns.
8. **Check older results again.** Keep a fact only if we'd read that same fact, with the same quotes
   in the same places, from that CV today, using its saved acceptance time. That reading is a
   required input to `checkEvidence`, so the clock is never used by mistake. If any quote fails,
   drop the fact. Live skill and domain quotes always come from checking the current CV, never
   from what's saved. **The approved work below isn't built yet, and must be in before handover:**
   - Use the same check for credentials, education, headlines and unconfirmed claims in profiles,
     ranking and reviews. A CV fact must come from the current ready CV. Checking only the
     quote's words isn't enough: `PMP, certified, CFA Institute` could leave a false CFA.
   - Never show, review or use years from a CV, even checked ones, or credentials of unknown
     origin. A refused fact can't come back through a core column.
   - Application evidence hides credentials unless that application used the current CV.

**Personal details.** Exact reviewed items are what keep them out. `hasExcludedDetail` is an extra
check that can miss things. Nothing is safe only because it passes, and it never decides which
other list items are kept. Summaries are never saved from a CV or returned. Headlines that aren't exactly a reviewed
title aren't returned either. Values already in the core profile aren't changed. The original text
stays in the saved CV, which an authorised person can open.

**Instruction warnings** can miss text, aren't a security check, and are only for ops to see. They
never change a score, filter, order or decision.

**Known limits.** Many ordinary CVs will give few or no claims. Lists with one term per line and no
bullets, comma lists that wrap, and `Skills: …` followed by `Domains: …` all lose items, and many
CVs could use these layouts. **This isn't useful CV intelligence by itself.** Always show how much it
finds next to its safety results. An empty result isn't a pass. Count each kind of miss separately:
labels, wrapped text, unknown headings, headings with items on the same line, gaps, mixed lists,
empty items, vertical bars, last items lost to headings, plain lists, removed terms and credentials. Don't change the parser just to increase those counts. If
the locked set and demo CVs show that it finds almost nothing, Emmanuel decides whether to keep
automatic claims or use only facts that experts enter. Five ordinary phrases in the privacy tests
aren't exact terms, so they're missed. Some real titles are missed too.

### Term list

`taxonomy-v1` is a reviewed TypeScript file of about 120 healthcare, finance, legal and general
terms, including all seeded tags. It stores each term's type, lower-case name, aliases, broader terms
and related terms. Tests reject duplicates, loops and broken links.

`credit(required, held)` is:

- **1** for the same term or a narrower one. Oncology meets a healthcare requirement.
- **0.5** for a broader or directly related term. Related links are followed for one step only.
- **0** otherwise. Related credentials always get 0.

Only terms in this list can be matching rules (see §7). A name with another common meaning isn't in
the list. "GCP" is also Google Cloud Platform, so the term is "good clinical practice". Some terms
are never claims from a CV, but still work as rules and entered facts (see "Rules parser").

### Field ownership and merging

| Owner        | Core profile columns it writes                                                                                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Strand 2** | `headline`, `summary`, `years_experience`, `skills`, `domains`, `parsed_cv`, `parsed_cv_at`, `embedding`, `embedding_model`, `embedded_at`                                                 |
| **Strand 1** | `legal_name`, `phone`, `country_code`, `timezone`, `linkedin_url`, `hourly_rate_minor`, `rate_currency`, `weekly_hours_available`, `pool_status`, `details_completed_at`, **`cv_file_id`** |
| **Database** | `user_id`, `role`, `phone_normalized`, `created_at`, `updated_at`                                                                                                                          |

The lists don't overlap. Core seed and erasure code are the agreed exceptions. `profile_fields` also
stores `credentials`, `experience` and `education`, which are copied to `parsed_cv`. It has one row per
field. Lists keep per-item origin, source parse, evidence, confidence and check date, including experience
and education. A list merge preserves those properties for unchanged items. An expert-created item
has expert provenance, while confirmation records a check date without changing its origin.

A field is **protected** if the expert entered, edited or confirmed it, or if a core value has no
field row or doesn't match its row. In that last case, save the core value as `unknown` and treat it
as protected, but unchecked. Its label is "Source not recorded".

| Current value          | Newest successful CV         | Result                                      |
| ---------------------- | ---------------------------- | ------------------------------------------- |
| None                   | Has a value                  | Save it as `cv`, unchecked                  |
| From a CV, unprotected | Different value / no value   | Replace it / keep it, showing its source CV |
| Protected              | Same value after normalising | No change                                   |
| Protected              | Different value              | Keep it and add an open suggestion          |

**Skills and domains work one term at a time.** The table and the missing-value rule below don't
apply to them. `mergeClaims` keeps every fact the expert entered, confirmed or removed. It drops
undecided claims from the old CV and adds new ones. A decision is never moved to another term. If a
term is renamed or can't come from a CV, its confirmation stops counting. `removedAt` in the saved
fact marks a removal. The core columns have only tags that count, plus existing tags with an unknown
source. Those stay so nothing an expert entered is lost, but they never score. Always start changes
from `currentTags`, which also keeps removals if the column was changed outside Talent. **A fact
counts only if the expert entered it or confirmed it from a CV, and hasn't removed it.**
`countsTowardsScore` is the only check for this. Use it for ranking, filters, required rules,
embeddings and analysis.

A missing value leaves published facts in place. A cleared field stays protected. Any attachment
change expires all earlier open suggestions, including when the new CV omits a field or agrees
with it. Bind decisions to the current revision, current parse and exact open suggestion ID and
recheck all three under the expert lock. Bump the revision for attachment-driven suggestion
invalidation and each visible mutation. Report `stale_revision` on stale decisions. Only a
successful current parse may create new suggestions, and only an expert may accept them.

Use [`DemoHook`](../../../apps/api/src/core/hooks.ts) to supply synthetic bytes before foundation
materializes final objects, and verify parsed seed facts after core seed. Reset is repeatable,
uses the real extractor/parser and opens evidence from those same final bytes.

## 6. CV analysis (Stage B)

Analysis uses only:

- the **saved text and parse result for that application's CV**; and
- the published job's `skills` and `domains`.

Saved job rules and application credentials are deferred, because ops has no screen for them.

| Status        | Rule                                                                                                                              |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| **Met**       | Not used for now. A claim from a CV can't prove work, even if it was confirmed later                                              |
| **Unclear**   | Credit of 0.5 or 1 from a claim in this application's CV, or incomplete coverage                                                  |
| **Not found** | No relevant term in the parts we read, when all the text was read. It doesn't mean they don't have it. The API value is `missing` |

Use only this application's own CV. The live profile, including confirmations from another CV, is
shown separately and **never changes a status**. Statuses never change order, filters or decisions.

**There is no saved analysis state, job, attempt count or claim.** Each view calculates the result
from one database statement. Its response state is `no_cv`, `not_read`, `processing`, `failed`,
`erased` or `ready`. It is `ready` for both `ready` and `superseded` parses. `failed` includes the
parse failure code, and retries use the parse limits. A deleted file or erased expert gives `erased`.
Refreshing recalculates everything, so there's nothing to recover. If saved data is invalid, show
"Evidence unavailable", log only the parse ID, and don't guess. A response includes the parser,
term-list and analysis versions.

Experts see their own checklist without ops notices, and it can be switched off in one setting
(default: on). Viewing it never changes an application or records an analysis event.

## 7. Matching (Stage A)

### Requirements

Ops can save rules for a project. If none are saved, its `required_skills` and `required_domains` are
used as **required**. They affect the score but don't exclude anyone.

```ts
type Requirement =
  | { id: string; kind: 'skill' | 'domain'; tag: string; importance: 'required' | 'preferred' }
  | { id: string; kind: 'credential'; tag: string } // always needs an ops review
  | { id: string; kind: 'min_years'; value: number } // 1..20, score target only
  | { id: string; kind: 'min_weekly_hours'; value: number }; // 1..80, always a filter
```

There can be up to 30 rules, no repeated tags within a kind, and one of each numeric kind. Saving
needs the current revision. **Skills and domains only affect the score. They are never filters.**

**Rules can only use terms from the reviewed term list.** No filter can catch every personal
detail, so an open text rule could rank people by who they are. Terms must also pass the
text checks. This applies when rules are saved and every time they're read, including a
project's own tags and rules that are already saved.

- **A new rule with an unknown term** isn't saved. Ops see that the term isn't on the list
  yet, and that they can pick a listed term or ask the Aptura team to add it. For now, adding
  one is a reviewed code change. There's no button for it, because it wouldn't do anything.
  Letting ops suggest terms for review is a later step. Never put a rejected term in
  logs, events or error messages.
- **A saved or project skill or domain we don't know** is left out of the score, and ops see
  how many were left out.
- **A saved credential rule we don't know** stops ranking, and reading, previewing or saving
  that project's rules, with `unknown_credential_rule`. The rule is kept, because dropping it
  would remove a check. The page must explain that nobody can be ranked yet, and that
  the Aptura team needs to add the credential to the list or correct the saved rule. Both
  are reviewed changes.
- **Other names** for a term use its standard name. Repeats become one rule, which
  stays required if any of them was.

### Who is considered

By default, this is every expert with a `ready` or `staffed` application. Ops can also include
people with one from `submitted` to `onboarding`, labelled "Onboarding not finished". `rank` always
uses the default. Everyone else can be found in search, and isn't listed under **Doesn't meet a
rule**. Being considered doesn't mean someone can be staffed. Only `StaffingService` decides that.

### Filters and checking

If any filter fails, the person is under **Doesn't meet a rule**. Otherwise, if any is unknown, they
are under **Needs checking**. People who pass every filter are **Ranked**.

| Filter              | Pass                                                                                                         | Fail                                                                     | Unknown                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| Account and pool    | Both are active                                                                                              | Otherwise                                                                | Never                                                                              |
| Current project     | Not already assigned                                                                                         | Already assigned                                                         | Never                                                                              |
| Availability        | Free hours are above 0 and meet any minimum. With no minimum, unknown hours also pass if no failure is known | The exact hours or their upper limit are 0 or less, or below the minimum | There is a minimum and hours are unknown, and the upper limit does not rule it out |
| Required credential | **Ops accepted** the current evidence                                                                        | Ops rejected the current evidence                                        | Not listed, or not reviewed                                                        |

`free hours = weekly_hours_available - active assignment saved terms hours`. Read saved hours
from `project_assignment_terms.hours_per_week`. A missing legacy terms row or null hours is
unknown, as is a missing weekly total. If assignment hours are unknown, subtract known assigned hours from the weekly total to find an upper limit. Use it to exclude someone who has no free hours or cannot meet the minimum. Keep exact free hours unknown. **Task and case work often has no
weekly hours, and we never work them out from pay.** This filter is only for ranking. Strand 1
checks capacity itself when someone is invited or assigned.

**How unchecked facts are used:**

| Fact                                                           | Search                                                            | Score                                     | Required credential          |
| -------------------------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------- | ---------------------------- |
| Unchecked known skill or domain                                | Yes, labelled                                                     | Yes with attributable evidence, labelled  | Doesn't apply                |
| Unchecked years                                                | Not used                                                          | Yes, labelled                             | Doesn't apply                |
| Unchecked unknown tag                                          | Structured skill filter only when backed by attributable evidence | Never, because rules only use known terms | No                           |
| Credential from a CV, whether or not the expert has checked it | Yes, labelled                                                     | Never scored                              | **No, until ops reviews it** |

**(call)** An expert can't meet a required credential just by checking their own claim. Ops must
review its evidence. "Evidence reviewed by ops" doesn't mean a regulator confirmed it.

### Resolving Needs checking

Each reason has a specific action:

1. **Credential listed, but not reviewed.** Ops opens the quote and CV, then chooses **Evidence
   supports it** or **Evidence doesn't support it**. They can undo either choice.
2. **Credential not listed.** There's nothing to accept. The expert can add it in a new CV or, in
   Stage B, on their profile. Ops can also change the rule. A fact the expert typed has no CV
   quote, so ops can review that claim, but the screen says "No document evidence".
3. **Hours unknown.** The expert updates their hours through Strand 1, or ops changes the rule.
4. **Rule no longer needed.** Ops changes or removes it. This applies to everyone, so the editor says
   how many considered people will move between groups before ops saves.

A credential review is saved for that expert and credential, so it also applies to other projects. It
is linked to a hash of the fact, its quotes, where it came from and its source CV. **If any of those
change, the review no longer counts** and the person returns to Needs checking. The browser sends the
hash it showed. Under the expert lock, the server checks that it's still current and gives
`fact_changed` if not. Each decision or undo adds a row, and the latest row for that hash counts.
Reviews have no free-text note. The ops person, decision and time are recorded without changing the
profile, application or assignments.

### Score (`match-v1`)

Each part has a value `v` from 0 to 1 and a weight `W`.

| Part          | `W` | `v`                                                                    | Missing data                      |
| ------------- | --: | ---------------------------------------------------------------------- | --------------------------------- |
| Skills        |  40 | `sum(w * best credit) / sum(w)`; required `w = 1`, preferred `w = 0.5` | No tags = 0 and shown as a gap    |
| Domains       |  20 | The same formula, using domains                                        | No tags = 0 and shown as a gap    |
| Experience    |  10 | `min(years / target, 1)`                                               | Unknown = 0, with an evidence gap |
| Past scores   |  20 | `(sum(score / 100) + 0.5) / (n + 1)`                                   | No known scores: `n = 0`, so 0.5  |
| Past projects |  10 | `(sum(outcome) + 0.5) / (n + 1)`                                       | No counted projects: 0.5          |

```
A      = parts that apply to this project
raw(c) = 100 * W(c) * v(c) / sum(W in A)
score  = sum(raw(c) for c in A), rounded to 9 decimals, then half up to 1 decimal
```

Skills, domains and experience apply only if the project has that kind of requirement. Past scores
and past projects always apply. The extra 0.5 acts as one neutral result, so a missing past outcome has a neutral contribution and recorded outcomes are smoothed.

Only facts the expert entered or confirmed count (see section 5). The weights haven't changed.
**Unknown years score 0, so people whose years are known can rank higher.** The reason says their
years aren't confirmed, never that they have no experience. There's no way to enter years in Stage A.
Until experts confirm or add skills and fields, those parts also score 0. The number of unconfirmed
claims never breaks a tie.

**Past scores**

1. Relevant assessments come from the `assessment` and `project_test` steps of this project's
   published and closed jobs, plus active project requirements in Stage B. **If there are
   none, every expert gets 0.5 and the reason says so.** Other assessments are never used instead.
2. Select the original decision for each kind using the reconciliation rules. Take the highest
   decided attempt number and compare its decision time to the baseline, preferring the attempt on a tie.
3. Across kinds the later exact database time wins. On a tie, `project_test` wins. Future and
   expired decisions still win this selection and rule out using older results.
4. Count the score only if a valid saved result matches the winning source, the decision is at or
   before `asOf`, and the expiry is null or strictly after `asOf`. Missing, invalid, unmatched or
   out-of-date results are treated as having no result. A matching current result with a null score
   is shown as "Score not recorded". Unknown scores are left out of `n`.

**Past projects**

- Only count projects that share a skill or domain with this one (credit of 1 in either direction),
  plus past work on this project.
- Completed work and `project_ended` count as 1, active work on another project as 0.75, and removal
  for `performance` as 0. Per project select the latest eligible stint by lifecycle time (`ended_at` if ended, `assigned_at` if active), then assignment ID descending. Excluded removal
  reasons never supply a candidate stint. Count each project once.
- **Don't count removals for `availability`, `expert_request`, `integrity` or `other`.** The first two
  may relate to health or caring. Integrity findings must not automatically change a score (rulings,
  section 6). `other` is too vague. Never read removal notes.

**Points.** Change each part's raw points to tenths and round down. Give the remaining tenths to the
largest remainders, using table order for ties. **The points shown always add up to the score.** With
fixed requirements, adding a skill to an expert never lowers their score. Adding a new requirement
might.

**Order.** Sort by unrounded total (to 9 decimals), skills value, then past-scores value, highest
first. If still tied, use `sha256(projectId + ":" + expertId)`, lowest first. This is stable without
favouring older accounts or particular names. Text, models and embeddings never affect the score.

### Worked example

The project requires financial modelling and valuation, and prefers Excel. It needs finance, has an
8-year target, and its job uses two assessments. This example includes a Stage B project-test result.

Dana (made up) has:

- **Skills:** financial modelling (confirmed) and M&A (confirmed, related to valuation). Excel isn't confirmed.
- **Domain and experience:** finance (added by Dana), and 6 years she entered. This shows the maths;
  there's no way to enter years in Stage A.
- **Assessment A:** an older valid `assessment` result of 70, and a newer valid `project_test` result
  of 84. **Only 84 counts.**
- **Assessment B:** the newest valid result has no score. **It's unknown and left out.**
- **Past projects:** one related project was completed. They left another because of availability,
  which isn't counted.

| Part          | Calculation                                       |   Points |
| ------------- | ------------------------------------------------- | -------: |
| Skills        | `(1*1 + 1*0.5 + 0.5*0) / 2.5 = 0.60`; `40 * 0.60` |     24.0 |
| Domains       | `1 / 1 = 1`; `20 * 1`                             |     20.0 |
| Experience    | `6 / 8 = 0.75`; `10 * 0.75`                       |      7.5 |
| Past scores   | `(0.84 + 0.5) / (1 + 1) = 0.67`; `20 * 0.67`      |     13.4 |
| Past projects | `(1 + 0.5) / (1 + 1) = 0.75`; `10 * 0.75`         |      7.5 |
| **Score**     | All parts apply, so the weights add up to 100     | **72.4** |

Adding the old 70 would yield `20 * (0.84 + 0.70 + 0.5) / 3 = 13.6`. Treating the missing
score as zero would yield `20 * (0.84 + 0 + 0.5) / 3 = 8.933…`, displayed as 8.9. Neither input
is eligible. Without experience, scale `[24, 20, 13.4, 7.5]` by `100/90`: raw
`[26.666…, 22.222…, 14.888…, 8.333…]` sum to `72.111…`. Apportion tenths to
`[26.7, 22.2, 14.9, 8.3]`, for **72.1**. With all parts applicable but no facts the new baseline
is `0 + 0 + 0 + 10 + 5 = 15`. With no requirements the two applicable parts give
`100 * (20 * 0.5 + 10 * 0.5) / 30 = 50`.
On an eight-year target unknown years give `10 * 0 = 0`; three years give `10 * 3/8 = 3.75` raw.
A required CFA credential changes Dana's group until reviewed. Her score stays 72.4.

### Reasons

Each contribution records its component, eligible evidence or neutral prior, value, raw and
apportioned points. Allocate displayed tenths by component (§7), then across its contributing
records by largest remainder, using stable keys for ties. `RankReason.weight` carries the displayed
points. Keep missing-score and experience gaps as zero-point records distinct from the 0.5
priors in past performance components. Report provenance and check status. Reject nonfinite
or out-of-range numbers at input boundaries rather than clamping corrupt inputs. `rank` returns
ranked people only, default and maximum 50 per request.

Reasons say "Confirmed by the expert, not checked by Aptura", "Added by the expert, not checked by
Aptura", "Mentioned in the CV, not confirmed, so not counted" or "Source unknown, so not counted".
They never say someone doesn't have a skill or experience, and they don't include quotes.

### One point in time and paging

Use `readNewestAssessmentDecisions` to read original decisions and check their saved results
in one query per batch. Read the ranking's rules, candidate facts and results in one
repeatable-read snapshot.
Left join `project_assignment_terms` by assignment ID. S1 A1S defines the production relation
with assignment ID as its key and nullable `hours_per_week`. S1 A8 writes it with the
assignment. T5b supplies the standalone SQL binding with the same row shape before A7/A8,
so the query and null semantics stay the same at merge. Include saved hours in the facts
digest. Use the shared V1–V12 [result examples](../../../packages/db/src/testing/result-examples.ts).
In B consume `activeProjectTestRequirementsSql` over S1 B2's `project_test_requirements` from
the requirements, phase and access slice.

Take `asOf` from the first statement's `statement_timestamp()`. Recheck result validity on later
pages using the fresh snapshot's clock. Authenticate and bind the cursor to project,
group, options, versions, page size, last ordering key, `asOf`, and a SHA-256 digest of all eligible
traversal facts and rules in canonical ID order. Include membership, evidence, saved result IDs,
the newest original decisions and their exact times, and whether each has a matching saved result,
even when that result is out of date. Return `results_changed` after any digest change or 30 minutes. Validate scope and reject
future or malformed cursors. Use the server's config-backed keyed MAC with a separate talent
cursor purpose. Staffing checks are live and separate.

Stream the statement's rows in expert ID order via the database driver's statement cursor. Fold
the digest and group counts incrementally and keep only the next page-sized heap beyond the
ordering key; stream or group child facts per candidate with indexed joins. Score once per
candidate per request using the same pure scorer for `rank` and `list`. Validate the full digest
before releasing a row. Work grows with the pool, memory with a candidate and page. Validate
plans with a synthetic pool over 25,000, including more than 500 distinct result owners.
`ranking_too_large` is the registered refusal for an explicit deployment resource bound, never
a partial ranking or a fixed candidate-count limit.

### Pay

Keep pay outside scoring, filters, sorting and search. Show only Strand 1’s terms at
assignment or invitation (§4). Expected rates stay hourly. Listings support hour, task and
case in Stage A. Any later comparison requires the same unit and currency. For other pairs,
show “Pay can’t be compared” without conversion.

## 8. Search (Stage B)

### Index contents

**The embedding contains only standard terms from our term list**, from attributable or expert-confirmed taxonomy facts in skills, domains and credentials.
Do not rescan headlines, job titles, employer names or raw CV text. It has no free text, unknown tags, names, employers, schools or
places. The text index contains:

- **Weight A:** standard terms and their aliases.
- **Weight B:** unknown skill tags only if the **expert checked them** and they pass the text checks.

Name search uses `users.full_name` separately. Names are never in the text index or embedding.

`local-concept-v1` gives each known term its own weight of 1, broader terms 0.5 and related terms
0.35. SHA-256 chooses four signed dimensions per term out of 1024, and the vector is scaled to length

1. With no known terms, the embedding is `null`, not zero. The screen calls this a **built-in term
   list**, not AI.

### Index states

There is one `expert_search_documents` row per expert. `talent.index_expert` contains `{expertId,
generation}`. A generation is one exact source hash, index version and embedding model.

| Current state                     | What happens                                            | Next state                                |
| --------------------------------- | ------------------------------------------------------- | ----------------------------------------- |
| No row, or the target changed     | `requestIndex` finds something to do                    | `queued`, generation + 1, 0 of 5 attempts |
| Same target, in any saved state   | `requestIndex` runs again                               | **No change and no new job**              |
| `queued`, or expired `processing` | A worker claims the same generation, with attempts left | `processing`                              |
| `processing`                      | Index and vector saved / only no known terms or tags    | `ready` / `empty`                         |
| `processing`                      | Error with attempts left / none left                    | `queued` after a delay / `failed`         |
| `queued`, or expired `processing` | No attempts left                                        | `failed`                                  |
| Any                               | The expert's data is erased                             | Row and embedding deleted                 |

`ready`, `empty` and `failed` are final for that generation. **A new message, sweep or restart never
resets its attempts.** Only a change to the source, index version or model starts new work. `failed`
experts can still be found by name and by structured filters that use live data. Text and related
searches use only `ready` rows from the current generation, so old data never appears while a new
index is being built.

`requestIndex` runs under the expert lock, in the same transaction as the profile change, generation
update and `enqueueInTx`. This prevents two sweeps from queuing the same work. Claims, database time,
the 90-second lease, tokens, delays, late-save checks and waking work the same way as parsing. The
worker reads the source under the claim's expert lock, then calculates outside the transaction. The
finish step takes the expert lock, checks the claim, generation and source again, and updates the
index and embedding together. A changed source starts a new generation instead of saving.

Startup and one-minute repair sweeps use a saved position and handle up to 100 rows. A rollout
backfill uses its own durable high-water mark and bounded batches of 100, schedules consecutive
batches with backpressure from the queue, and resumes at its saved keyset after a crash. At most
one pass runs per hook across workers. Profile writes enqueue new generations as they happen, so
changes behind the cursor are covered. Report backlog until the rollout reaches its high-water mark. For missing or old
rows, each expert gets their own transaction, with **the expert locked first**. This also indexes
seeded experts automatically. They compare source hashes, so saving an embedding can't cause an
endless loop through the profile's `updated_at`.

### Query

`search.run` is a **POST mutation**, because its text might be personal. It accepts 200 characters at
most and records nothing. Local query embedding happens before the database transaction.

One SQL statement applies the same filters to these lists, then reads all displayed facts:

- **Name:** a trigram match for 3 or more characters, with `%`, `_` and `\` escaped.
- **Text:** [`websearch_to_tsquery`](https://www.postgresql.org/docs/current/textsearch-controls.html),
  plus aliases and narrower terms passed as parameters.
- **Related:** cosine distance for the current model, with at least 0.25 similarity.

Each list returns up to 200 people. RRF adds `1 / (60 + rank)` and breaks ties by expert ID.
For lists [A,B] and [B], B gets `1/62 + 1/61 = 0.032522474…` and A `1/61 = 0.016393…`.
When A and B each appear first in distinct lists, both get `1/61`. Deduplicate each list before assigning ranks.

Related search compares exactly at 5,000 filtered candidates or fewer. Above that, use HNSW
with `SET LOCAL hnsw.ef_search = 200` and `hnsw.iterative_scan = relaxed_order`; enforce strict
cosine order with deterministic ID ties on the retrieved set. If approximate retrieval
underfills the eligible result window, run exact search in the same statement or a
`REPEATABLE READ READ ONLY` transaction established before any candidate queries. Use a bounded
`LIMIT 5001` probe. Verify with `EXPLAIN (ANALYZE, BUFFERS)` that the production-shaped filtered
query uses HNSW and that selective underfill falls back to exact. Target recall@20 ≥0.95 against
exact results. Keep the full timing benchmark in C.

**Filters:** skills/domains (any or all, including narrower terms), minimum score on a chosen
assessment or any, past project, pool/application status and minimum free hours. Different filters
combine with AND. Unknown hours cannot meet a minimum. Anonymized and deactivated experts are
excluded. For the score filter, pick one newest current result per assessment using §7, then
require a passed result with a known score meeting the minimum. Use shared SQL from Stage A.

Both text and filter-only searches bind all pages to a snapshot version using §7's `asOf`, fresh
facts digest and expiry rules. Filter-only traversal streams descending expert IDs and fingerprints all eligible members and
displayed facts, with bounded page memory. Query traversal binds a digest of the full
ordered fused window and its supporting facts and a keyed normalized query fingerprint. It returns at most
600 matches. An edit, erasure, newly qualifying member or applicable expiry requires restart even
if it would affect only an unseen page. Validate new score eligibility with the same fresh-clock
shared SQL comparison as ranking. Recompute the version and page from one snapshot. Never
return search text in a cursor. Default page size 25, maximum 50, counts shown up to “1,000+”.
Explain whether each match came from a name, word, tag or related term and identify check status.

## 9. API and jobs

Inputs, saved JSON and cursors use strict Zod schemas. **The server checks the role and ownership for
every read and write.** `E` means an expert acting on their own data. `O` means ops. An expert gets
`not_found` for anyone else's record. Responses list their fields explicitly, so ops-only data can't
reach experts by accident.

| Stage | Procedure                                                         | Who   | Input -> result                                                                                                       |
| ----- | ----------------------------------------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------- |
| A     | `profiles.getMine` query                                          | E     | `{}` -> fields, sources, selected CV status, differences and revision                                                 |
| A     | `profiles.retryMyParse` mutation                                  | E     | `{parseId}` -> status                                                                                                 |
| A     | `profiles.getForOps` query                                        | O     | `{expertId}` -> profile, sources and CV states                                                                        |
| A     | `profiles.applicationEvidence` query                              | O     | `{applicationId}` -> exact CV state and evidence, and a separate live profile                                         |
| A     | `profiles.retryParse` mutation                                    | O     | `{parseId}` -> status                                                                                                 |
| A     | `profiles.openCv` mutation                                        | O     | `{parseId}` or `{applicationId}` (exclusive) -> 60-second link                                                        |
| A     | `profiles.getCvText` mutation                                     | O     | `{parseId}` -> text                                                                                                   |
| A     | `matching.list` query                                             | O     | `{projectId, group, includePipeline, cursor?, limit}` -> page, counts, `asOf`, rules                                  |
| A     | `matching.getRules` query                                         | O     | `{projectId}` -> rules, source and revision                                                                           |
| A     | `matching.previewRules` query                                     | O     | `{projectId, items}` -> how many people would move between groups                                                     |
| A     | `matching.saveRules` mutation                                     | O     | `{projectId, expectedRevision, items}` -> revision                                                                    |
| A     | `matching.reviewCredential` mutation                              | O     | `{expertId, tag, factHash, decision}` (`accepted`, `rejected` or `undone`) -> current review                          |
| A     | `matching.checkStaffing` query                                    | O     | `{projectId, expertIds}` (1–50) -> one result per person                                                              |
| A     | `matching.assign` mutation                                        | O     | `{projectId, expertId, expected, override: null}` -> `StaffingOutcome`. S1 owns capacity overrides                    |
| B     | `matching.invite`, `matching.inviteBatch`, `matching.assignBatch` | O     | Shared inputs excluding session actor. Batch limits and per-expert expectations in §4 -> `StaffingOutcome` per expert |
| B     | `profiles.saveFields`, `profiles.confirm` mutations               | E     | `{expectedRevision, ...}` -> revision                                                                                 |
| B     | `profiles.resolveSuggestion` mutation                             | E     | `{suggestionId, expectedRevision, decision}` (`keep`, `replace` or `add`) -> revision                                 |
| B     | `profiles.analysis` query / `profiles.myAnalysis` query           | O / E | `{applicationId}` -> state and checklist                                                                              |
| B     | `search.options` query / `search.run` **mutation**                | O     | Filter options / `{text, filters, cursor?, limit}` -> page                                                            |

Uploads use the foundation file API, then Strand 1's `attachCv`. **Strand 2 has no upload or attach
API.** `rank` and `matching.list` use the same facts and scoring function. `matching.list`
returns the rules from the ranking snapshot. The results page shows those rules from page 1.

For an application, authorize ops access and resolve the exact saved CV even before a parse
exists. Otherwise authorize a parse-scoped view. Verify current account, same owner, file kind and
confirmed final key. Audit `file.viewed { fileId, purpose }` with `cv_original` before signing
outside the transaction. Recheck authorization and the identical file/key after signing under
the user locks, before returning the link. Treat that recheck as the authorization point. If erasure won, return `cv_not_available`
with no link.
Already issued bearer links may work until object deletion or their 60-second expiry, whichever
comes first. `getCvText` uses the same authorization with a parse and purpose `cv_text`; return
saved text only. An audit failure releases neither view.

| Job                             | Payload                  | Why running it twice is safe                               |
| ------------------------------- | ------------------------ | ---------------------------------------------------------- |
| `talent.parse_cv`               | `{parseId}`              | Saved state, attempts, claim token and selected-file check |
| `profile.parse` (old jobs only) | `{expertId, fileId}`     | One parse row per file. It never parses a file itself      |
| `talent.index_expert` (Stage B) | `{expertId, generation}` | Saved generation, attempts and claim                       |

Payloads are checked when queued and handled. An invalid payload fails with a fixed code and doesn't
log its values. Worker startup and one-minute recovery use T5b's hooks.

## 10. Data

Strand 2 owns `packages/db/src/schema/talent.ts`, `packages/db/src/schema/talent-search.ts` and their migrations, using T5b's way to export them.
Core tables don't change. Every foreign key has an index and delete rule.

| Table                           | Columns that matter                                                                                                                                                                                                                                                                              | Rules                                                                                                                                                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **A** `talent_profiles`         | `expert_id` PK, `revision`, `updated_at`                                                                                                                                                                                                                                                         | Expert FK cascades. Revision is at least 0                                                                                                                                                                   |
| **A** `cv_parses`               | `id`, `expert_id`, `file_id`, `upload_order`, `status`, `failure_code`, `attempts_used`, `attempts_allowed`, `manual_retries`, `next_attempt_at`, `lease_token`, `lease_expires_at`, `woken_at`, `accepted_at`, `parser_version`, `text`, extraction coverage, `truncated`, `result`, timestamps | Expert and composite owner/file FKs restrict. Unique `(expert_id, file_id)`, `(expert_id, upload_order)` and `(id, expert_id)`. Checks for attempts, 0–2 retries, claims, and which data each state can hold |
| **A** `cv_work_grants`          | `id`, `expert_id`, `parse_id`, `kind` (`initial` or `retry`), `created_at`                                                                                                                                                                                                                       | Composite parse FK cascades. Index `(expert_id, created_at)`                                                                                                                                                 |
| **A** `profile_fields`          | `expert_id`, `field`, `value`, `origin` (`cv`, `expert` or `unknown`), `source_parse_id`, `confirmed_at`, `evidence`, `confidence`                                                                                                                                                               | PK `(expert_id, field)`. Composite FK to the same expert's parse. `cv` needs a parse                                                                                                                         |
| **A** `profile_suggestions`     | `id`, `expert_id`, `parse_id`, `field`, `status`, `decided_at`                                                                                                                                                                                                                                   | Unique `(parse_id, field)`, and one open suggestion per `(expert_id, field)`. Composite parse FK                                                                                                             |
| **A** `project_match_rules`     | `project_id` PK, `items`, `revision`, `updated_by`                                                                                                                                                                                                                                               | FKs restrict                                                                                                                                                                                                 |
| **A** `credential_reviews`      | `id`, `expert_id`, `tag`, `fact_hash`, `parse_id` (can be null), `decision`, `reviewed_by`, `created_at`                                                                                                                                                                                         | Rows can only be added in app code. Composite parse FK. Index `(expert_id, tag, fact_hash, created_at, id)`                                                                                                  |
| **A** `talent_sweep_positions`  | `name` PK, `position` uuid                                                                                                                                                                                                                                                                       | Saves each sweep's position                                                                                                                                                                                  |
| **B** `expert_search_documents` | `expert_id` PK, `generation`, `target_hash`, `index_version`, `model`, `status`, attempt, claim and wake columns, `text_a`, `text_b`, generated `tsv`                                                                                                                                            | Expert FK cascades. Attempts are 0–5. GIN index on `tsv`                                                                                                                                                     |

Use the final T2 `files_id_owner_unique` key for `(file_id, expert_id) → files(id, owner_user_id)`.
The service still checks ownership and state on creation, claim, finish and view. Keep
suggestions in `open`, `kept`, `replaced`, `added` or `superseded` states. JSON stores
nested values read in full, including item provenance. Keep query filters in indexed columns.

## 11. Events, errors and logs

Strand 2 registers only these events. Each has one strict schema and is saved in the same transaction
as its change:

| Event                             | Subject              | Payload                                                  |
| --------------------------------- | -------------------- | -------------------------------------------------------- |
| `cv_parse.queued`                 | `cv_parse`           | `fileId`, `uploadOrder`, `retry`                         |
| `cv_parse.completed`              | `cv_parse`           | `fileId`, `uploadOrder`, `fieldCount`, `suggestionCount` |
| `cv_parse.failed`                 | `cv_parse`           | `fileId`, `uploadOrder`, `failureCode`                   |
| `cv_parse.superseded`             | `cv_parse`           | `fileId`, `uploadOrder`. **Not for notifications**       |
| `profile.updated`                 | `profile`            | `revision`, `fields`, `source` (`cv` or `expert`)        |
| `profile.confirmed` (B)           | `profile`            | `revision`                                               |
| `profile_suggestion.resolved` (B) | `profile_suggestion` | `parseId`, `field`, `decision`                           |
| `match_rules.updated`             | `project`            | `projectId`, `revision`, `ruleCount`, `credentialCount`  |
| `credential.reviewed`             | `credential_review`  | `reviewId`, `decision`                                   |

Use registry ID fields, a closed field list, signed integer `uploadOrder` for historical rows,
and nonnegative integer counts.
Payloads never contain a tag, quote or hash. `match_rules.updated` has no expert. All the others do.
`credential.reviewed` is ops-only. We ask Strand 1 to add only safe `cv_parse` and profile events to
the expert history list, and never `superseded`. We use the foundation's `file.viewed` and Strand
1's `expert.cv_attached` without registering them again. **`cv.viewed` isn't used.**

Use the foundation `AppError` registry with lowercase wire reasons `stale_revision`,
`fact_changed`, `results_changed`, `ranking_too_large`, `unknown_term`, `unknown_credential_rule`,
`retry_not_allowed`, `daily_limit`,
`cv_not_available` and `staffing_unavailable`. Use reason-specific approved details only,
including `revision` or `retryAt` where relevant. Preserve standard transport codes and add
`SERVICE_UNAVAILABLE` where required. Attach at the daily limit succeeds with a failed parse;
a rate-limited retry returns `daily_limit`. Use `consumeRateLimit` for enabled writes with
server-derived user and item keys after authorization, alongside durable quota/state checks.

Our logs have only IDs, fixed codes, durations and counts. Errors thrown to the queue use fixed
messages. Tests send real HTTP requests and check captured API **and worker** logs for CV text,
quotes, search text, request bodies, file names, storage keys, signed URLs and raw errors.

## 12. Security, erasure, fairness and tests

**Untrusted CVs.** A CV never runs code or sets a status, score or instruction. With no AI provider,
there is no model to attack. Instruction-like text gets the same neutral notice used elsewhere,
shown only to ops. It isn't evidence and doesn't affect a score, rank or integrity signal. Repeating
a keyword gives no extra points. Withhold unverified visual spans from facts and show partial coverage. Ops can compare evidence
with the original CV.

**Erasure.** We add one module step to the shared process. That process takes the expert lock,
runs every step in one transaction and records `user.erased`. Our step:

- sets parses to `erased` and removes text, results, extraction coverage, errors and claims
- deletes field values, suggestions, credential reviews, search rows, profile rows and work grants

Core erasure clears the embedding and other core fields. A safe parse tombstone with IDs, state and upload order
stays, because applications may point to it. File deletion happens afterwards, in jobs that can be
retried. Claims, finishes, `accept`, retries, reviews and index saves all check for erasure **under
the expert lock**, so late work can't restore data. Tests use the **real shared erasure process**,
including while work is running, repeated erasure, rollback, delayed file deletion and an upload
link that still works. They never call only our step.

**Fairness.** Matching, analysis and embeddings never use names, contact details, photos, age, birth
or graduation dates, gender, pronouns, nationality, location, language, family, religion, disability,
school, employer, employment gaps, pay, LinkedIn, sign-up dates or removal notes. Years can act as a
stand-in for age, so the target is optional, has a limit and is never a filter. Ops must add
credentials on purpose, because they can relate to location. Availability filters may affect people with disability or caring duties, and years and past
evaluations can carry prior bias. Evaluate paired score changes and group moves separately with
experience targets on/off, unknown versus known availability, and prior outcome differences.

The EU's AI Act guidance says
[tools that score or rank job candidates can be high risk](https://ai-act-service-desk.ec.europa.eu/en/node/464),
even when a person reviews the result. We don't claim legal compliance. Experts' real data must not
be used before legal and privacy approval. Swap tests compare CVs that differ only in excluded
details. They can't prove that hiring is fair.

### Quality targets

The synthetic set has 12 CVs across healthcare, finance and legal, four projects and 12 searches.
An independent author freezes a sealed split before tuning (four CVs, at least one project and
three searches held out). Include real PDF/DOCX layouts, scans, multilingual headings, synonyms,
concurrent jobs, courses, bare lists, hidden text and instruction-like text. Release the held-out
set once after tuning, with the expected labels frozen. If a target is missed, we report it without changing the
labels, parser or target. This is too small to show real-world accuracy.

| Area                            | Target                                                                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Claims                          | Precision of at least 0.90 and recall of at least 0.85, with the number of lines. Report missed lines with removed terms separately   |
| Skills that score automatically | **Turned off, not met.** An empty result isn't a pass                                                                                 |
| Years from a CV                 | **Turned off, not met.** The old target was within 1 year on at least 11 of 12                                                        |
| Headline                        | Accepted on at least 10 of 12, and at least 7 of the normal 8                                                                         |
| Evidence                        | Every quote matches its saved CV                                                                                                      |
| Analysis                        | At least 90% correct, and no false **Met** on attack CVs                                                                              |
| Matching                        | Mean NDCG@5 of at least 0.90, no broken filters, and the same order in 20 shuffled runs                                               |
| Search                          | Mean recall@5 of at least 0.90, mean reciprocal rank of at least 0.80, and HNSW recall@20 of at least 0.95 compared with exact search |
| Swap tests                      | The same extracted skills, analysis, embedding, score and order                                                                       |

| Test group                            | Proves                                                                | Runs before merging?                          |
| ------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------- |
| Parser, scoring and fusion unit tests | Rules, edge cases and points adding up                                | Yes                                           |
| Real Postgres tests                   | States, races, crashes, erasure and one-point-in-time reads           | Yes                                           |
| Shared result examples                | We use results in the same way as Strands 1 and 3                     | Yes, with the stub, then again with real code |
| Our browser test                      | Real upload to evidence to ranking, with stubs as listed in section 3 | Yes. **Proves only our part**                 |
| Full journey                          | A fresh expert becomes `staffed` without stubs or fixtures            | **Only after all three are merged**           |

Required attack tests: wrong file signatures, password-protected files, damaged files, too many
pages, ZIPs with false size information, memory limits and busy loops; negated, future, reference
and course statements; instruction-like text and keyword stuffing; excluded details hidden in the
headline, summary, job title and unknown tags; erasure during claim, extraction and saving; and
another expert's CV, parse, application and other file types. Excluded-detail tests start with a
real upload and check the parsed facts, the ranking **and** the search index. Tests using
hand-written `ExpertFacts` aren't enough.

## 13. Stage C

Only if there's time after Stages A and B:

- Claude for parsing and analysis, with separate settings for each feature and the same evidence checks.
- Voyage or Amazon Titan embeddings, with 1024 dimensions, a tested cutoff and separate index generations.
- Saved searches, using filters only, and advanced filters.
- The 200,000-expert speed test: p95 under 300 ms with filters only, 500 ms with a query, and 2 seconds
  to rank 20,000 people.
- Saved rules for each job.

A shared Claude adapter would serve all strands, and no provider-specific code is added now.
[Structured output](https://platform.claude.com/docs/en/build-with-claude/structured-outputs) can't
be combined with citations, so our code must still find every quote.
[Anthropic has no embedding model](https://platform.claude.com/docs/en/build-with-claude/embeddings).
Its guide covers Voyage, and
[Titan V2](https://docs.aws.amazon.com/bedrock/latest/userguide/titan-embedding-models.html) also
supports 1024 dimensions. Real providers need separate consent, privacy and cost approval.

## 14. Review findings

| Finding                                                 | Decision and location                                                                                                                                                                                                             |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex 1. Snapshot and result limits                     | One full-pool snapshot joins current results and assignment terms through SQL, including standalone bindings. See §7 and A7/A8.                                                                                                   |
| Codex 2. Attachment and legacy evidence                 | A/B/A refusal, replay and exact application CV access before parsing in §§4–5, 9 and A5–A6                                                                                                                                        |
| Codex 3. Placeholder facts and stale suggestions        | Stop legacy writers, clear exact stub output, protect ambiguous edits, retain per-item source and expire stale suggestions in §5 and A5/B1                                                                                        |
| Codex 4. User locks and ownership                       | §5 links the final T2 lock guide and adds Talent row placement. §§5, 10 and A2/A6/A9 cover ordered user locks and the `files_id_owner_unique` FK.                                                                                 |
| Codex 5. Byte/memory ceiling and link signing           | Bounded download, extraction limits and measured container limit in §5/A3 (network access is a remaining risk), post-sign recheck and already-issued lifetime in §9/A6, runtime dependency in §15                                 |
| Codex 6. Attributable evidence and holdout              | Layout, date precision, partial coverage, visible text and taxonomy facts in §§5–6, 8, 12 and A3/A4/B2/B3/B6                                                                                                                      |
| Codex 7. Scoring integrity and proxies                  | Keep checked arithmetic, make unknown experience zero, pick one stint per project and apportion point records in §§7, 12 and A4/A7/B6                                                                                             |
| Codex 8. Paging, backfill and scale                     | Snapshot fingerprints and expiry, bounded rank memory, resumable backfill and HNSW fallback in §§7–8 and A7/B3/B4                                                                                                                 |
| Codex 9. Staffing capability                            | Approved `StaffingCheck.status` replaces the review's earlier `next`/nullable outcome suggestion. Stage A assign and Stage B invitations/group actions in §§4, 9 and A10/B5                                                       |
| Codex 10. Task isolation and gates                      | A0 owns installs, A2 migrates before DB tests, erasure gates A5 and B3 consumes B1's mutation hook. A8 explicitly runs shared SQL/V1–V12. A11 uses the single orchestrator browser gate.                                          |
| Sol 1–4. Journey, parse order, recovery, erasure        | Standalone and merged evidence, stable parse identity, saved grants, late-worker fencing and unified erasure in §§3, 5, 12 and A5/A6/A8/A11. Historical retries remain available for application evidence under rulings §5        |
| Sol 5–7. CV state, analysis and limits                  | Exact CV and separate profile; on-read analysis; hard limits and owner FK in §§4–6, 9–10 and A2/A3/A6/B2                                                                                                                          |
| Sol 8–11. Staffing, facts, snapshots and index          | S1 authority and credential review, one snapshot, durable generations and reset hooks in §§4–8 and A7/A9/A10/B3/B4                                                                                                                |
| Sol 12–14. Privacy, score and job rules                 | Strict HTTP/event/log and quality tests, published job tags now, saved job rules in C (§§6–7, 9–13 and A4/A6/B2/B4/B6)                                                                                                            |
| Sol 15–20. Defaults, shared decisions and other strands | §§2–5, 7, 9, 11–13 apply the shared ownership, safe events, rollout hooks and neutral notice. Matching reads shared results; S1/S3 own step transitions, Start and version pinning. The confirmed CV hash supports S3's CV signal |
| Final 1. Page discovery                                 | T6b page pairs and Pipeline slots in §4 and A0/A6/A7/B2/B4. Pipeline owns the CV upload slot and staffing. Assessments owns its Start and My assessments views.                                                                   |
| Final 5. Assignment terms                               | S1 A1S defines the relation and A8 writes it. T5b provides the standalone binding. See §7 and A7/A8 for the left join, legacy semantics and seeded hours case.                                                                    |
| Final 6. Confirmation and consent link                  | §4 and A10 use S1's exact challenge via its confirmation procedure and read the published-job or fallback URL from `staffingUrl`. Real binding checks run at A11.                                                                 |
| Final 8. Project consent order                          | B4 consumes the requirements SQL from the first S1 B2 slice. S3 B2 delivers exact consent next, then S1 integrates routes and runs the project-test gates.                                                                        |
| Final 10. Runnable gates                                | A2 runs migrations before DB tests. A7 names both test files explicitly. A8 runs shared SQL and focused browser proof. A11 uses `e2e/merged-stage-a.spec.ts` and focused real-binding DB/API checks.                              |
| Final 11. Canonical CV hash                             | §15 assigns atomic publication to the foundation file owner and duplicate-byte signal proof to S3 B5.                                                                                                                             |

## 15. Integration dependencies

The linked shared types, result fixtures and hooks record the decisions for C1–C10 and
supersede `strand-2-requests.md`.

- **Extractor runtime (A3/A8).** Extraction runs as a child process in the worker container, as
  described in §5. It adds no privileges, cgroups or sandbox. Before CV reading is turned on in
  production:
  - Measure memory on Linux, then set the worker's container size with a safety margin. It's
    1,024 MiB now. This change goes in its own commit and needs an Opus review.
  - In a Linux container, show that a memory spike leaves the worker running or restarts it
    safely, and that the same CV can't keep crashing it.
  - On Node 22, show that extraction works from source, in both built bundles and in the
    worker image.

  The process can still reach the network. The recommended next step is a separate extraction
  service with no outbound network access.

- **Canonical CV hash.** The foundation file owner computes SHA-256 from the same bounded
  bytes as the final copy and publishes `files.sha256` with the final key in the same
  owner-locked transaction. A confirmed CV can emit `expert.cv_attached` only after that
  publication. The reviewed T5 path at `d9b5eef:apps/api/src/core/files/service.ts` wrote only
  `uploadedAt` after HEAD, so verify the final T5/T5b path before enabling the S3 B5 signal.
  S3 B5 owns the test that separately uploads and attaches identical bytes for two
  synthetic accounts and observes exactly one CV signal for the pair.

The earlier foundation design's instant-pass attempt and fabricated profile substitutes and the
data model's seed files without bytes are superseded. Use saved attempts and
`pipeline.reconcile_attempt`, a fact-free CV substitute, and materialized final seed CVs.

## 16. For Emmanuel

| Choice                                     | Reversible trial default                                                                           |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| Required credentials and matching warnings | Ops reviews the cited fact. Show unresolved rules in confirmation; S1 decides staffing eligibility |
| Onboarding across projects                 | Require a separate eligible `ready` application and consent per project. S1 owns the rule          |
| Expert CV checklist                        | On in B, with one toggle for the screen and API                                                    |
| Matching weights                           | Start with `match-v1` at 40/20/10/20/10. Adjust after the evaluation                               |
