# Proposed demo mode for a production build

**Mostly built in `ffb720f`, but not independently reviewed.** These parts differ from the
proposal: the banner is added to the demo's built pages by `infra/lib/demo/banner.ts`, not by an API
query. A new `demo-seed` command runs the one-time seed. Practice quizzes use the same check.
The tests that need Postgres haven't been run with this change. The original proposal follows. Until then, the `demoMode` gate in
[release-gates.json](../infra/demo/release-gates.json) stays closed and the demo can't be built for
AWS.

## Why it's needed

- In production, fake providers are refused in `container.ts`, `fake-environment.ts` and the
  `fake-providers` router. **That protection must stay.**
- Test or development mode would turn off secure cookies and trust `x-aptura-app` instead of the edge
  header. **Never host the app in either mode.**
- **Practice quizzes are a separate decision.** `practice.ts` refuses them in production in 3 places.
  Without them, reviewers can't finish the local demo's quiz step. Their code has other owners.

## Threat model

| Risk                                                  | What stops it                                                                                                           |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Someone turns on demo mode in real production         | It's off by default and tied to this demo's two site addresses, bucket and queue. Every provider must be fake.          |
| Its settings are copied to another deployment         | The ID won't match. **It isn't a secret:** anyone who can change every setting can work out a new ID.                   |
| Real and fake providers are mixed                     | Startup fails if any provider isn't `fake` or `ANTHROPIC_API_KEY` is set.                                               |
| Someone signs in as the wrong role or on another site | Cookies, origin checks and edge checks don't change. nginx works out the site from CloudFront's secret.                 |
| Someone copies the site header                        | nginx replaces it. Without a correct secret, nginx returns 403.                                                         |
| Someone else's CloudFront distribution calls us       | It can use CloudFront's addresses, but it doesn't have either secret.                                                   |
| An expert answers for someone else                    | The current ownership, role, account and answer-ID checks stay.                                                         |
| Someone enters real personal data                     | Both apps always show the warning, only invited reviewers get in, and all data is deleted. **A warning can't stop it.** |
| Fake results are mistaken for real ones               | Both apps always show the warning. Never export this data or reuse it as evidence.                                      |
| A container is taken over                             | It can't use the server's AWS role. It can still use its own role, its app settings and the database login.             |

Not covered: a malicious AWS administrator, main-branch reviewer or server administrator.

## Exact proposal

1. **`packages/config/src/env.ts`:** add optional `DEMO_DEPLOYMENT_ID`, which must be 64 lowercase
   hex characters. Treat an empty value as unset. If it's set, refuse to start unless all of these are
   true:
   - `NODE_ENV` is `production`.
   - All 5 `*_PROVIDER` settings are exactly `fake`, and `ANTHROPIC_API_KEY` is unset.
   - `S3_ENDPOINT`, `SQS_ENDPOINT` and the static S3 keys are unset.
   - `EXPERT_APP_URL` and `OPS_APP_URL` are different, exact `https://<id>.cloudfront.net` origins.
     `API_URL` is the expert origin plus `/api`.
   - The ID is the SHA-256 of these lines, each ending in a newline: expert URL, ops URL, bucket, queue
     URL. Compare it with the same calculation in `infra/demo/host/release.sh`.
2. **One helper, `isApprovedDemo(env)`:** returns true only for settings that passed those checks.
   Everything below uses it. Nothing else reads the setting, and `NODE_ENV` stays `production`.
3. **`fake-environment.ts` and `container.ts`:** the current production check also covers later calls
   inside each provider. Keep that. Add a separate demo state that `buildContainer` sets only after all
   5 providers pass. It allows only the 5 built-in fake classes. Keep `productionApproved` false, and
   refuse a custom provider that returns or wraps a fake.
4. **`core/fake-providers/router.ts`:** each half needs `isApprovedDemo(env)` as well as its current
   provider and class checks. Keep the expert-only, ownership, locked account and answer-ID checks. The
   router also creates new fake providers when it reads state, so those calls need the same demo state.
5. **Warning on both apps:** add a public, read-only query that returns only `{ demo: boolean }`.
   Both apps, including their sign-in pages, always show **"Demo: use made-up data only"**. If the
   query fails, show a loading or error page instead of the app. Don't use a build setting, because it
   could disagree with the server.
6. **Don't change** `server.ts` security headers, `context.ts` cookies, `site.ts`, `client-ip.ts`, the
   SMTP TLS rule, reset, seed or public erasure.

## Tests to write first

- Production without the ID refuses each fake provider, and both halves of the fake router return
  `NOT_FOUND`. Run the current tests unchanged as well.
- An empty, malformed, uppercase or wrong ID doesn't turn on demo mode. Changing any one of the 4
  values also stops startup.
- Development or test mode with an ID stops startup. So does each real or unknown provider, an API key,
  a custom endpoint, an HTTP address or using the same address for both sites.
- With the correct ID, only the built-in fakes work. Custom, wrapped and late-created fakes fail.
- With the correct ID, cookies are still `Secure`, HSTS stays on, `x-aptura-app` is ignored, and a
  missing or wrong edge header gives no site. A wrong origin, role or owner is still refused.
- Reset and seed still refuse to run, and erasure still refuses.
- Both apps show the warning on every page, including sign-in, and fail closed if the query fails.
- The release script and the app calculate the same ID from one shared test example.

## Questions for the reviewer

1. Is tying the ID to the deployment enough, even though it isn't a secret?
2. Should practice quizzes use the same helper? If so, their owner needs separate tests.
3. Should the fake providers' demo state be one object that's passed along, instead of async state?
