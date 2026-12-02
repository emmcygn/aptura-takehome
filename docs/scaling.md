# Scaling

What happens when volume grows, what breaks first, and what to do about it.
Based on a code and infrastructure review of `demo` at `4c8693d` (2 Dec 2026).
No load was run. Figures marked **est.** are back-of-envelope; measure them
with the [load-test plan](#load-test-plan) before relying on them.

## Today's sizing

| Part     | Staging (live demo)                                                               | Prod profile in CDK                                              |
| -------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Postgres | `db.t4g.medium`, single-AZ, 20 GB                                                 | `m7g.large`, Multi-AZ, 100 GB (`infra/lib/data-stack.ts:87-103`) |
| API      | 1 Fargate task, 0.5 vCPU / 1 GB, autoscales 1 to 10 on CPU                        | min 2                                                            |
| Worker   | 1 task, autoscales 1 to 10 on queue depth                                         | same                                                             |
| DB pool  | 10 per API task, 10 + 1 per worker (`packages/db/src/client.ts:21`)               | same                                                             |
| Queue    | One SQS standard queue for every job type; 5 min visibility; DLQ after 5 receives | same                                                             |
| NAT      | 1                                                                                 | 2                                                                |

`max_connections` is about 400 on a t4g.medium; the ceiling of 20 tasks uses 210. **DB CPU, not connections, is the limit.** Statements are cancelled after
3 s and pool waits after 2 s (`apps/api/src/deps.ts:45-52`), so overload shows
up as errors, not slow pages.

## Bulk intake (200,000 contacts)

```mermaid
flowchart LR
  S["Sender<br/>100 records / 256 kB per request"] --> RL{{"Rate limit per source<br/>webhook 120/min, agent 30/min"}}
  RL --> G["Gate: one transaction per request"] --> O[("outbox")] --> Q[["One SQS queue"]]
  Q --> W["Worker: batches of 10,<br/>waits for all 10"] --> I["import record"]
  I -->|"queues a dedup job per record<br/>(no dedupe key)"| Q
  W --> D{{"Dedup: one global lock,<br/>60 s job deadline exits the worker"}}
  classDef bad fill:#fde2e1,stroke:#c0392b,color:#000
  class RL,D bad
```

| Stage         | Limit                                                             | 200k takes                          |
| ------------- | ----------------------------------------------------------------- | ----------------------------------- |
| Gateway       | `webhook` 120 req/min, `agent_batch` 30 req/min, 100 records each | 17 min (webhook), 67 min (agent)    |
| Gate          | About 600 statements per request, one transaction                 | Not a bottleneck                    |
| Outbox relay  | est. 250 to 400 messages/s per worker                             | 20 to 30 min for 400k messages      |
| Worker import | est. 100/s per worker; DB-bound at est. 150 to 250/s              | 15 to 35 min, **if dedup is fixed** |
| Dedup         | One holder at a time; est. 20 to 150 ms per prospect              | 1 to 8 hours, best case             |

**What fails first:** every import queues `outreach.resolve_identities` with no
dedupe key (`intake/importer.ts:148`). Those jobs wait on one advisory lock
(`outreach/identity.ts:405`). A waiter is cancelled at 3 s and ends in the DLQ
after 5 tries. The lock holder runs up to 2,000 prospects and can overrun the
60 s job deadline (`apps/api/src/job-handlers.ts:144`), which **exits the whole
worker process** (`apps/worker/src/main.ts:78-96`). While dedup runs, ops'
Merge and Keep apart buttons time out on the same lock. Adding worker tasks
makes this worse.

Outreach after import is human-paced: 50 prospects per send, 30 sends per 15
minutes per ops user (`outreach/router.ts:37, 151`), so about 33 hours for 200k.
Resend bans cold outreach; real outbound needs a dedicated tool
([outbound.md](outbound.md)).

AWS cost of the whole push: under $5 (est.). The risk is time and failure.

## CV parsing at volume

| Step                     | Limit                                                                                      | Evidence                            |
| ------------------------ | ------------------------------------------------------------------------------------------ | ----------------------------------- |
| Upload check (API)       | 4 running + 4 waiting per API task, 500 ms wait, then 503                                  | `core/files/verify-upload.ts:12-14` |
| Text extraction (worker) | **One at a time per process**; the rest throw `ExtractBusyError`                           | `profiles/cv/extract.ts:17, 49`     |
| Retries                  | Busy uses up an attempt: 60 s, 300 s, then `failed / unavailable`                          | `profiles/cv/parse-job.ts:47, 54`   |
| Claude                   | `claude-haiku-5-5`, 15 s timeout, one retry, 1,000 calls per process, then the demo reader | `profiles/cv/claude.ts:24-37`       |

- **Cost:** $0.10 / $0.50 per million input / output tokens. A typical CV is
  about 4,000 input and 600 output tokens: **about $7 per 10,000 CVs**, $3.50
  with the Message Batches API (50 % off, results within 24 h). Worst case
  about $19 to $40 per 10,000.
- **Rate limits:** per-tier Haiku 5.5 limits are not documented here; read
  them from the Console or the `anthropic-ratelimit-*` headers. The extraction
  lock is hit long before a mid-tier Claude limit.
- **Batches API:** yes for bulk re-parses, no for live uploads (experts wait).
- **What the expert sees:** "processing" for as long as the shared queue's
  backlog lasts; `failed` after three busy refusals; "Demo suggestions" after
  any Claude failure, never re-parsed.

## Free to scale, config, redesign

| Free (no code change)                 | Needs config                                       | Needs redesign                                                       |
| ------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------- |
| SQS, S3 presigned uploads, CloudFront | 10-task ceiling (`infra/lib/config.ts:95`)         | Dedup fan-out, global lock and 60 s crash                            |
| API tasks (stateless)                 | DB class and Multi-AZ (prod flag)                  | One-at-a-time CV extraction                                          |
| Outbox relay (`SKIP LOCKED`)          | Performance Insights and slow-query log (both off) | Upload check slots                                                   |
| Worker tasks, for lock-free jobs      | Intake rate limits (adapter constants)             | One queue for urgent and bulk jobs                                   |
|                                       | SQS VPC endpoint, second NAT                       | Cold email provider; site-wide rate-limit hot rows; erasure at scale |

## Other risks

- **Noisy neighbours:** a bulk import queues hundreds of thousands of jobs in
  front of offer emails and CV parses on the same queue.
- **Outages:** Claude down means "Demo suggestions" with no re-parse. Resend
  down for more than about 25 minutes sends every email to the DLQ.
- **Abuse:** no email verification; sign-up limited per network only; Claude's
  per-process cap resets on restart.
- **Observability:** API logs keep only error names; Performance Insights and
  slow-query logging are off.
- **Migrations:** releases need a full maintenance window. Large-table changes
  need `CREATE INDEX CONCURRENTLY` and batched backfills.
- **Search at 1M:** the prospect list sorts and searches without an index;
  expert ranking refuses pools over 50,000 (`matching/ranking.ts:38`).
- **pgvector:** HNSW on `vector(1024)` exists but is unused. At 1M rows the
  index outgrows the DB's memory; use `halfvec`, tune `ef_search`, and check
  recall before turning it on.
- **Erasure:** expert erasure refuses; prospect erasure is one click per person;
  retention jobs aren't built.

## Roadmap

| When  | Item                                                         | Effort   | Signal it's needed                               | Migration |
| ----- | ------------------------------------------------------------ | -------- | ------------------------------------------------ | --------- |
| Now   | Dedupe key on the dedup job (bucketed `requestedAt`)         | 1 h      | More than 10 dedup jobs per minute in the outbox | No        |
| Now   | `pg_try_advisory_xact_lock` and a 40 s time budget for dedup | 2 h      | DLQ depth > 0; worker exits                      | No        |
| Now   | CV extraction waits in a small queue; busy isn't an attempt  | 3 h      | `failed / unavailable` parses                    | No        |
| Now   | Performance Insights, slow-query log, real error messages    | 2 h      | Any unexplained 500 or slow page                 | No        |
| Next  | Split the queue into urgent and bulk                         | 2 to 3 d | Email queue age > 60 s during imports            | No        |
| Next  | Dedup blocking (threshold, second signal, candidate cap)     | 3 d      | Dedup > 30 ms per prospect                       | No        |
| Next  | Consumer without head-of-line blocking; per-job deadlines    | 2 d      | Idle workers with a deep queue                   | No        |
| Next  | Prospect list indexes                                        | 0.5 d    | List p95 > 300 ms                                | **Yes**   |
| Next  | Intake CLI (byte-aware chunks, 429 backoff, status polling)  | 2 d      | First large partner push                         | No        |
| Next  | Claude budget in the DB; re-parse demo results               | 1 to 2 d | Claude spend; demo-reader share                  | **Yes**   |
| Later | Prod DB profile, lift the task ceiling, SQS endpoint         | 1 d      | DB CPU > 60 % sustained                          | No        |
| Later | Read replica and a read-only pool                            | 3 to 5 d | Reads > 50 % of DB CPU                           | No        |
| Later | Batches API for bulk re-parses                               | 2 d      | > 5k bulk parses per day                         | Maybe     |
| Later | Outbound email tool, send caps, bounce handling              | 1 to 2 w | Real cold outreach                               | Maybe     |
| Later | Bulk erasure and retention jobs                              | 1 w      | Before real personal data                        | Maybe     |
| Later | Per-client isolation                                         | 1 to 2 w | A second client                                  | **Yes**   |

## Load-test plan

Run against a **separate staging copy** deployed from the same CDK with its own
stack names and database. Never against the live demo. Use the fake LLM and
fake email transport; a single 500-CV Claude run (about $0.50) measures real
latency. Tool: k6.

| Scenario        | Load                                                       | Pass criteria                                                                                    |
| --------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Intake 200k     | 2 signed req/s for 17 min, then 2.5 req/s to probe the 429 | 429 not 5xx above the limit; all 200k imported within 60 min; DLQ 0; no worker restarts          |
| Dedup 200k      | 200k seeded prospects, realistic name mix, "Run dedup now" | Done in ≤ 2 h; no deadline exits; precision ≥ 0.99 on planted duplicates; Merge button p95 < 1 s |
| CV burst        | 50 uploads in 60 s, then 200 over 10 min                   | Upload 503 < 1 %; ≥ 99 % ready within 5 min                                                      |
| Noisy neighbour | Intake plus 20 req/s expert traffic and offer emails       | Expert p95 < 500 ms; 5xx < 0.1 %; email queue age p95 < 60 s                                     |
| Outreach        | Fake adapter limiting to 2/s; 10k enrollments              | Nothing in the DLQ; no duplicate sends                                                           |
| Soak            | Noisy neighbour at half rate for 4 h                       | DB CPU < 70 %; no worker memory growth                                                           |

Run the intake, dedup and CV scenarios before and after the "Now" items. The
before-run should reproduce the dedup crash and the extraction refusals.
