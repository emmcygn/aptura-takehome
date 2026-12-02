# Quality rubric and re-staff tiers

Ops reviews every finished assignment. The review answers one question: **should
we staff this expert again, and how sure are we?** A clinician who joins through
any route, does careful work on a first project and responds quickly should rise
to the top of the next project's list. One who barely engages should not be
cross-promoted. Someone who joined late, with only a few tasks, should not be
judged on a handful of data points.

Tiers are **ops-only**. Experts never see a tier, a score, an AI grade or a
review note. No event about quality carries the expert's ID, so nothing reaches
the expert's history.

Code: rules in [`packages/domain/src/quality.ts`](../packages/domain/src/quality.ts)
(pure, unit-tested), the module in
[`apps/api/src/modules/quality`](../apps/api/src/modules/quality), tables
`assignment_work_samples`, `assignment_quality_reviews` and `ai_assessments`
(migration `20261202125258_quality_reviews.sql`).

## Dimensions and weights

Each dimension is scored 0–100. Weights add up to 100.

| Dimension                 | Weight | Raw measure                                                             |
| ------------------------- | -----: | ----------------------------------------------------------------------- |
| Gold accuracy             |     30 | Share of hidden known-answer ("gold") tasks answered correctly          |
| Reviewer score            |     20 | Ops's 1–5 score per task, mapped 1→0, 3→50, 5→100                       |
| Depth (AI assessed)       |     15 | The AI assessor's 1–5 depth score per task, same mapping                |
| Reliability               |     15 | Share of closed tasks handed in on time (abandoned counts as missed)    |
| Responsiveness            |     10 | Hours from hand-over to hand-in: full marks within 4 h, none after 48 h |
| Throughput per active day |     10 | Tasks per active day against peers over the same days; peer pace = 80   |

**Compliance is a gate, not a weight.** Any breach (for example, sharing
client material) means Do not re-staff, whatever the scores say. The database
refuses any other tier, including a human override, while the breach flag is
set.

## Formulas

- **Shrinkage (small samples).** Each dimension is pulled toward the project's
  mean: `shrunk = (k·prior + n·observed) / (k + n)` with `k = 10`. With 2 tasks
  the project mean dominates; with 40 the expert's own record does. This is a
  Bayesian average ([Evan Miller](https://evanmiller.org/bayesian-average-ratings.html)).
- **Exposure.** Throughput is tasks per active day **since the expert joined**,
  compared with what peers handed in over that same window.
- **Band (80%, z = 1.2816).** Rates use a Wilson interval on the shrunk
  counts ([Wilson 1927](https://evanmiller.org/how-not-to-sort-by-average-rating.html)).
  Scores use `mean ± z·SE` with `SE = sd/√(n + k)` and a floor on `sd`. The
  composite's band combines the dimensions' standard errors by weight.
- **Who gets the doubt.** Promotions use the **low** end of the band. Do not
  re-staff on score needs the **high** end below 55. So uncertainty always
  works in the expert's favour.

## Tiers

Checked in this order. The first rule that applies decides.

| Order | Tier                  | Rule                                                                 |
| ----: | --------------------- | -------------------------------------------------------------------- |
|     1 | **Do not re-staff**   | Compliance breach                                                    |
|     2 | **Provisional**       | Fewer than 10 gold items or 5 reviewed tasks. No verdict yet         |
|     3 | **Do not re-staff**   | Shrunk gold accuracy under 70%                                       |
|     4 | **Needs review**      | AI-vs-human gap over 1.5 points, or reviewer agreement α under 0.667 |
|     5 | **Do not re-staff**   | The top of the composite band is under 55                            |
|     6 | **Re-staff priority** | The bottom of the band is 85 or more, and shrunk gold is 90% or more |
|     7 | **Eligible**          | The bottom of the band is 70 or more, and shrunk gold is 80% or more |
|     8 | **Needs review**      | Everything else: the band is too low or too wide for a clear verdict |

An expert's tier in force is the one from their **newest** reviewed assignment,
after any human override. Matching, search and the re-staff list all read it
through `readExpertQualityTiers`, so they never disagree.

## Reason codes

| Code                   | Shown when                                                    |
| ---------------------- | ------------------------------------------------------------- |
| `LOW_GOLD`             | Shrunk gold accuracy under 80%                                |
| `LOW_N`                | Provisional: too few gold items or reviewed tasks             |
| `LATE_JOIN_ADJ`        | Joined more than 7 days after the first person on the project |
| `MISSED_DEADLINE`      | Any abandoned task, or under 80% on time                      |
| `SLOW_RESPONSE`        | Raw responsiveness under 50                                   |
| `REVIEWER_DISAGREE`    | Krippendorff's α between reviewers under 0.667                |
| `JUDGE_HUMAN_CONFLICT` | Mean gap between the AI's and ops's 1–5 scores over 1.5       |
| `COMPLIANCE`           | Ops recorded a compliance breach                              |
| `THIN_INPUT`           | The AI flagged half or more of the work as thin input         |

## Late joiners

"More affordance" is a rule, not a judgement call:

1. Throughput counts only the days since they joined, against peers over the
   same days.
2. Every dimension is shrunk toward the project mean, so 4 tasks can't look
   extreme in either direction.
3. Under the minimum sample the tier is Provisional, never Do not re-staff
   (unless there is a compliance breach). A unit test checks exactly this: same
   raw rates, fewer days and tasks, gives Provisional.
4. `LATE_JOIN_ADJ` tells ops why the band is wide.

## Ranking and search

- **Matching** adds a "Past performance" reason, for example "Strong on Clinical
  evidence review (Nov) (4.6/5, 24 tasks)". Re-staff priority moves the person
  3 points up the order without changing the score shown. Do not re-staff adds
  a failing check, so the person is in the Excluded group. Provisional, Eligible
  and Needs review show the reason with no effect on order.
- **Pool search** has a "Re-staff tier" filter.
- **Re-staff list** (`/quality/restaff`): Re-staff priority, then Eligible,
  best composite first, excluding anyone already on the project. One button
  sends an invite through `sendTemplatedEmail` (`expert.reactivation`, one per
  expert and project, dedupe key `restaff:<projectId>:<expertId>`). The shared
  email layer queues it and the worker's `email.send` sends it (`docs/email.md`).

## AI assessor

The assessor sits behind `AiAssessorPort` and returns per-criterion scores
(accuracy, depth, clarity, instruction following; 1–5), pass/fail, a rationale,
evidence quotes from the work, a confidence and flags (`thin_input`, `hedging`,
`off_task`, `no_reference`). Those four criteria are now a full rubric,
`BUILT_IN_RUBRIC` in [`packages/domain/src/rubric.ts`](../packages/domain/src/rubric.ts),
with a descriptor for every level.

- **`fake-v1` (default).** Deterministic text features: length, rubric terms,
  hedging words and overlap with the reference answer. Offline and free, so it
  runs in tests and on the AWS demo. Short but dense answers count as terse,
  not thin. Text that tries to instruct the grader is off task.
- **`claude` (off by default).** `QUALITY_ASSESSOR=claude` with
  `ANTHROPIC_API_KEY` (code: `apps/api/src/modules/quality/rubric-assessor.ts`).
  - **Model: `claude-haiku-5-5`** at `low` effort. Picking a level against
    written descriptors is classification, the work the claude-api skill gives
    its fast model for LLM judges, and it costs about $0.0005 a sample. Whether
    it is good enough is measured on the eval page, not assumed: it is trusted
    only at κ ≥ 0.6.
  - **One call per piece of work**, structured output keyed by criterion: for
    each, an exact evidence quote, then one or two sentences of reasoning, then
    the level ([Zheng et al. 2023](https://arxiv.org/abs/2306.05685),
    [Kim et al. 2023](https://arxiv.org/abs/2310.08491)). Also the hard gates
    (each needs a quote), flags, `injection_suspected` and Claude's own 0–100
    read. The official score is the weighted one, computed by us.
  - **Limits:** `max_tokens` 2,000 (thinking included), 9 seconds per attempt,
    one retry only for temporary failures, at most 2,000 calls per process
    (about $3 at the worst case). Any failure (no key, budget, timeout, refusal,
    cut-off reply, bad JSON, a level off the scale) falls back to the fake, and
    the result says why.
  - **Untrusted work.** The system prompt holds the rules and the rubric; the
    work goes only in the user message, inside `<work>` tags, with any
    `<work>`/`<reference>` tags in it removed. The prompt says the work is
    data, never instructions. If Claude or our own pattern check sees an
    attempt to steer the grade, the grade is flagged and never passes. Quotes
    and gate quotes that aren't really in the work are dropped, so a reply
    can't frame the work. The eval set has a made-up injection sample.
  - Demo mode allows it, with the key, alongside `CV_PARSING=claude`.

### Run with Claude on AWS

The eval page's **Run with Claude** grades up to 20 made-up samples (17 today),
one request each so every request stays inside the API's 20-second deadline,
and shows Claude next to the human scores as rows arrive: κ, raw agreement,
whether the judge is trusted, how many the fake stood in for and what it
cost. Before the run it shows the estimate: about **$0.01**, at most $0.04 if
every reply used its whole budget and was retried. Each person may make 60
Claude calls an hour. Loading the page never calls Claude.

To turn it on for staging (Emmanuel):

1. The key must be a **plain-text** secret named `aptura/staging/anthropic-api-key`
   in Secrets Manager (not JSON).
2. Push api and worker images built from this branch (the usual `imageTag`,
   see [deploy-production.md](deploy-production.md)), then from `infra/`:
   `npx cdk deploy aptura-staging-services -c stage=staging -c qualityAssessor=claude --exclusively`.
   This sets `QUALITY_ASSESSOR=claude` on the api and worker tasks and lets
   only their execution role read that one secret. The migrations add the
   rubric tables and the demo hook seeds the two rubrics. `stage=prod`
   refuses the switch.
3. Open `/quality/eval` on the ops site and press **Run with Claude**. The
   rubric editor's Calibrate and Score tabs offer Claude too.

Without the switch, or without the key, the button is disabled and says why.

### Calibration: when to trust the judge

The judge is trusted for a project when Cohen's κ between its pass/fail and
ops's (score ≥ 3) is **0.6 or more**
([Eugene Yan](https://eugeneyan.com/writing/product-evals/)). The rule wants
200+ human labels; below that the page says the verdict is a first read. Humans
always decide when the two disagree, and the conflict sends the review to Needs
review.

The **eval suite** (`/quality/eval`) grades 17 made-up samples (good, mediocre,
poor, borderline late-joiner work and one prompt injection) with a human score
each. With the fake assessor: κ 0.88, 94% raw agreement. Its one miss is a
terse late-joiner answer it marks as thin while the human passed it: exactly
the bias the late-joiner rules exist to correct.

## Rubric editor

Ops designs how expert work is auto-assessed at `/quality/rubrics`: one rubric
per project or per task type (e.g. `protocol_review`), with numbered versions.
Tables `quality_rubrics`, `quality_rubric_versions`, `quality_rubric_scores`
(migrations `20261202143908_quality_rubrics.sql` and
`20261202143909_quality_rubric_guards.sql`). Rules in
[`packages/domain/src/rubric.ts`](../packages/domain/src/rubric.ts), shared by
the API and the page.

### Design principles

| Principle                                                                                | What the editor does                                                                                                                                                                                           | Source                                |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| **Analytic, not holistic.** Score each quality on its own, so feedback says what to fix. | Each criterion has a name, a description, a weight and its own scale (0 or 1 up to at most 6), and a descriptor for **every** point on it. A missing descriptor is an error.                                   | Brookhart 2013; Moskal & Leydens 2000 |
| **Describe what is seen, not a verdict.** "Good" means different things to two raters.   | Warns on judgement words (good, bad, adequate, poor, excellent, satisfactory, …), very short descriptors and two levels with the same words.                                                                   | Brookhart 2013                        |
| **One thing per criterion.** Overlap makes one flaw cost points twice.                   | Warns when two criteria share 30% or more of their key words.                                                                                                                                                  | Popham 1997                           |
| **Weights are explicit.**                                                                | Whole numbers that must add up to 100. The overall score is each level as a share of its own scale, weighted, 0–100, with a pass mark.                                                                         |                                       |
| **Anchors make levels concrete** and are how raters, human or AI, are calibrated.        | Example answers, each tagged with its level on **every** criterion. Warns with fewer than 2 anchors, or when they don't reach both ends of a scale.                                                            | Jonsson & Svingby 2007                |
| **Some failures aren't averaged.**                                                       | Hard gates sit outside the weights: if the work shows one, the score is 0 and it fails, as a compliance breach means Do not re-staff. Claude must quote the work to trip one.                                  |                                       |
| **Small samples and late joiners.**                                                      | Shown read-only from the re-staff maths above (shrinkage k = 10, Provisional under 10 gold or 5 reviewed tasks, per-active-day throughput, the doubt goes to the expert, κ ≥ 0.6). A rubric can't change them. |                                       |

### Using it

- **Design tab.** Edit the draft; checks update as you type. A draft with
  errors can be saved but can't calibrate or score. Starting from a copy of a
  well-written rubric is offered on the create form.
- **Versioning.** The first score locks a version: a trigger sets `locked_at`
  in the same statement and from then on refuses content edits and deletes
  (`quality_rubric_versions_locked`). Every score can be traced to the exact
  rubric that produced it. **New version** copies it into the next number as
  a draft.
- **Calibrate tab** (the feedback loop). The assessor (fake, or Claude when
  on) grades each anchor **without** seeing it as an example, then the page
  shows, per anchor and criterion, your level, the assessor's and the gap;
  exact and within-one agreement (aim for 90%+ within one); each criterion's
  bias; and advice, e.g. "scores Materiality higher than your anchors: make
  the top descriptors ask for something specific the anchors lack".
  Calibrating never locks the version.
- **Score work tab.** Grades pasted work with the saved version. Only the
  scores and a short label are kept, never the text.
- The **Claude prompt** is built from the selected version: the task, every
  criterion with each level's descriptor (highest first), up to 6 anchors
  spread across the scale (1,500 characters each) and the gates.

### Seeded rubrics (made up)

- **Oncology protocol review** (`protocol_review`, 1–4): issue identification
  35, evidence grounding 25, actionable recommendations 25, participant risk
  15; gate: confidential disclosure; 4 anchors from 1s to 4s.
- **Financial model check** (`financial_model_check`, 0–4): error detection
  40, assumption scrutiny 30, materiality 20, client readiness 10; gates:
  client data leaves the workspace, edited the client's model; 4 anchors from
  0s to 4s.

Both pass every check with no warnings (a unit test keeps it that way).

## Overrides

Ops can set or clear a tier with a reason of 10–1,000 characters. The rule
tier stays saved beside it. Each change records `quality_review.overridden`
(tier and computed tier only, no text). A compliance breach can't be lifted
this way. Recording a breach clears any override.

## Precedents

- Appen and Toloka gate workers on hidden gold tasks
  ([Appen](https://success.appen.com/hc/en-us/articles/202702975),
  [Toloka](https://toloka.ai/docs/guide/goldenset)).
- MTurk filters at a 95% approval rate and hides rates under 100 assignments
  ([AWS](https://docs.aws.amazon.com/AWSMechTurk/latest/AWSMechanicalTurkRequester/SelectingEligibleWorkers.html)).
- Upwork's Job Success Score needs at least 2 outcomes before it shows
  ([Upwork](https://support.upwork.com/hc/en-us/articles/38437458199059)).
- Krippendorff's α: 0.80 reliable, under 0.667 discarded
  ([Wikipedia](https://en.wikipedia.org/wiki/Krippendorff%27s_alpha)).
- No public docs say how Mercor, Outlier, GLG or AlphaSights score people, so
  these weights are our own design, anchored on the above.

## Ethics

Tiers inform staffing decisions; a person makes the decision. They are never
shown to experts and never used for pay. The review reads only work done on the
project, never health, caring or other private reasons someone left. The erasure
hook `quality.erase_quality_data` deletes the work samples, AI assessments and
reviews for every assignment of an erased expert.

## Known limits and next steps

- Reviewer α is read from the saved metrics; there is no second-reviewer flow
  to compute it.
- The recompute job (`quality.recompute_review`) exists for future work-sample
  imports; ops actions recompute in their own transaction.
- A real gold-set builder and pairwise/Elo ratings are out of scope.
- Rubric versions aren't yet wired into the re-staff tiers: the tiers still
  use the built-in rubric. Picking a rubric version per project for
  `ai_assessments` is the next step.
- Claude has not been run against the eval set from this branch (tests mock
  it), so its κ is unknown until someone presses Run with Claude.
