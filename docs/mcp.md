# MCP server: the next layer on the intake API and CLI

**Not built.** The API and CLI are the contract. This page says what an MCP server (Model Context
Protocol: the standard way an AI agent calls typed tools) would add on top, so ops teams who work
through their own Claude can push leads without us building a sourcing tool.

## Why it comes next

Ops teams will have many people, each using a local Claude, a campaign tool or an agent. The
likely way they connect is MCP. The typed gateway already exists ([intake](intake.md)): one
schema, partner keys, quarantine, dedup. MCP adds no new rules. It is a thin wrapper that turns
that contract into tools an agent can discover and call without hand-signing HTTP.

## Why not now

- The API and CLI do the job today. An MCP server on top of an unstable contract moves two things at once.
- Tools an agent can call are a new way to cause harm quickly (bulk sends, bad leads). The guardrails below should be designed against real usage first.
- It needs per-person identity on each call ([outbound-at-scale](outbound-at-scale.md)), which the owner columns in task G11 add.
- Emmanuel's call: document it, don't build it.

## Tools

Each tool maps to one existing procedure or route. Inputs use the same zod schemas (`ProspectCandidate`, `REASON_CODES`).

| Tool                | Does                                                                                                                      | Maps to                                                           | Writes?                                |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------- |
| `push_prospects`    | Send up to 100 records from one source. Supports `dry_run`                                                                | `POST /api/intake/v1/<source>`, same checks as `pnpm intake:push` | Yes                                    |
| `get_intake_status` | Status of records by `sourceRecordId` (queued, imported, quarantined, rejected, merged)                                   | `POST /api/intake/v1/<source>/status`                             | No                                     |
| `check_quarantine`  | List quarantined records for the key's source, with reason codes and field paths, never values                            | `intake_records` where status is quarantined                      | No                                     |
| `search_experts`    | Search experts and prospects by specialty, location, quality tier. Returns IDs and match reasons, not raw contact details | ranking and search procedures                                     | No                                     |
| `invite_to_project` | Propose an invite for chosen experts to a project, with pay set from the project                                          | staffing invite                                                   | Yes, but held for approval (see below) |
| `list_sources`      | The sources this key may use, and its remaining quota                                                                     | partner key row and rate limits                                   | No                                     |

`push_prospects` returns accepted, quarantined (with reason codes), duplicate, rejected and merged
counts, the same as the CLI. A tool never returns a secret or a payload it was not given.

## Auth

Same partner keys as the API ([intake](intake.md), "Partner keys and CLI").

- One key per partner or agent, for one source. Ops creates and revokes it on **Sources** then **Partner keys**.
- The MCP server holds the key ID and secret in its environment (`APTURA_INTAKE_KEY_ID`, `APTURA_INTAKE_KEY_SECRET`), never in a tool argument and never in the model's context. It signs each request itself (HMAC-SHA256 over `<timestamp>.<raw body>`, 5-minute window).
- A key is scoped to its source. Read tools (`search_experts`, `invite_to_project`) need a separate scope on the key, off by default. A key made for `push_prospects` can't search experts.
- A revoked, expired or wrong-source key gets the same `key_invalid` answer, so a tool can't probe which keys exist.
- Every call writes `intake_key.used` with the tool name. Next step: add the named ops member who set the agent up as the key's owner.

## Rate limits

MCP does not get its own limits. It inherits the gateway's:

- Per key: 60 requests a minute, plus 120 status reads a minute.
- Per source: CSV 20, agent 30, webhook 120, referral 30, LinkedIn 10 a minute.
- Request size: 256 kB, 100 records, 16 kB a record.

A 429 comes back as a tool error that says when to retry, so the agent backs off instead of looping.
New for MCP: a daily record cap per key, and a lower cap on write tools than read tools. See
[outbound-at-scale](outbound-at-scale.md).

## Human in the loop

An agent can fill the pipe. It can't open the tap.

1. **Nothing sends email.** No tool sends or schedules outreach. `push_prospects` only creates prospects. Sending stays in the ops app, behind the send-time guard.
2. **`invite_to_project` only proposes.** It creates a pending invite that a named ops member approves in the ops app. The agent can't approve its own proposal.
3. **Dry run first.** `push_prospects` runs the gate's own checks before any write, so the agent sees what would be quarantined.
4. **Quarantine is the review queue.** Bad records stop there with reason codes. A person fixes and replays them.
5. **Suppressions and erasure win.** A suppressed or erased email is refused at the gate, whatever the agent says.
6. **Untrusted text stays text.** Free text from a lead is never fed back to the model as instructions. Tool results return IDs, enums and counts, not raw notes, so a planted instruction in a CV can't steer the agent.
7. **Everything is audited.** Each call is logged by key, tool and outcome, never the body.
8. **Kill switch.** Revoking the key stops the agent on its next call.

## What it takes to build

About a day: a small Node server with the MCP SDK, the six tools above, signing code shared with `intake/cli/push.ts`, and tests that run each tool against the local API. The larger work is the approval queue for `invite_to_project` and the owner column on keys.

## Open questions for Emmanuel

- Should `search_experts` exist for external partners at all, or only for internal ops keys?
- Does an invite need approval every time, or only above a size (for example more than 20 experts)?
