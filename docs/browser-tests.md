# Browser tests

Run these commands from the repository root.

```sh
pnpm dev:up
pnpm exec playwright install chromium
pnpm test:e2e
```

With Chrome already installed, use `pnpm test:e2e --chrome`. Run
`pnpm test:e2e:unit` for the runner unit tests, or `pnpm test:e2e --list` to list specs
without starting the stack. Local runs have zero retries. CI uses the Chromium
revision from the frozen Playwright lockfile and retries once. A test that passes on
retry is reported as flaky and fails CI. Failure traces and screenshots go to the
ignored `e2e/test-results/` directory. Use synthetic records and seed credentials
when writing specs.

Stop `pnpm dev` before running browser tests. The runner requires ports 4000, 5173 and
5174 and refuses to reuse running servers. Both apps use production Vite builds and
their preview proxies. Separate ports would require configurable API proxy targets
in both Vite configurations and matching API and app origins. The API and worker run
under test configuration with fake providers and synthetic local service settings.

Each run migrates and seeds a fresh `aptura_test_*` database and creates its own ElasticMQ
queue and MinIO bucket. Teardown stops the processes before deleting those resources.
The Mailpit inbox and the worker's fixed `/tmp/aptura-worker-heartbeat` path are shared.
Scope any mail checks to the run's unique From address or a unique test recipient.
The current seed inserts file metadata without creating corresponding objects. The
Stage A gate will need the T5b reset hooks for seeded objects and strand demo data.

Each strand owns its own `e2e/*.spec.ts` files. Import `test` and `expect` from
`e2e/fixtures.ts` for the automatic browser health check. Use
`signIn(page, 'expert')` or `signIn(page, 'ops')`, and `seededAccount(app, index)` or
`accountEmails[app]` for the seed accounts. For an intentional failure, register the
exact app, path and status or network error with the `health` fixture and assert the
result in the UI. The built-in exception covers the app cancelling `auth.me` on
visibility loss or document departure, and Chromium’s default favicon probe when
no favicon is configured. Smoke also expects the wrong-app sign-in
401 and the deliberately blocked initial `auth.me`.

The foundation owns the runner, helpers and `e2e/smoke.spec.ts`. The orchestrator owns
`e2e/merged-stage-a.spec.ts` after the strands merge. The smoke test reports whether
Back restored the original Chromium document or loaded a new one, and checks
signed-out privacy in either case.
