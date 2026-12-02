# Sourcing intake gateway

One typed entry point for candidate data from any source: a CSV, a sourcing
agent's batch, a partner webhook, a referral form, a LinkedIn export. Each
record is checked strictly, normalised into one canonical shape and queued
into the outbound prospect schema ([outbound.md](outbound.md)), so it gets a
stable prospect ID and goes through the same dedup, merges and review queue as
everything else.

The code is in `apps/api/src/modules/outreach/intake/`. The ops page is
**Sources** (`/sources`).

## How a record flows

```mermaid
flowchart LR
  subgraph Transports
    H["POST /api/intake/v1/:source<br/>HMAC-signed, 5-min window"]
    O["Ops test send<br/>outreach.intake.testSend"]
    R["Ops replay<br/>outreach.intake.replay"]
  end
  H --> L
  O --> L
  L["Request rules<br/>size cap, batch cap,<br/>per-source rate limit"] --> E["Envelopes<br/>{source, sourceRecordId,<br/>receivedAt, schemaVersion, payload}"]
  R --> G
  E --> G
  subgraph Gate["Gate (one transaction per request)"]
    G["Source adapter<br/>raw shape → draft"] --> C["canonicalize<br/>normalise + strict zod"]
    C -->|valid| Q[("intake_records<br/>status queued<br/>candidate held")]
    C -->|invalid| X[("intake_records<br/>status quarantined<br/>payload + reasons held")]
    C -->|erased / suppressed| J[("status rejected<br/>nothing held")]
  end
  Q -->|enqueueInTx| W["Worker<br/>outreach.import_intake_record"]
  W -->|importRecords| P[("prospect_source_records<br/>+ new prospect (prs_ ID)")]
  W -->|enqueueInTx| D["outreach.resolve_identities<br/>(W1 dedup)"]
  D --> M[("merges / review pairs")]
  X -->|ops fixes payload| R
```

## The envelope and the canonical candidate

Every transport turns what it receives into envelopes:

| Field            | Meaning                                                               |
| ---------------- | --------------------------------------------------------------------- |
| `source`         | `csv`, `agent_batch`, `webhook`, `referral_form` or `linkedin_export` |
| `sourceRecordId` | The sender's ID for the record (printable, up to 200 characters)      |
| `receivedAt`     | Set by the gateway, not the sender                                    |
| `schemaVersion`  | The envelope version. Only `1` is accepted; others are quarantined    |
| `payload`        | The source's raw record, read only by that source's adapter           |

An adapter maps its payload to a draft, and `canonicalize` (`candidate.ts`)
turns the draft into one `ProspectCandidate`. `prospectCandidateSchema` is
strict all the way down:

- **Name:** `full`, `given`, `middle`, `family`, `prefix`, `suffix`. Full names
  are split: honorifics, post-nominals (`MD`, `PhD`; ambiguous ones such as
  `DO` only after a comma or with dots), `Family, Given` form, particles kept
  with the family name (`van der Berg`, `de la Cruz`). ALL CAPS and all lower
  case are fixed; mixed case (`McAllister`, `DeAndre`) is kept. Digits and
  symbols are refused.
- **Emails** (up to 5): lower-cased, `mailto:` and `Name <addr>` removed,
  common-subset syntax only, alphabetic TLD.
- **Phones** (up to 5): E.164. `+` or `00` is international; otherwise the
  number is read in the record's country (default US) with its trunk `0`
  dropped. Extensions are kept apart. North American area codes and
  exchanges can't start with 0 or 1.
- **LinkedIn** profile slug (company pages refused), **NPI** with its Luhn
  check digit, **ORCID** with its ISO 7064 check digit.
- **Jobs** (organization, title, partial dates `YYYY[-MM[-DD]]`, current):
  real dates, not in the future, start before end, a current job has no end.
- **Credentials**, **location** (ISO 3166 country), **specialties**,
  **headline**, **notes**.
- **Consent:** `lawfulBasis` (`consent`, `legitimate_interest`, `contract`),
  from the record or the adapter's default. `consent` needs `consentGiven:
true` and a time; `consentGiven: false` is quarantined.
- **Provenance:** for every present field, where it came from in the source
  (`column:Email Address`, `json:positions`, `adapter-default`), the adapter
  version, and whether it is untrusted free text.
- A record needs at least one identifier besides the name (email, phone,
  LinkedIn, NPI or ORCID). A name alone can only fuzzy-match, so it could
  merge two different people.

## The gate's rules

| Rule                | What happens                                                                                                                                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Strict validation   | Every reason is collected in one pass and saved as `{code, path}`. Codes are the fixed list `REASON_CODES`; paths name fields, never values.                                                                                                            |
| Quarantine          | Invalid records keep their raw payload, reasons and email hashes in `intake_records` until fixed. Ops replays them from the Sources page.                                                                                                               |
| Idempotency         | One row per `(source, sha256(sourceRecordId))`. A queued, imported or rejected record sent again is a `duplicate` no-op. A quarantined one is re-checked (fix at source and resend). The worker skips a record that is no longer queued.                |
| Rate limit          | Per source, shared by every API process (`rate_limits`): CSV 20/min, agent 30/min, webhook 120/min, referral 30/min, LinkedIn 10/min.                                                                                                                   |
| Size                | 256 kB per request body, 100 records per request, 16 kB per record. A bigger record is rejected and nothing is kept.                                                                                                                                    |
| Unknown fields      | Refused (quarantined as `unknown_field`) at any depth by default. The LinkedIn export strips them and saves only their names, because the export gains columns. A CSV with an unknown column is refused whole.                                          |
| Untrusted free text | NFC, control, zero-width and bidi characters removed, whitespace collapsed, lengths capped. It is shown as text and never fed to a template or a model as instructions.                                                                                 |
| Signed HTTP         | `x-aptura-timestamp` (Unix seconds) and `x-aptura-signature: v1=<hex HMAC-SHA256 of "<timestamp>.<raw body>">`. More than 5 minutes off is refused; several `v1=` values are allowed while a key rotates. Only `webhook` and `agent_batch` accept HTTP. |
| Erasure             | A suppressed or erased email hash is refused at the gate and again by the worker. `outreach.eraseProspect` drops any queued or quarantined copy (`purgeHeldIntake`).                                                                                    |

## Privacy

- Nothing logs a payload. The HTTP route logs the status and counts; the worker
  logs the outcome. Events (`intake_record.received`, `.replayed`, `.imported`)
  carry IDs and enums only, and job payloads only `intakeRecordId`.
- `intake_records` keeps provenance metadata once a record is imported. The
  candidate is held only while queued, the raw payload only while quarantined
  (a check constraint enforces both).
- The richer fields (other emails and phones, job history, credentials,
  consent, provenance) go into the W1 source record's `raw.intake`, which W1's
  erasure clears with the rest of the record.
- The referral form's referrer is checked but never stored outside a held
  quarantine payload.

## Adding a source

1. Add the source name to `INTAKE_SOURCES` in `packages/db/src/schema/intake.ts`
   and generate a migration (the check constraints list the sources).
2. Write `apps/api/src/modules/outreach/intake/adapters/<source>.ts` exporting an
   `IntakeAdapter`:
   - a `z.object` for the raw payload, read with `readPayload(schema, payload,
'refuse' | 'strip', nested)`;
   - `map(payload)` returning a `CandidateDraft` and `origins` (canonical field →
     where it came from);
   - `version` (`<source>@1`), `prospectSourceKind` (which W1 kind it counts as
     for survivorship), `defaultLawfulBasis`, `rateLimit`, `signedHttp`,
     `format` (`json` or `csv`);
   - made-up `samples.valid` and `samples.invalid` (`@example.com` only).
3. Add one line to `ADAPTERS` in `intake/sources.ts`.
4. Run `pnpm --filter @aptura/api exec vitest run src/modules/outreach/intake/adapters.test.ts --update` once to write
   its golden files under `intake/fixtures/`, read them, and commit them.

For a CSV source with its own columns, add its column list and ID rule to
`csvRecords` in `transport.ts`. Nothing else changes: the gate, worker, ops
page and dedup are source-agnostic.

## Next steps

- Give each partner its own signing key through `@aptura/config`. This version
  derives one key per source from `SESSION_SECRET`, so only Aptura's own test
  send can sign today.
- A public referral form page posting to `referral_form`.
- Only the first email and phone are W1 match keys; the rest are kept in
  `raw.intake`. Matching on all of them needs a W1 change.
- A retention job for quarantined payloads (proposed: 30 days).
- Carry `consent` into the outreach send-time guard.

## Where things are

| What                                   | Where                                                                |
| -------------------------------------- | -------------------------------------------------------------------- |
| Schema (migration `*_sourcing_intake`) | `packages/db/src/schema/intake.ts`                                   |
| Canonical candidate, reason codes      | `intake/candidate.ts`                                                |
| Normalisers                            | `intake/normalize.ts`                                                |
| Adapters and registry                  | `intake/adapters/*.ts`, `intake/sources.ts`                          |
| Gate, replay, erasure purge            | `intake/gate.ts`                                                     |
| Worker import                          | `intake/importer.ts`                                                 |
| HTTP route, signatures, transports     | `intake/http.ts`, `intake/signature.ts`, `intake/transport.ts`       |
| Ops procedures and page                | `intake/router.ts`, `apps/ops/src/strands/sourcing/sources.page.tsx` |
| Tests                                  | `intake/*.test.ts`, `intake/fixtures/`, `e2e/intake.spec.ts`         |
