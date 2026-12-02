# Outbound at scale: managing the chaos

Armin's question: how do we manage many ops members and partners, each running their own
campaigns from their own tools and agents? Our answer is one rule: **work counts when it lands
typed.** Anyone can source anywhere. It enters the platform through the typed intake
([intake](intake.md)), and anything that reaches an expert goes through our guardrails. This page
says what is built, what is planned, why people will choose to use it, and how we stop bad sources.

## The shape

```mermaid
flowchart LR
  A["Anyone: ops, partners, agents<br/>(API, CLI, later MCP)"] --> B["Typed intake<br/>schema, quarantine, dedup"]
  B --> C["Prospects<br/>stable prs_ ID"]
  C --> D["Typed campaigns<br/>templates + sequences"]
  D --> E["Send guard<br/>suppressions, caps, country rules"]
  E --> F["Expert signs up"]
  F --> G["Source scorecard<br/>reply, sign-up, staffed"]
  G -->|live feedback, or throttle| A
```

## 1. Typed, guardrailed campaigns

Nobody writes free-form email. A campaign is a set of typed parts.

| Part                    | Rule                                                                                                                                                                         | Status                                             |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| **Template**            | From the builder, versioned. A sequence pins a template version, so editing later doesn't change a live one                                                                  | Built (`outreach_templates`, builder)              |
| **Sequence**            | Ordered steps with delays, up to 5 steps (extra emails only), quiet hours in the person's zone                                                                               | Built, behind `OUTREACH_SEQUENCES`                 |
| **One a day**           | One email per person per day, across every sequence and first touch                                                                                                          | Built                                              |
| **7-day rule**          | A project sequence waits 7 days after another sequence for the same project emailed the person                                                                               | Built                                              |
| **Contact preferences** | Unsubscribe, `do_not_contact` and suppressions stop everything at once, across merged IDs. Expert mailing preferences (lane M) mute marketing, not onboarding or payout mail | Suppressions built; expert preferences in progress |
| **Stop rules**          | Replied, signed up, unsubscribed, bounced, suppressed, erased, no email                                                                                                      | Built                                              |
| **Per-country rules**   | See below                                                                                                                                                                    | Planned                                            |
| **Review before send**  | A campaign owner previews, then sends. Agents can't send ([mcp](mcp.md))                                                                                                     | Built for ops; the agent rule is a design          |

### Per-country rules

From [compliance-audit](compliance-audit.md) section 3.1. The send guard needs a table of rules by country
and subscriber type (`outreach_jurisdiction_rules`, plus `subscriber_type` on the prospect).

| Where                               | Rule the guard applies                                                    |
| ----------------------------------- | ------------------------------------------------------------------------- |
| UK, company or LLP address          | Cold email allowed with opt-out and a clear source line                   |
| UK, sole trader or private practice | Treated as an individual: needs consent or soft opt-in. Refuse by default |
| Germany                             | Prior express consent for B2B email too. No cold email                    |
| Other EU                            | Treat as consent required until counsel clears the country                |
| US                                  | CAN-SPAM: address, opt-out honoured, one-click unsubscribe                |
| Unknown country or type             | Refuse. Start strict and open up with counsel's sign-off                  |

The guard also needs `lawfulBasis` carried from the record (`consent` only counts with a time and
`consentGiven: true`). Not built yet.

## 2. Quotas

Limits stop one source from drowning the rest. Some exist; the rest are planned.

| Level              | Limit                                                                                | Status                             |
| ------------------ | ------------------------------------------------------------------------------------ | ---------------------------------- |
| Per key            | 60 requests a minute, 120 status reads a minute                                      | Built                              |
| Per source         | CSV 20, agent 30, webhook 120, referral 30, LinkedIn 10 a minute                     | Built                              |
| Per request        | 100 records, 256 kB                                                                  | Built                              |
| Per key a day      | Records accepted, and new records that land quarantined (a high ratio slows the key) | Planned                            |
| Per sending domain | Sends a day, ramped up slowly for a new domain                                       | Planned (`scale-plan.md` Q12)      |
| Per campaign owner | Enrollments a day and active sequences                                               | Planned, needs owner columns (G11) |

## 3. Quality signals

Counts mean little without outcomes. Each source (and each key, and each campaign owner) gets a
scorecard from numbers we already collect.

| Signal                             | Meaning                                                                                     | Where it comes from                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------- |
| **Duplicate rate**                 | Share of pushed records we already had                                                      | Intake `duplicate` and dedup merges     |
| **Quarantine rate**                | Share that failed the schema                                                                | `intake_records` status                 |
| **Reply rate**                     | Replies per email sent. Needs reply detection, which isn't built (ops press "Mark replied") | Sequence stop reason `replied`          |
| **Sign-up rate**                   | Prospects who became experts                                                                | `converted_at`, `signed_up` stop reason |
| **Staffed rate**                   | Sign-ups who passed review and were staffed on a project                                    | Assignments, matched back to the source |
| **Complaint and unsubscribe rate** | Unsubscribes, complaints, bounces per send                                                  | `contact_suppressions`                  |

Staffed rate is the one that matters. A source that sends 10,000 leads and staffs none is noise.
A source that sends 200 and staffs 20 is gold.

## 4. Earn adoption, enforce the guardrails

**No leaderboard, no bounties.** Emmanuel's call: the platform should be good enough that people
choose it. If the typed path is the fastest way to source well, off-platform work moves onto it
without being paid to. Anything that lands typed gets all of the benefits below; anything that
doesn't gets none of them.

### What makes it the fastest way

| Benefit                   | What the user gets                                                                                                                           | Status                                     |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| **Prefilled campaigns**   | Pick a project and the template, pay, audience and sequence arrive filled in. Override what you want, and colour hints show what you changed | Bring back does this; sequences next       |
| **Dedup that saves work** | Leads we already have are merged before anyone emails them twice. No manual merge sessions                                                   | Built                                      |
| **Live feedback**         | Per campaign and per source: sent, replied, signed up, staffed, updated as it happens, not in a weekly report                                | Funnel built; reply and staffed feeds next |
| **Less admin**            | No CSV clean-up (the gate says exactly what's wrong), no suppression lists to keep, no unsubscribe handling, no domain caps to track         | Built                                      |
| **Plain-English errors**  | Quarantine tells a non-technical person which field failed and how to fix it, then replays                                                   | Built; wording to improve                  |
| **Agent-ready**           | The same contract through the CLI now and MCP later ([mcp](mcp.md))                                                                          | CLI built                                  |

How the campaign builder itself should feel is in
[campaign-builder-research](campaign-builder-research.md).

The scorecard in section 3 serves the person who owns the source first. It shows them what works so
they can do more of it. It is not a ranking against colleagues.

### Enforce

Guardrails apply to everyone, in this order, and are driven by the signals in section 3:

1. **Quotas.** Per-key, per-source and per-domain limits in section 2. Trust tiers: a new key starts low and its caps rise with a steady, clean record.
2. **Warn.** The owner sees the number and the reason ("38% of records quarantined").
3. **Throttle.** Lower the key's daily and per-minute caps when quarantine, duplicate or unsubscribe rates stay high.
4. **Hold.** New records from the source wait for a person to review before import.
5. **Revoke.** Ops revokes the key; it takes effect on the next request. A complaint or bounce rate over a set line revokes automatically.

We judge outcomes, not tools, so nothing here depends on trusting the sender's setup.

## What's built and what's next

| Built                                                 | Next (tasks)                                                     |
| ----------------------------------------------------- | ---------------------------------------------------------------- |
| Typed intake, partner keys, quarantine, dedup         | Owner on each key, batch and sequence (G11)                      |
| Templates, sequences (5 steps), one a day, 7-day rule | Per-country send rules, `lawfulBasis` in the guard               |
| Per-key and per-source rate limits                    | Daily caps per key and per domain                                |
| Stop rules, suppressions, funnel per sequence         | Reply detection, scorecard page (G11), throttle and revoke rules |
| `intake_key.used` audit trail                         | Prefilled campaigns, live reply and staffed feedback             |
