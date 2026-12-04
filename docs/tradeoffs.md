# Trade-offs

The focused thesis is: get an expert to a credible profile quickly, then give ops one clear
project pipeline for moving that person into work.

## Built in depth

- A resumable two-step expert setup using one server-owned completion rule.
- A shared project/job/application model across the expert and ops apps.
- Application review, offers, accepted project terms and staffing with transaction and race
  protections in the important write paths.
- Synthetic seed states and browser journeys for demonstrating the flow.
- A production-shaped AWS deployment with private data services and explicit demo departures.

## Built as practice or demo behavior

- Identity and e-signing have local fakes and optional provider test modes. They do not prove a
  production provider integration.
- Payouts use a Trolley-shaped fake. No bank details or money move.
- `CV_PARSING=demo` matches known words. It does not understand a CV. Claude mode is optional and
  is not approved for real CVs.
- The sourcing-agent button inserts canned people. Sequence sending is off by default.
- Quality scoring defaults to deterministic text heuristics, not a validated assessor.
- Email is caught locally or redirected to one inbox in the hosted demo.

## Cut or deferred

- Real erasure and retention automation. This blocks real personal data.
- Real payouts, tax forms, sanctions, licence and worker-status checks.
- Video interviews and written answers as live steps (they exist in the data model only).
- Scheduled automatic chases (chasing is one click per column today).
- Contract-template administration, automated onboarding chases and a full expert directory.
- A real sourcing agent, campaign builder and MCP surface.
- Production SSO/MFA, narrow ops roles and a completed compliance programme.

## Known hosted limitation

- CloudFront serves the SPA shell with HTTP 200 for unknown browser paths. Both clients then
  render their tested **Page not found** screen, but crawlers and HTTP-only monitoring still see a
  soft 404. Returning an edge-level 404 would require route-aware hosting behavior and is deferred.

## Why

A take-home benefits more from a coherent vertical slice than a wide platform claim. The extra
modules show possible extension points, but they also create review noise and unfinished edges.
The handover therefore presents them as secondary prototypes and keeps the demo on onboarding
and the project pipeline.
