# Demo story: what we do differently

Every expert network has the same steps: find people, check them, sign them, staff them, pay them,
bring them back. Those steps exist here too. This page shows **where the step itself is different**
and **what we cut** so ops and experts do less.

- **Expert app:** https://app.apturademo.emmanuelcuyugan.com
- **Ops app:** https://ops.apturademo.emmanuelcuyugan.com
- Everything is made-up data. Signing is wired to the DocuSign sandbox and identity to Stripe
  Identity in test mode (Persona is the production pick); until their keys are filled in, both
  fall back to the practice pages. Payouts use a practice provider.
  [compliance](compliance.md) says which real provider plugs in where.

## What we do differently

| Flow           | The usual way                                                            | What Aptura's platform does                                                                                                                                                                                                                                                       | What we cut or merged                                                                       | See it                                                 |
| -------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| **Source**     | CSV imports into a tracker; each new source is a custom job              | **Typed intake gateway.** Every source (CSV, signed webhook, agent batch, partner key + `pnpm intake:push` CLI) passes one schema, with provenance and a lawful basis per record. Ops create and revoke partner keys themselves.                                                  | One-off importers per source. Anyone can push leads, so we don't build every sourcing tool. | Ops **Sources**, `docs/intake.md`                      |
| **Dedup**      | Duplicates found by hand, weeks later                                    | **Automatic dedup with a stable ID.** Each person gets a `prs_…` ID that never changes. Exact keys (email, NPI) and fuzzy names merge records; the older record survives; unclear pairs go to a review list.                                                                      | Manual merge sessions; contacting the same person twice                                     | Ops **Sourcing**, **Prospects**                        |
| **Apply**      | Upload a CV and fill a long form for every role                          | **One-click apply.** "Apply with saved profile" reuses the CV, details, a current identity check and quiz results that still count.                                                                                                                                               | Re-entering the same details per project                                                    | Expert **Home**, any open job                          |
| **Assess**     | Screening call, then interviews                                          | **Per-job quiz** from a template library, autosaved, with a pass mark and versions. Ops can hold results for manual review before experts see a score.                                                                                                                            | The first screening call for most experts                                                   | Ops **Assessments**, **Held results**                  |
| **Onboard**    | Recruiters chase people from a spreadsheet                               | **Who is stuck board.** Everyone mid-pipeline, grouped by stage, with the plain reason ("Quiz started 3 days ago, not submitted"), days in stage and one **Send reminder** (a double click still sends one email).                                                                | The weekly "where is everyone" spreadsheet                                                  | Ops **Who is stuck**                                   |
| **Pay**        | Bank details collected after the first piece of work; experts invoice us | **Pay "while you wait".** While waiting on a result, offer or check, the expert sets up payout on a card. When ops marks work complete, a self-billing invoice is issued and paid automatically, never twice.                                                                     | Expert-written invoices; a payout-setup delay after the first task                          | Expert **Payments**, ops **Payouts**                   |
| **Rate**       | A project lead's opinion in a spreadsheet                                | **Quality rubric** with set dimensions. **Late-joiner allowance:** someone with few tasks is Provisional, never "Do not re-staff". A **Claude assessor** scores each task, trusted for a project only once it agrees with human reviewers (Cohen's κ ≥ 0.6). Humans can override. | Gut-feel re-staffing lists                                                                  | Ops **Quality**, AI assessor eval suite, rubric editor |
| **Staff**      | Search a database, then message people one by one                        | **Ranking with "Why?"**: each part of the score is shown. Invite from the ranked list, with pay set once.                                                                                                                                                                         | Separate search and invite tools                                                            | Ops **Projects** → **Staffing**                        |
| **Bring back** | Search old emails for people who did good work                           | **Bring back.** Experts who finished work and have been away N days, best quality tier first, pay filled in from the project, one email, and a funnel (sent, opened, accepted, applied again).                                                                                    | Manual re-engagement lists                                                                  | Ops **Bring back**                                     |

Also true across all flows: one **Home** for experts with their to-dos above new opportunities,
and a parent **project** that can hold several jobs (ops choose per job whether there's a quiz).

## What's stubbed

Everything here is on purpose. A stub is a fake that keeps the flow whole until a real provider is
wired in. Each one sits behind a port (`packages/ports/src/`) or a setting, so the swap is a
config and adapter change, not a rewrite. The AWS demo is locked to the built-in fakes
(`BUILT_IN_FAKES`, `packages/ports/src/container.ts`), so a real provider is a deliberate change.
Provider detail and costs are in [compliance](compliance.md) and
[compliance-audit](compliance-audit.md).

| Stub                   | What's real                                                                                    | What's fake                                                                                                     | Why                                                                                   | Swap-in plan                                                                                                                                                                                   |
| ---------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Payouts**            | The flow: payout card, self-billing invoice, paid-once logic, status checks, ops list          | Provider is a Trolley-shaped fake (`fake-payouts.ts`, `fake_payout_records`). No bank, tax form or real money   | Money movement is regulated; a provider does it. Free Trolley sandbox exists          | Buy Trolley (Stripe Connect fallback). New adapter behind `PayoutsPort`, `PAYOUT_PROVIDER` setting, webhook route. See [payouts](payouts.md)                                                   |
| **Sourcing agent**     | The typed intake gateway: schema, partner keys, signed HTTP, CLI, quarantine, dedup            | No agent exists. `agent_batch` takes made-up sample batches from the CLI or ops test send                       | The contract is what matters. Anyone's agent pushes through it, so we don't build one | Partners and ops point their own agents at `POST /api/intake/v1/agent_batch`. See [intake](intake.md) and [mcp](mcp.md)                                                                        |
| **Identity (KYC)**     | The step, status, 730-day reuse and "Apply with saved profile"                                 | `fake-identity.ts` approves. Stripe Identity sandbox once keys are set; fake until then                         | Biometric data needs a provider, consent and a DPIA                                   | Stripe Identity (Veriff as fallback) behind `IdentityPort`, `IDENTITY_PROVIDER`, plus a webhook. See [compliance](compliance.md) section 2                                                     |
| **E-sign**             | The contract step, the agreement text, the saved signed PDF                                    | `fake-esign.ts`: type your name. DocuSign sandbox once keys are set; fake until then                            | Typed names are weak evidence. A provider gives a signing audit trail                 | BoldSign or DocuSign (Dropbox Sign as option) behind `ESignPort`, `ESIGN_PROVIDER`. See [compliance](compliance.md) section 1                                                                  |
| **Tax forms**          | The place they plug in (`recipientOnboardingUrl` on `PayoutsPort`)                             | Nothing is collected. No W-9, W-8BEN, VAT number or sanctions screen                                            | Collecting a TIN ourselves makes us a custodian of it                                 | Comes with Trolley's recipient widget (W-9, W-8, 1099, 1042-S). We add a VAT field on `payout_profiles`. See [compliance](compliance.md) section 3                                             |
| **NPI checks**         | NPI is saved on prospects, checked for 10 digits and Luhn, and dedup matches on it             | No lookup. Ops read credential evidence by hand                                                                 | A registry hit only proves registration, not an active licence                        | New worker job `credentials.verify` calling the free NPPES API, then GMC and SRA for UK. Not built. See [compliance](compliance.md) section 6                                                  |
| **Outreach sequences** | Sequence model, steps, quiet hours, one email per day, stop rules, funnel page                 | Sends are stubbed: flag `OUTREACH_SEQUENCES` is off by default, and email goes to Mailpit or the redirect inbox | Resend bans cold email, and PECR needs per-country rules                              | Dedicated cold-email tool on its own domain, called through the same send guard. Keep Resend for transactional mail. See [outbound](outbound.md) and [outbound-at-scale](outbound-at-scale.md) |
| **Email**              | Real Resend: real API, real headers, templates, idempotent sends                               | Every message is redirected to Emmanuel's inbox (`EMAIL_REDIRECT_TO`), original recipient in a header           | So the demo can never email a real person                                             | Verify a sending domain, then drop the redirect for transactional mail only. The AWS guard allows Resend only with the redirect. See [email](email.md)                                         |
| **CV parsing**         | Real Claude reads CVs when `CV_PARSING=claude` (small model, 40 s limit, 3 attempts)           | Falls back to word-list "Demo suggestions". Off in the default build; production refuses it                     | CVs carry special-category data. It needs a data review (DPIA) before real CVs        | Approve the Claude adapter for production after the review, then `CV_PARSING=anthropic`. See [cv-parser](cv-parser.md)                                                                         |
| **Quality assessor**   | Real Claude (`claude-haiku-5-5`) scores work against the rubric when `QUALITY_ASSESSOR=claude` | Falls back to the deterministic `fake-v1` on any failure or when off. Trusted only at kappa 0.6 or more         | An AI grader needs proof it agrees with human reviewers, and a human decides          | Run the eval suite on real reviewer scores, then turn it on per project. See [quality-rubric](quality-rubric.md)                                                                               |

**Read this table as:** the screens, rules and data are real. The regulated or costly part at the
far end is the stub. Two rows (identity, e-sign) become real sandbox calls once Emmanuel sets the
keys; until then they are fakes, and the practice notice on each page says so.

## What we cut, and why

| Cut                                                                            | Why                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Production e-sign, identity and payout providers                               | Regulated work belongs with a provider. Each sits behind a port, with a practice version so the flow is complete. E-sign (DocuSign sandbox) and identity (Stripe Identity test mode) run against sandboxes; Persona is the production identity pick. See [compliance](compliance.md) and [payouts](payouts.md). |
| Video interviews, written and project tests                                    | The quiz covers first screening; the rest needs the assessment team's input.                                                                                                                                                                                                                                    |
| Cold outreach at volume                                                        | Our email provider bans cold email. Multi-step sequences are built but switched off (`OUTREACH_SEQUENCES`); real outbound needs its own tool and domain.                                                                                                                                                        |
| Expert erasure                                                                 | Refuses until every module can clear its data, so we never half-erase someone. Prospect erasure works.                                                                                                                                                                                                          |
| Claude CV suggestions and assessor in the default build                        | Off by default. Both need a data review before they see real CVs.                                                                                                                                                                                                                                               |
| Ops page for contract templates                                                | One agreement template is enough for the demo.                                                                                                                                                                                                                                                                  |
| Bring back "from" past projects by keyword, and a payouts view for 10,000 rows | Being built on 2 Dec (tasks F1 and F6). Check they've merged before showing them.                                                                                                                                                                                                                               |

## 5-minute demo script for Armin

Sign in with the seeded accounts below. Passwords are in Emmanuel's private note, not in this repo.
Use two tabs: **ops** as **Olivia Park**, **expert** as the person named in each step.

| Time      | Where                                                 | Do this                                                                                                                                                                                                                                                                                                                                           | Say this                                                                                                          |
| --------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 0:00–0:20 | —                                                     | Open both tabs.                                                                                                                                                                                                                                                                                                                                   | "Every step you'd expect is here. I'll only show where the step is different."                                    |
| 0:20–1:00 | `app.` as **Ines Castillo** (ready, one past project) | **Home**: to-dos sit above opportunities. Open a job and choose **Apply with saved profile**.                                                                                                                                                                                                                                                     | "Pick a project that fits your week. No second form, no repeat identity check."                                   |
| 1:00–1:45 | `ops.` as Olivia                                      | **Experts in review**: open an application and its quiz score. Then **Assessments**: the quiz library, versions, pass rate, **Reuse on job**. Mention **Held results**.                                                                                                                                                                           | "Ops choose per job whether there's a quiz. Templates mean nobody writes one from scratch."                       |
| 1:45–2:30 | `ops.` **Who is stuck**                               | Filter by stage. Point at **Hugo Almeida** (identity check in progress) and **Grace Nakamura** (offer not answered). Choose **Send reminder**.                                                                                                                                                                                                    | "This replaces the chase spreadsheet. Every row says why they're stuck and what to do next."                      |
| 2:30–3:15 | `ops.` **Quality**                                    | Open a review: the rubric, the scores and the late-joiner note. Open the **AI assessor eval suite**: Claude next to human scores, κ and agreement.                                                                                                                                                                                                | "Claude only grades a project once it agrees with our reviewers. Late joiners aren't punished."                   |
| 3:15–4:00 | `ops.` **Bring back**, then **Payouts**               | Pick a project: best tier first, pay already filled. Then on `app.` as **Keiko Tanaka** (staffed), add practice payout details from the card. Back on **Payouts**, mark Keiko's assignment complete: Paid in about 5 seconds, and her **Payments** page shows the self-billing invoice. The seed has no payouts, so rehearse this once and reset. | "Our best experts come back in one email. Payout setup happens while they wait, so the first payment isn't late." |
| 4:00–4:40 | `ops.` **Sources**, **Sourcing**                      | Show the source types and partner keys, then the possible-duplicates list with its stable IDs.                                                                                                                                                                                                                                                    | "Anyone on ops, or their agents, can push leads through one typed gateway. Duplicates merge themselves."          |
| 4:40–5:00 | This page                                             | Show **At scale**, then the **Asks** box.                                                                                                                                                                                                                                                                                                         | "Built for 80,000 experts. Here's what changes at that size, and three things I need from you."                   |

**If time runs short,** skip Sources (4:00–4:40). **If something fails live,** the local run in
[demo-run.md](demo-run.md) has the full journey step by step.

## At scale

The full review is in **[scaling](scaling.md)** (from the `scale-doc` branch). The numbers that
matter for Aptura's size:

**80,000+ experts**

- **Ranking refuses pools over 50,000** (`MAX_CANDIDATES`, `apps/api/src/modules/matching/ranking.ts:38`).
  With 80K experts and broad project rules, ranking returns `ranking_too_large`. Fix: filter in SQL
  before ranking, or use the pgvector index that already exists but isn't used yet.
- **Search holds up.** It reads in pages of 500, at most 10 per request, and says "partial"
  instead of timing out.
- **Sign-in is capped at 800 per minute for all experts together,** because the rate limit is one
  database row. Fine for normal traffic, tight after a mass email.
- **Running cost (est.):** about $150 to 180 a month today; about $600 to 700 at 10x; $3,000 to
  4,000 at 100x. The database is the biggest line at every size. Claude reads about 10,000 CVs for
  about $7 ($3.50 with the Batches API).

**10,000 payouts**

- **The ops payouts list loads everything** (`payouts.assignments` takes no filters,
  `apps/api/src/modules/payouts/router.ts:66`). Fine for 10 rows, not for 10,000. Task F6 adds
  50-row pages, filters, a summary by status and currency, and "select all ready → pay".
- **Payout jobs share one queue with bulk imports.** A 200,000-contact import can delay payouts
  and emails by hours. The plan splits urgent work (email, CV reading, payouts) from bulk work
  (roadmap item X1, 2 to 3 days).
- **Queuing 10,000 payouts takes under a minute** (est.: the outbox relay moves 250 to 400
  messages a second per worker). Today each payout is then checked every 5 seconds until it
  settles, which is too many calls at that volume (est.); with Trolley, its webhook does the
  settling and polling stays as a backstop.
- **Fees (est.):** Trolley charges $1 (ACH) to $10 (wire + FX) per payout, so 10,000 payouts cost
  about $10,000 to $100,000 in fees depending on the mix of countries.

---

> **Asks for Armin** _(draft, Emmanuel to confirm)_
>
> 1. **Your top 3 priorities** for the first version. We'll go deep on those three and keep the
>    rest standard.
> 2. **Internal tools** you want us to look at or connect to (sourcing, contracts, payouts, Slack),
>    or should we design from scratch?
> 3. **Intros to the two external assessment people,** so the quiz, rubric and Claude assessor
>    match how they already rate experts.
