# Aptura work trial: submission

## What this is

A working expert sourcing platform with two apps on one backend: an expert portal and an ops
back-office. After the feedback call, the build goes deep on two flows instead of wide:

1. **Expert: get ready to be paid.** One Home screen shows every open step (ID check, bank,
   availability, terms, the project test), what each step unlocks in pay, and every job the expert
   can apply to with its pass rate.
2. **Ops: staff a short project from one board.** A per-project pipeline (Matched to Staffed)
   whose columns come from what each expert has actually done. Invites, chases and call invites go
   out from the board.

Everything else (sourcing, quality, payouts at scale) sits under **More** as secondary work.

## Live demo

| Site       | URL                                          | Sign in as                                                              |
| ---------- | -------------------------------------------- | ----------------------------------------------------------------------- |
| Expert     | <https://app.apturademo.emmanuelcuyugan.com> | `theo.marsh@example.com` (new), `ines.castillo@example.com` (returning) |
| Operations | <https://ops.apturademo.emmanuelcuyugan.com> | `olivia.park@aptura.test`                                               |

The password is sent separately. All data is made up. The hosted stacks are deleted
automatically from **2026-12-06 09:30 UTC**. After that, run it locally (below).

## Five-minute walkthrough

Screenshots with a description of each key screen: [expert flow](https://claude.ai/artifact/VU2HwZF5pjgryu9zou7GTf) and [ops flow](https://claude.ai/artifact/AwQ2KgCb9cYq9HpuDubszs).

Use three tabs: ops as Olivia, expert as Theo, expert as Ines. Full script with timings:
[docs/demo-story.md](docs/demo-story.md).

1. **Ops:** Projects, then **DCF task batch – December**, then **Pipeline**. Header: 15% target
   pass rate, 1 of 6 decided (17%), 1 staffed, 21 days left. 11 cards on the board.
2. **Ops:** **Load matches** (each match shows why it ranks), pick three, **Invite 3** at £90/hour.
3. **Ops:** **Chase all** on the ID check column, then **Schedule call** for a group kickoff.
4. **Theo (new expert):** lands on `/welcome`. Home shows £0 earned, up to £1,350 from the DCF
   job ("About 15 in 100 pass"), rising to up to £2,610 once his profile is complete. Accept the
   invite, then **Practice first**: five private items, not scored, not paid.
5. **Ines (returning expert):** two **Needs refreshing** cards, £1,665 earned on the live demo (£1,240 on a fresh local seed) on a paid past
   project, up to £2,610 open to her.
6. **Ops:** refresh the board. Theo has moved to Test because he acted, not because ops dragged a
   card.

## What's real, sandbox or stubbed

| Real on the hosted demo                                                                                                                                                                            | Practice (sandbox)                                                                             | Stubbed or not built                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| AWS stacks (CloudFront, ECS Fargate, RDS Postgres, SQS, S3); email via Resend, redirected to one inbox; Claude CV parsing when the server key is set (ops **About this demo** shows the live mode) | Identity check, MSA e-signing and payouts: clearly labelled, no real check, signature or money | Sourcing agent (canned people); quality scoring defaults to text heuristics; video interviews; automatic daily chases; real data erasure |

Locally, CV parsing uses a labelled word-list matcher (`CV_PARSING=demo`). Use made-up data only.

## Architecture in five lines

1. Two React/Vite apps (expert, ops) call one Fastify + tRPC API, typed end to end in TypeScript.
2. The API is a modular monolith: pipeline, talent, assessment and staffing modules over one Postgres.
3. Writes that span modules share one transaction and write an outbox row in it.
4. A separate worker reads the outbox through SQS and does slow work (email, file checks, recovery).
5. AWS: CloudFront + WAF, ECS Fargate for API and worker, private RDS, S3, SQS, all in CDK (`infra/`).

Details, diagrams, AWS mapping and data model: [docs/architecture.md](docs/architecture.md).

## Key trade-offs

- **Depth over breadth.** Two flows built end to end; other modules kept but hidden under More.
- **Board columns are derived, not dragged.** They can't drift from the expert's real state.
- **Practice providers over half-real ones.** Identity, signing and payouts are honest fakes behind
  provider interfaces, so a real vendor is a new adapter, not a rewrite.
- **Pay once, on completion.** Potential earnings are an incentive, never an advance.
- **Modular monolith over microservices.** One deploy, clear module boundaries, easy to split later.

More: [docs/tradeoffs.md](docs/tradeoffs.md).

## What's next

1. Finish expert data erasure in every module. Until then, no real personal data.
2. Real identity and e-sign providers, email verification and narrow database roles.
3. Automatic daily chases and calendar-aware call scheduling from the board.
4. Video interviews and written-answer grading as live assessment steps.
5. Ashby-style stages, rejection reasons and reviewer scorecards on the ops expert record.

## How it was built

- **One coordinator, parallel lanes.** A coordinator agent turned the brief and the feedback call
  into a written spec, split it into briefs, and ran coding agents in parallel, each in its own git
  worktree and branch. The coordinator reviewed and merged each lane.
- **CI on every merge.** `.github/workflows/ci.yml` runs format, lint, typecheck, unit and
  database tests, build, CDK synth and Playwright journeys.
- **Deploy.** The four CDK stacks were deployed once from `infra/`. After CI passes on `main`,
  `.github/workflows/release-demo.yml` pushes new API and worker images and both sites to the
  running stacks. Runbook: [docs/deploy-production.md](docs/deploy-production.md).

## Run locally

See the [README](README.md#run-locally). Node 22, Docker Compose, five commands, no API keys.
