# Compliance audit: UK HQ, experts worldwide

The question this answers: **"What would stop us launching with real experts, and in what order do we fix it?"** It builds on [compliance](compliance.md), which covers e-signature law, identity-check providers, tax forms, GDPR lawful bases and licences. This page adds the laws and flows that page doesn't cover. The long version, with every source, is in `project-context/specs/compliance-audit.md`.

_Not legal advice. Each fix that needs a legal judgement needs a UK solicitor and local counsel in each country we pay experts in._

## Risks at a glance

| #   | Area                                      | Risk                                     | Today                                                                                  | Fix                                                                                                                                                 |
| --- | ----------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Cold outreach (UK PECR, EU ePrivacy)      | High                                     | Source named in footer, RFC 8058 headers, suppressions ([outbound](outbound.md))       | UK sole traders and German professionals need consent first. Add per-country rules to the send guard, write the LIA, use a separate cold-email tool |
| 2   | Expert erasure and retention              | High                                     | `eraseExpert` refuses; no retention jobs ([architecture](architecture.md))             | Finish hooks; 12-month prospect and 30-day quarantine jobs                                                                                          |
| 3   | MNPI, conflicts, attestations             | High                                     | None                                                                                   | Per-project conflict + MNPI attestation step before staffing; public-company employee and official checks                                           |
| 4   | Payout tax forms, self-billing, sanctions | High                                     | Practice provider ([payouts](payouts.md))                                              | Trolley; self-billing agreement in the MSA; screening before the offer                                                                              |
| 5   | Ops access and audit                      | High                                     | One `ops` role, no MFA, demo ops open to all IPs, shared DB credentials, no CloudTrail | MFA/SSO, IP allow-list, ops sub-roles, separate DB roles, CloudTrail + GuardDuty                                                                    |
| 6   | AI quality assessor                       | Med, High for EU experts from 2 Dec 2027 | Off by default; a person decides ([quality rubric](quality-rubric.md))                 | EU AI Act Annex III 4(b) high-risk. Add a notice, a fairness tab on `/quality/eval`, ≥ 6-month logs, or keep it off for EU experts                  |
| 7   | Transfers and residency                   | Med                                      | `us-east-1`                                                                            | Move prod to `eu-west-2` before launch; transfer register and TRA                                                                                   |
| 8   | UK right to work (from 1 Oct 2026)        | Med, needs checking                      | Not considered                                                                         | New rules cover individual subcontractors and matching platforms. Get counsel's view; if in scope, check through a certified digital provider       |
| 9   | Identity biometrics                       | Med                                      | Practice provider                                                                      | DPIA, explicit consent, non-biometric fallback                                                                                                      |
| 10  | CV parsing with Claude                    | Med                                      | Demo only, made-up CVs                                                                 | DPIA, drop special-category hints, set how long CV text is kept                                                                                     |
| 11  | Partner intake data                       | Med                                      | Strict gate, lawful basis per record ([intake](intake.md))                             | Data-sharing agreement with partners; carry consent into the send guard                                                                             |
| 12  | IR35 / employment status                  | Med                                      | Not considered                                                                         | Ask about a personal service company (PSC) at onboarding; keep the end client's status determination; add status terms to the MSA                   |
| 13  | Anti-bribery (Bribery Act s7)             | Med                                      | Not considered                                                                         | Public-official question, ops approval, fee cap, clause                                                                                             |
| 14  | Licence checks                            | Med                                      | Manual                                                                                 | NPPES job, re-check at each staffing                                                                                                                |
| 15  | SOC 2 / ISO 27001 / pen test              | Med                                      | Good controls, no certification                                                        | Cyber Essentials, then SOC 2; pen test before first enterprise client                                                                               |
| 16  | VAT and platform reporting                | Low-Med                                  | "Not VAT registered" on invoices                                                       | VAT number field; reverse-charge wording for overseas experts; ask a tax adviser about UK/DAC7 platform reporting                                   |
| 17  | HIPAA                                     | Low                                      | Not considered                                                                         | Client terms: de-identified material only; BAA only on request                                                                                      |
| 18  | CCPA, NYC AEDT                            | Low now                                  | Not considered                                                                         | Revisit at $26.6M revenue or NYC hiring use                                                                                                         |
| 19  | Accessibility                             | Low                                      | AA contrast fixes landed                                                               | axe-core in Playwright; accessibility statement                                                                                                     |

## Provider picks (checked 2 Dec 2026)

- **E-signature: DocuSign developer sandbox.** It's free, needs no card, supports embedded signing, and offers eIDAS AES/QES as paid add-ons. BoldSign stays the cheaper choice for production.
- **Identity: Stripe Identity for the demo, Persona for production.** The demo runs Stripe Identity in test mode, because its test mode needs no business verification. Persona is the production pick: 200+ countries, US or EU hosting, and a free tier of 500 checks a month. Stripe Identity covers 120+ countries at £1.25 per check, with no EU-only storage.
- **Payouts: Trolley, then Stripe Global Payouts.** Two corrections to [payouts](payouts.md):
  - Trolley's pricing is now sold in modules. Pay and Tax are about $2.4k a year each, and the Tax module covers one jurisdiction, so check with sales.
  - Stripe Global Payouts now lets UK senders pay 100+ countries. It's no longer limited to the US, UK, EEA, Canada and Switzerland.
- **Others:** Payoneer is the third choice. Wise has no tax forms. Deel costs $49 per contractor per month, which is too much for short engagements.

## Buy or build

| Buy                                                                                                                                                                            | Build                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E-sign, identity, sanctions screening, payouts and tax forms, cold-email tool, right-to-work check (if needed), SOC 2 platform and auditor, pen test, privacy solicitor's time | MNPI/conflict/anti-bribery attestation step, per-country outreach rules, erasure + retention + access-request export, licence lookup job, AI fairness tab, ops MFA and sub-roles |

## Data residency

**Move the whole production stack to `eu-west-2` (London) before launch, as one region.**

- There's no production data yet, so the move is a CDK change, not a migration.
- It removes our own UK-to-US transfer, and UK and EU clients expect it.
- It costs about 10 to 15% more.
- Don't split regions by where an expert lives. That costs months of work for little legal gain.
- Anthropic, Resend, Trolley and the identity-check provider still process outside the UK. List them in the transfer register.

## Pre-launch must-haves

1. **Paperwork and erasure.**
   - Finish expert erasure and the retention jobs.
   - Write the privacy notices, the sourcing LIA, a DPIA (identity, CV parsing, AI assessor), the record of processing and the transfer register.
2. **Real providers and one MSA revision.**
   - Sign DPAs with each provider.
   - The MSA revision covers self-billing, MNPI and confidentiality, anti-bribery, PSC/IR35 status, data handling and "no PHI".
   - Get counsel's view on the right-to-work rules.
3. **Compliance gate in the pipeline.**
   - Conflict and MNPI attestation.
   - Questions about the expert's current employer and any public-official role.
   - Sanctions screening before the offer.
4. **Lawful outreach.**
   - Per-country and subscriber-type rules in the send guard.
   - Consent carried from intake.
   - A separate cold-email tool and domain.
   - A one-click unsubscribe POST route.
5. **Security baseline.**
   - Production in `eu-west-2`.
   - Ops MFA and IP allow-list, ops sub-roles, separate DB roles, CloudTrail and GuardDuty.
   - Email verification at sign-up.
   - A pen test before the first enterprise client.

## First 90 days, then later

- **90 days:**
  - Cyber Essentials, then start SOC 2.
  - Licence lookup job.
  - AI notice and fairness tab.
  - Bounce and complaint webhooks.
  - Access-request export and undoing a wrong merge.
  - VAT number and reverse-charge wording on invoices.
  - Audit event for ops viewing an expert record.
  - Restore test.
  - axe-core in CI.
- **Later:**
  - EU AI Act high-risk duties by 2 Dec 2027, if Claude scores EU experts.
  - SOC 2 Type 2 or ISO 27001.
  - HIPAA project mode.
  - CCPA and NYC AEDT, when thresholds are met.
  - Claude through Bedrock in an EU region, if a client requires EU-only processing.

## Key sources

- ICO, B2B marketing and PECR: https://ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/business-to-business-marketing/
- EU AI Act Annex III: https://artificialintelligenceact.eu/annex/3/. AI Omnibus timing (Annex III from 2 Dec 2027): https://www.whitecase.com/insight-alert/eu-ai-omnibus-enters-force-amending-ai-act
- UK right to work from 1 Oct 2026: https://www.dlapiper.com/insights/publications/2026/08/be-aware-uk-draft-right-to-work-guidance-clarifies-the-expanded-regime
- IR35: https://www.gov.uk/guidance/understanding-off-payroll-working-ir35
- UK-US data bridge: https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/international-transfers/adequacy-regulations/how-does-the-uk-extension-to-the-eu-us-data-privacy-framework-work
- 1099 threshold of $2,000 from 2026: https://www.littler.com/news-analysis/asap/tax-bill-changes-1099-reporting-thresholds
- HIPAA business associates: https://www.hhs.gov/hipaa/for-professionals/privacy/guidance/business-associates/index.html
- Expert-network MNPI norms: https://goodwinlaw.com/publications/2022/05/05_02-secs-division-of-examinations-issues-risk
- Providers:
  - DocuSign sandbox: https://www.docusign.com/developers/sandbox
  - Persona security: https://withpersona.com/security
  - Stripe Identity: https://docs.stripe.com/identity
  - Trolley pricing: https://trolley.com/pricing
  - Stripe Global Payouts countries: https://docs.stripe.com/global-payouts/recipient-countries
