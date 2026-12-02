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
`off_task`, `no_reference`).

- **`fake-v1` (default).** Deterministic text features: length, rubric terms,
  hedging words and overlap with the reference answer. Offline and free, so it
  runs in tests and on the AWS demo. Short but dense answers count as terse,
  not thin.
- **`claude` (off by default).** `QUALITY_ASSESSOR=claude` with
  `ANTHROPIC_API_KEY`. Uses `claude-haiku-5-5` with structured output, one call
  per criterion, reasoning before the score, the reference answer when there is
  one ([Zheng et al. 2023](https://arxiv.org/abs/2306.05685),
  [Kim et al. 2023](https://arxiv.org/abs/2310.08491)). Evidence quotes that
  aren't really in the work are dropped. Any failure falls back to the fake.
  Demo mode refuses it (`demoProblems`), so it never runs on AWS.

### Calibration: when to trust the judge

The judge is trusted for a project when Cohen's κ between its pass/fail and
ops's (score ≥ 3) is **0.6 or more**
([Eugene Yan](https://eugeneyan.com/writing/product-evals/)). The rule wants
200+ human labels; below that the page says the verdict is a first read. Humans
always decide when the two disagree, and the conflict sends the review to Needs
review.

The **eval suite** (`/quality/eval`) grades 16 made-up samples (good, mediocre,
poor and borderline late-joiner work) with a human score each. With the fake
assessor: κ 0.87, 94% raw agreement. Its one miss is a terse late-joiner
answer it marks as thin while the human passed it: exactly the bias the late-
joiner rules exist to correct.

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
- A real gold-set builder, pairwise/Elo ratings and live Claude grading in the
  demo are out of scope.
