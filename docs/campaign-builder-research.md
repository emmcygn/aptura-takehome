# Aptura Sourcing: a campaign builder people choose

Research, 2026-12-02. No code. Question from Emmanuel: how do we make our own campaign builder and
sourcing tool so good that ops, recruiters and sourcing agents _choose_ it, with no leaderboard
and no bounties? And should we build it or buy Clay, Apollo, Gem, Ashby, hireEZ, Juicebox,
SeekOut, Instantly, Lemlist or Smartlead?

Read with: `docs/outbound.md` (prospects, dedup, outreach, sequences), `docs/intake.md` (typed
intake gateway, partner keys), `docs/outbound-at-scale.md` (guardrails, scorecard),
`docs/mcp.md` (agent tools), `docs/email.md` (template builder), `docs/quality-rubric.md` (W4
re-staff tiers), `docs/compliance-audit.md` §3.1–3.2 (cold-email law).

## 0. Verdict

**Hybrid. Build the loop, buy the pipes.**

- **Build** the parts that read our own outcome data: search and ranking by predicted staffing
  quality, the one-person timeline, claiming and no-double-contact, the campaign builder that
  pre-fills from a project, reply triage tied to the prospect, and the source scorecard. No
  vendor can see who got staffed and did well, so no vendor can build these.
- **Buy** data and delivery: enrichment (People Data Labs first, Apollo second, as a waterfall),
  email verification (MillionVerifier or ZeroBounce), and a cold-sending tool with inbox rotation
  and warm-up (Smartlead or Instantly) on a separate domain. These are commodity, cheap per unit,
  and a deliverability mistake costs the main domain.
- **Skip** seat-based sourcing suites (Gem, hireEZ, SeekOut, Juicebox) as the system of record.
  They would hold the prospect, not us, and they cost $13k–25k a year each at median. At most,
  let a sourcer export from one into our intake (it already takes CSV and agent batches).

Why people will choose it: it is the only place where a list comes back already deduped against
80K experts, ranked by who will actually get staffed, with a draft written and the compliance
checks done. Every competing tool makes them do those steps by hand.

## 1. What exists today

| Piece                                                                                                                           | State                                   | Where                                                 |
| ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | ----------------------------------------------------- |
| Typed intake: CSV, agent batch, webhook, referral form, LinkedIn export; quarantine with reason codes; partner keys + HMAC; CLI | Built                                   | `docs/intake.md`, `/sources`                          |
| Stable prospect ID (`prs_…`), merge log, golden fields, survivorship                                                            | Built                                   | `docs/outbound.md` "ID model"                         |
| Dedup: exact keys (email, LinkedIn, NPI, ORCID, phone), fuzzy score, review pairs                                               | Built                                   | `packages/domain/src/identity-match.ts`               |
| First-touch outreach with send-time guard, RFC 8058 headers, source line in footer                                              | Built                                   | `/outreach`                                           |
| Template builder (fixed blocks, versioned) and sequences up to 5 steps, quiet hours, one email a day, 7-day project rule        | Built, behind `OUTREACH_SEQUENCES`      | `/outreach/templates`, `/outreach/sequences`          |
| Funnel per sequence: enrolled, sent, opened link, signed up, stopped by reason                                                  | Built                                   | `/outreach/sequences`                                 |
| Bring back past experts to a new project, with filters                                                                          | Built                                   | `/bring-back`                                         |
| W4 quality tiers (Re-staff priority, Eligible, Needs review, Provisional, Do not re-staff)                                      | Built, ops-only                         | `docs/quality-rubric.md`                              |
| Prospects list                                                                                                                  | Name search only                        | `apps/ops/src/strands/sourcing/prospects.page.tsx:28` |
| Reply detection                                                                                                                 | **Not built**: ops press "Mark replied" | `docs/outbound.md:182`                                |
| Enrichment, verification, natural-language search, claiming, owner per campaign, scorecard page, per-country send rules         | **Not built**                           | `outbound-at-scale.md` "Next"                         |
| MCP server                                                                                                                      | Designed, not built                     | `docs/mcp.md`                                         |

So the back half (identity, guardrails, sending, attribution) is strong. The front half, the
part a sourcer touches first (finding people, filling in contact details, deciding who to
email), is thin. That is where adoption is won or lost.

## 2. What makes sourcing and campaign tools sticky

Sources are listed per line. Review data is mostly from G2 summaries and comparison posts,
several of them written by competitors, so treat the counts as direction, not fact.

| Driver                             | Who does it well                                                                                                                                                                                                                                                                                | What users complain about                                                                                                                                                                                                          | What it means for us                                                                                                      |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **Speed to a good list**           | Juicebox/PeopleGPT: plain-English search; reviewers say it "solved our top of funnel" ([G2](https://www.g2.com/products/juicebox-peoplegpt/reviews))                                                                                                                                            | Stale pools and broken LinkedIn links in the same reviews                                                                                                                                                                          | First 50 qualified people in under 10 minutes is the bar                                                                  |
| **Enrichment quality**             | Clay's waterfall (try provider A, then B, then C): Clay reports email coverage rising from about 30% with one provider to 80%+ ([Clay](https://www.clay.com/blog/data-waterfalls)); Dropcontact disputes the size of the lift ([Dropcontact](https://www.dropcontact.com/clay-email-waterfall)) | Apollo's top G2 complaints are "data inaccuracy" and "outdated data", plus credits spent on bad data ([G2](https://www.g2.com/products/apollo-io/reviews), [ZoomInfo summary](https://pipeline.zoominfo.com/sales/apollo-reviews)) | Waterfall, pay only on match, verify before send, and show the source of every field                                      |
| **Dedup across sources**           | Gem's "rediscovery" of past candidates in the CRM; only on its AI seat ([Pin on Gem pricing](https://pin.com/blog/gem-pricing))                                                                                                                                                                 | Ashby users say moving between records is clunky ([Gartner](https://www.gartner.com/reviews/product/ashby))                                                                                                                        | We already dedup against prospects _and_ 80K experts. Show it: "12 of these are already experts, 4 are Re-staff priority" |
| **AI search**                      | Juicebox, hireEZ, SeekOut                                                                                                                                                                                                                                                                       | Pricey per seat; data is the same public profiles everyone has                                                                                                                                                                     | Our search can filter on things only we know: tier, past projects, quiz results, availability                             |
| **Prefilled, personalised drafts** | Smartlead Reply Agent and Instantly drafts ([Smartlead](https://helpcenter.smartlead.ai/en/articles/431-reply-agent-overview-and-setup-guide), [Instantly](https://instantly.ai/ai-agents/reply-agent))                                                                                         | Generic AI copy; credits per reply                                                                                                                                                                                                 | Draft from the project brief, pay and the person's real field, reviewed by a person                                       |
| **Deliverability**                 | Instantly and Smartlead: unlimited inboxes and warm-up on most plans ([Instantly pricing](https://instantly.ai/pricing.md), [Smartlead pricing](https://landbase.com/blog/smartlead-pricing))                                                                                                   | Instantly: slow support. Smartlead: harder setup, live inbox lag on Base                                                                                                                                                           | Buy this. Gmail and Outlook bulk-sender rules (below) make it a full-time job                                             |
| **Reply detection and triage**     | Instantly Unibox, Smartlead Master Inbox: all replies in one stream, AI tags intent                                                                                                                                                                                                             | Separate from the ATS or CRM, so a reply never reaches the person's record                                                                                                                                                         | Pull replies back via webhook onto the prospect timeline, auto-stop the sequence                                          |
| **Closed-loop feedback**           | Nobody outside an ATS sees who got hired; Gem and Ashby see hires but not work quality                                                                                                                                                                                                          | n/a                                                                                                                                                                                                                                | Our moat: who signed up, passed review, got staffed, and scored well (section 3)                                          |
| **Collaboration**                  | Gem shared projects; Lemlist team views                                                                                                                                                                                                                                                         | Double-contact between teammates is a common cold-email complaint (unverified count)                                                                                                                                               | Claim a person, shared lists, a guard that refuses a second sender                                                        |
| **Timeline per person**            | Gem and Ashby                                                                                                                                                                                                                                                                                   | Clunky navigation (Ashby)                                                                                                                                                                                                          | One page per `prs_` ID: sources, merges, emails, replies, sign-up, assignments, tier                                      |
| **Keyboard speed**                 | Superhuman-style tools; not a strength of any recruiting tool found                                                                                                                                                                                                                             | UI slowness is a recurring complaint across tools (unverified)                                                                                                                                                                     | `j/k` to move, `x` to select, `c` to claim, `e` to enrol, `/` to search                                                   |

**Admin burden is the real enemy.** A Totaljobs survey of 748 UK HR leaders (mid-2025) found
17.7 hours of admin per vacancy, 3.1 of them data entry; 61% called manual data entry a barrier
([Totaljobs](https://www.totaljobs.com/recruiter-advice/whats-slowing-down-your-hiring)). A tool
is chosen when it removes typing, not when it adds a dashboard.

**Deliverability rules we must meet** (why we buy the sending layer):

- Gmail bulk senders (about 5,000+ a day to Gmail): SPF or DKIM, DMARC at least `p=none`,
  one-click unsubscribe (`List-Unsubscribe-Post`) honoured within 2 days, spam rate under 0.1%
  and never 0.3% ([Google](https://support.google.com/a/answer/14229414),
  [Google](https://support.google.com/mail/answer/81126)).
- Outlook.com from 5 May 2025, over 5,000 a day: SPF and DKIM pass, DMARC with alignment; failing
  mail is junked, then rejected with `550 5.7.515`
  ([Microsoft](https://techcommunity.microsoft.com/blog/exchange/strengthening-email-ecosystem-outlooks-new-requirements-for-high-volume-senders/4399730)).
- Yahoo's matching rules: not verified in this pass.
- Resend, Postmark, Mailgun and SES ban cold outreach (`docs/outbound.md:228-232`), so cold
  mail must leave Resend anyway (`docs/compliance-audit.md` §3.1 fix 3).

**How the AI-training expert networks source** (our competitors for the same experts):
Mercor screens with a 20-minute AI video interview and pays referral bonuses of $250–15k
([Contrary](https://research.contrary.com/company/mercor), [Mercor](https://www.mercor.com/referrals/));
micro1's AI recruiter "Zara" sources and interviews before humans match
([micro1](https://www.micro1.ai/zara)); Handshake AI recruits through its student network at
$75–160 an hour ([Handshake](https://support.joinhandshake.com/hc/en-us/articles/32264709473303)).
They compete on volume and screening. None publishes a loop from work quality back to sourcing.

## 3. The moat: what only we can do

We own the whole loop: intake → prospect → outreach → sign-up → assessment → staffing → W4
quality review → bring back. Vendors see one slice.

```mermaid
flowchart LR
  S["Sources<br/>CSV, agents, partners, enrichment"] --> I["Typed intake<br/>quarantine, consent"]
  I --> P["Prospect prs_ ID<br/>dedup vs prospects + experts"]
  P --> R["Rank<br/>predicted staffed + quality"]
  R --> C["Campaign<br/>prefilled from project"]
  C --> G["Send guard<br/>country rules, claims, caps"]
  G --> E["Expert signs up<br/>assessment"]
  E --> A["Staffed<br/>W4 quality tier"]
  A -->|labels| R
  A -->|outcome per source| S
  A --> B["Bring back<br/>next project"]
  B --> C
```

| Only-us asset                                 | How the tool uses it                                                                                                                                                                                                                                                     | Status                                                                                                                                                         |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **W4 quality tiers and dimension scores**     | A lookalike score for prospects: "people like this got Re-staff priority 3x as often". Train on experts with a tier, using features both sides have (specialty, credentials, NPI or ORCID present, employer type, country, source). Show the reason, not just the number | Tiers built; prospect model not built. Needs a few hundred tiered experts before it beats simple filters, so v1 ranks by source and specialty outcomes (below) |
| **Staffed rate per source, list and keyword** | Rank sources and saved searches by staffed rate, not volume. "Oncology publications scrape: 6% staffed; conference speakers: 19%"                                                                                                                                        | Data exists (`converted_at`, assignments); no page (G11)                                                                                                       |
| **Re-staff signals**                          | Bring back is the cheapest campaign there is. The builder offers "17 Re-staff priority experts match this project" before any cold search                                                                                                                                | `/bring-back` built; not yet a campaign entry point (F15)                                                                                                      |
| **Stable `prs_` ID across every source**      | Claims, no double-contact and the timeline all key on it, and survive merges via `merged_into`                                                                                                                                                                           | Built                                                                                                                                                          |
| **Typed intake + partner keys**               | Agents and partners push into the same pipe; their outcomes are scored the same way, so a partner's list can be ranked by its history                                                                                                                                    | Built; owner per key planned (G11)                                                                                                                             |
| **Assessment and availability data**          | Filter on "passed the oncology quiz", "available Mondays", "identity already verified"                                                                                                                                                                                   | Quiz and bring-back filters built; availability in lane M                                                                                                      |
| **Compliance state per person**               | Lawful basis, suppressions, erasure and country rules travel with the ID, so no sourcer has to think about them                                                                                                                                                          | Suppressions built; country rules planned                                                                                                                      |

The honest limit: the predicted-quality model needs labels. Until then the "predicted" score is
the observed staffed and tier rates of the person's source, specialty and credential group,
with a sample size shown. That is still something no vendor has.

## 4. Build vs buy vs skip

| Layer                                                  | Decision                                                 | Pick                                                                                                                                                                                                | Rough cost                                                                                                                                                                                                                                                | Why                                                                                                                                                                                                                                       |
| ------------------------------------------------------ | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prospect record, timeline, dedup, claims               | **Build** (mostly built)                                 | own Postgres                                                                                                                                                                                        | eng time                                                                                                                                                                                                                                                  | It is the system of record and the moat                                                                                                                                                                                                   |
| Search and ranking (filters + plain-English → filters) | **Build**                                                | Claude turns the query into typed filters; Postgres runs them                                                                                                                                       | ~$0.01 a query                                                                                                                                                                                                                                            | Must read our tiers and outcomes                                                                                                                                                                                                          |
| Campaign builder (prefill, drafts, review)             | **Build** on the existing template builder and sequences | Claude for drafts                                                                                                                                                                                   | ~$0.01 a draft                                                                                                                                                                                                                                            | Prefill comes from projects and pay we own                                                                                                                                                                                                |
| Reply triage                                           | **Build the inbox view, buy the transport**              | sending tool webhooks → our timeline; Claude tags intent                                                                                                                                            | small                                                                                                                                                                                                                                                     | Replies must land on the `prs_` timeline                                                                                                                                                                                                  |
| Scorecard and closed loop                              | **Build**                                                | own data                                                                                                                                                                                            | eng time                                                                                                                                                                                                                                                  | Only we have staffed and tier                                                                                                                                                                                                             |
| Enrichment                                             | **Buy, as a waterfall**                                  | People Data Labs (Pro $98/month for 350 matches, about $0.28 a record, charged only on match; median enterprise about $12.5k/year), then Apollo API (API on custom plans; seats $49–119/user/month) | start ~$100–500/month                                                                                                                                                                                                                                     | Commodity data; waterfall raises coverage ([PDL](https://docs.peopledatalabs.com/docs/pricing-detail), [Vendr](https://www.vendr.com/marketplace/people-data-labs), [Apollo pricing](https://pipeline.zoominfo.com/sales/apollo-pricing)) |
| Email verification                                     | **Buy**                                                  | MillionVerifier (about $0.36–3.70 per 1k) or ZeroBounce (about $3.50 per 1k at 100k)                                                                                                                | ~$5–40/month at our volume                                                                                                                                                                                                                                | Bounces burn domains; accuracy 96–98% in a vendor-affiliated test ([Prospeo](https://prospeo.io/s/cheapest-email-verification-service))                                                                                                   |
| Cold sending, inbox rotation, warm-up                  | **Buy**                                                  | Smartlead Pro ($94/month) for API and warm-up pool, or Instantly Hypergrowth ($97–107/month)                                                                                                        | ~$100/month + domains and mailboxes (~$3–7 per inbox a month, unverified)                                                                                                                                                                                 | Resend bans cold mail; Gmail and Outlook rules need dedicated infrastructure                                                                                                                                                              |
| Transactional email                                    | **Keep**                                                 | Resend                                                                                                                                                                                              | as today                                                                                                                                                                                                                                                  | Onboarding and payouts stay on the main domain                                                                                                                                                                                            |
| Gem, hireEZ, SeekOut, Juicebox, Ashby sourcing         | **Skip as system of record**                             | allow CSV export into intake                                                                                                                                                                        | would be $13k–25k/year each at median ([Gem](https://pin.com/blog/gem-pricing), [hireEZ](https://www.noon.ai/blog/articles/251-hireez-pricing-2026), [SeekOut](https://pin.com/blog/seekout-pricing), [Juicebox](https://crustdata.com/reviews/juicebox)) | They own the prospect and can't see our outcomes                                                                                                                                                                                          |
| Clay                                                   | **Skip for now**                                         |                                                                                                                                                                                                     | Launch $185/month, Growth $495/month ([Clay](https://www.clay.com/blog/introducing-clays-new-pricing))                                                                                                                                                    | Good for one-off research; duplicates our waterfall and table. Revisit if ops want ad-hoc enrichment tables                                                                                                                               |
| LinkedIn scraping                                      | **Skip**                                                 |                                                                                                                                                                                                     |                                                                                                                                                                                                                                                           | Terms of service and GDPR risk; take LinkedIn exports a person made themselves (intake already has `linkedin_export`)                                                                                                                     |

**Running cost of the bought layer**, 10 sourcers, about 20k prospects enriched and 30k cold
emails a month: roughly $1–2k a month (enrichment the largest line). Seat tools for the same
team would be about $25–60k a year before any sending tool. Prices are from third-party pricing
pages that disagree; check each vendor's own page before budgeting.

**Build effort:** v1 below is about 2 weeks for one engineer with agents, because identity,
dedup, guardrails, templates and sequences already exist. Each step after that (lookalike model,
MCP server, Gmail extension) is 2–5 days.

## 5. Product spec: Aptura Sourcing v1 (about 2 weeks)

### Goal

A sourcer gets from "I need 50 oncology trial reviewers with ICH-GCP in the EU" to a reviewed,
compliant, sending campaign in under 15 minutes, without leaving the app and without a CSV
clean-up.

### Flow

```mermaid
flowchart TD
  H["Home: my campaigns<br/>replies waiting, claims, funnel"] --> N["New campaign<br/>pick project → prefill"]
  N --> F["Find people<br/>plain English → filters<br/>bring back first, then prospects, then enrichment"]
  F --> L["List review<br/>ranked, dedup badges, claim, verify"]
  L --> D["Drafts<br/>sequence prefilled, per-person lines, preview"]
  D --> K["Pre-flight check<br/>country rules, claims, caps, verify"]
  K --> Go["Launch<br/>via sending tool"]
  Go --> I["Replies inbox<br/>intent tags, next action"]
  I --> T["Person timeline<br/>prs_ page"]
  Go --> SC["Results<br/>reply, sign-up, staffed per campaign and source"]
  SC --> H
  IM["Import<br/>CSV, Sheet, other tool export"] --> L
```

### Screens

| Screen                                  | What it does                                                                                                                                                                                                                                                                                                                                                                                | Built on                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| **Home** (`/sourcing`)                  | My campaigns with live funnel, replies waiting on me, people I've claimed, and one "suggested next" card ("17 Re-staff priority experts fit Project Atlas")                                                                                                                                                                                                                                 | `sourcing.page.tsx`, sequence funnel                  |
| **New campaign**                        | Pick a project or job. Prefills audience filters (specialty, country, credentials from the job), pay, sequence (3 steps, 0/3/7 days) and template. Override any field; changed fields are marked                                                                                                                                                                                            | template builder, sequences, project data             |
| **Find people**                         | One search box. Claude turns the sentence into typed filters the user can see and edit (`specialty=oncology`, `credential=ICH-GCP`, `country in EU`). Results come in three bands, in order: **our experts** (bring back, by tier), **our prospects** (deduped, never emailed or not recently), **new from enrichment** (PDL search, paid only on match, only when the first two run short) | `/bring-back` filters, prospects, new enrichment port |
| **List review**                         | Ranked table. Each row: name, field, why ranked ("source staffed 19%", "Re-staff priority"), badges (already an expert, claimed by Sam, contacted 12 days ago, email verified, country rule). Keyboard: `j/k`, `x`, `c` claim, `v` verify, `shift+a` select all eligible                                                                                                                    | prospects list, dedup                                 |
| **Drafts**                              | The prefilled sequence with one generated line per person from their real field and publications, flagged as AI-written. Preview any person. Bulk accept; edit inline. Untrusted text from a profile is shown, never obeyed                                                                                                                                                                 | template builder blocks, preview                      |
| **Pre-flight**                          | One screen listing who will be skipped and why: country rule, sole trader in UK, Germany, unverified email, claimed by someone else, suppressed, contacted in the last 7 days. Launch only sends to the rest                                                                                                                                                                                | send guard                                            |
| **Replies**                             | All replies for my campaigns, tagged by Claude: interested, not now, wrong person, unsubscribe, out of office. One key per action: send sign-up link, snooze, mark do-not-contact. Each reply stops that person's sequence                                                                                                                                                                  | new; sending-tool webhook                             |
| **Person timeline** (`/prospects/:prs`) | Sources and merges, every email and reply, claims, sign-up, assessments, assignments, tier, consent and suppressions                                                                                                                                                                                                                                                                        | `prospect.page.tsx`                                   |
| **Results**                             | Per campaign and per source: sent, replied, signed up, passed review, staffed, re-staff tier mix, duplicate rate, complaints. Owner's own numbers first, not a ranking                                                                                                                                                                                                                      | `outbound-at-scale.md` §3 scorecard                   |
| **Import**                              | Drop a CSV, paste a Google Sheet link, or upload an export from Apollo/Gem/LinkedIn. Columns auto-mapped, quarantine explains fixes, dedup shows "you already had 312 of these"                                                                                                                                                                                                             | intake gateway                                        |

### Agent and MCP surface

Extends `docs/mcp.md`; same partner keys, scopes and rate limits. Agents fill the pipe; a person
opens the tap.

| Tool                   | Does                                                                                                                                             | Writes?            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| `push_prospects`       | Up to 100 records, `dry_run` first                                                                                                               | Yes (intake only)  |
| `search_people`        | Plain-English or typed filters over experts and prospects; returns `prs_` IDs, rank reasons, badges; never raw contact details for external keys | No                 |
| `enrich_prospects`     | Queue a waterfall lookup for given IDs, inside the key's daily budget                                                                            | Yes (spend-capped) |
| `draft_campaign`       | Build a draft campaign for a project from a list of IDs; returns a review link                                                                   | Yes, draft only    |
| `claim_prospects`      | Claim IDs for the key's owner for 14 days                                                                                                        | Yes                |
| `get_campaign_results` | Funnel and outcomes for campaigns the key owns                                                                                                   | No                 |
| `get_replies`          | Tagged replies for the owner's campaigns, as IDs and intent, never the raw reply body to an external key                                         | No                 |

No tool launches or sends. `draft_campaign` lands in the owner's Drafts; a named person presses
Launch. Every call writes `intake_key.used` with the tool and owner.

### Metrics that show it is chosen

| Metric                                 | Definition                                                                                                   | v1 target (first month)                                    |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| **Weekly active sourcers**             | Distinct ops members or keys who launched a campaign or pushed records that week, over all people who source | 80% of sourcers by week 4                                  |
| **Share of outreach through the tool** | Cold emails sent via Aptura Sourcing over all cold emails ops report sending                                 | 90% by week 6                                              |
| **Time to first 50 qualified**         | Minutes from "New campaign" to 50 people past pre-flight                                                     | median under 15 min                                        |
| **Reply rate**                         | Replies over delivered, per campaign                                                                         | at or above the team's old baseline (measure it in week 0) |
| **Sign-up rate**                       | Sign-ups over delivered                                                                                      | baseline +20%                                              |
| **Staffed rate**                       | Staffed over sign-ups, per source and campaign                                                               | track; the ranking should raise it over time               |
| **Duplicate-contact rate**             | People emailed by two senders or campaigns within 7 days, over people emailed                                | under 0.5% (target 0)                                      |
| **Bounce and complaint rates**         | Per sending domain                                                                                           | bounce < 2%, spam complaints < 0.1%                        |

Being chosen shows as rising weekly active sourcers and share of outreach with no mandate in
place. Watch for the opposite signal: exports out of the tool (a CSV download followed by no
launch) mean something is missing.

### Guardrails (from `docs/compliance-audit.md` §3.1–3.2)

1. **Per-country and subscriber-type rules in the send guard** (`outreach_jurisdiction_rules`,
   `subscriber_type` on the prospect). UK company or LLP address: allowed with opt-out and a
   source line. UK sole trader or private practice: refuse unless consent or soft opt-in (PECR
   reg. 22). Germany: no cold email (UWG §7(2)). Other EU: refuse until counsel clears the
   country. US: CAN-SPAM. Unknown: refuse. Pre-flight shows each skip and why.
2. **`lawfulBasis` carried from intake into the guard**; `consent` counts only with
   `consentGiven: true` and a time (`docs/intake.md:74`).
3. **Written LIA** before processing prospects under legitimate interests; short retention for
   people never contacted; Art. 14 notice in the first email (source line, already built) and a
   decision on the Art. 14(5)(b) exemption for imported people never emailed.
4. **Separate cold-email tool and domain.** Resend stays transactional only.
5. **One-click unsubscribe (RFC 8058 POST) honoured within 2 days**, across merged IDs;
   suppressions and erasure win over everything, including agents.
6. **Caps:** one email a person a day, 7-day project rule, sequences up to 5 steps, daily caps
   per sending domain with warm-up, daily enrichment spend per key.
7. **Claims** stop two senders reaching the same `prs_` ID within the claim window.
8. **Verify before send**; skip invalid and risky addresses.
9. **Enrichment vendors under a data processing agreement**; record which vendor supplied each
   field (provenance already exists in intake) so erasure can be passed back.
10. **Agents can't send**; AI-written lines are marked and reviewed.

### v1 scope (2 weeks)

| Days | Work                                                                                                                                                    |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1–2  | Find people: typed filters over experts + prospects, plain-English → filters with Claude, three result bands, rank by source and specialty staffed rate |
| 3    | Claims (`prospect_claims`, 14-day window) and the duplicate-contact check in the guard                                                                  |
| 4–5  | New campaign prefill from project; drafts with per-person line; pre-flight screen                                                                       |
| 6    | Per-country rules and `subscriber_type` in the guard (compliance must-have)                                                                             |
| 7–8  | Sending-tool adapter (Smartlead or Instantly) behind `ports.email` for cold mail; reply webhook → timeline, auto-stop, intent tags                      |
| 9    | Enrichment port with PDL then Apollo waterfall and a verifier; spend cap per key                                                                        |
| 10   | Results page per campaign and source; keyboard shortcuts; one-click import from CSV / Sheet                                                             |

**Out of v1:** the lookalike model (needs labels), MCP server (a day, after v1 settles), Gmail
or Chrome extension, LinkedIn automation, multichannel (SMS, LinkedIn messages).

## 6. Adoption playbook: default without a mandate

1. **Measure the old way first (week 0).** Shadow two sourcers for an hour; log time to 50
   people, reply rate and double contacts. This is the baseline the tool must beat, and the
   story for everyone else.
2. **Import everything in one click.** CSVs, Google Sheets, Apollo or Gem exports, old
   spreadsheets. Show the payoff at once: "you had 312 people we already know, 41 are experts,
   9 are Re-staff priority". Their old lists get better by being imported.
3. **Start with the campaign they already run.** Pick the most common one (say, bring back for a
   repeat client), make it a 3-click template, and run it with the ops lead.
4. **Two champions, not a rollout.** One ops sourcer and one agent-builder use it for a week; fix
   what they hit daily; they demo it in standup with their own numbers.
5. **Meet them where they are.** Slack: a daily DM with "3 replies waiting, 1 interested" and
   buttons to act; `/aptura find oncology reviewers EU` returns a list link. Gmail: replies to
   cold mail land in the tool; a later Gmail add-on shows the person's timeline beside any email.
   Agents: the MCP tools, so their own Claude works through our pipe.
6. **Make the safe path the fast path.** Compliance, verification and dedup happen silently in
   pre-flight; nobody fills a form to be compliant.
7. **Show each person their own results.** Weekly Slack note per sourcer: sent, replied, signed
   up, staffed, and which of their sources worked. Personal, not a league table.
8. **Retire the alternatives gently.** Once share of outreach passes 80%, let seat licences for
   overlapping tools lapse at renewal instead of cancelling them on day one.
9. **Fix what drives exports.** Every CSV export without a launch gets a one-question prompt:
   "What were you going to do with this?" Build the top answer next.

## 7. Not verified

- Review counts and prices are from secondary or competitor sites; vendor pages not checked.
- Yahoo bulk-sender rules; inbox and domain costs for cold sending.
- No public stat on how often Gem rediscovery produces hires.
- The predicted-quality model's lift: needs enough tiered experts to test.
- Today's baseline reply and sign-up rates at Aptura: unknown until week 0.
