# Browser tests

Run these commands from the repository root.

```sh
pnpm dev:up
pnpm exec playwright install chromium
pnpm test:e2e
```

The runner supports the following arguments. Combine them as needed.

| Argument            | Effect                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------- |
| `e2e/smoke.spec.ts` | Run a specific spec. Repeat with other repo-relative `e2e/**/*.spec.ts` paths to select more files. |
| `--chrome`          | Use installed Chrome.                                                                               |
| `--grep <pattern>`  | Filter by test title using a regular expression.                                                    |
| `--retries <count>` | Set retries from 0 to 99. Defaults to 0.                                                            |
| `--headed`          | Show the browser window.                                                                            |
| `--list`            | List matching tests without starting the stack.                                                     |

The value options also accept `--grep=pattern` and `--retries=1`. Other arguments
are rejected. Run `pnpm test:e2e:unit` for the offline runner tests.
CI uses the Chromium revision from the frozen lockfile and retries once. A test
that passes on retry fails CI as flaky. Failure traces and screenshots stay in
the ignored `e2e/test-results/<run-id>/` directory printed by the runner. CI
uploads that invocation's directory. Use synthetic records and seed credentials
in specs.

Stop `pnpm dev` before running browser tests. The POSIX runner requires ports
4000, 5173 and 5174 and checks that they are free. Both apps use production Vite
builds and their preview proxies. Separate ports would require configurable API
proxy targets and matching API and app origins. The API and worker use fake
providers and synthetic local service settings. Every child process gets the
run's empty AWS configuration and credentials file.

Each run migrates and seeds one database, creates an ElasticMQ queue and a
MinIO bucket, and prints their exact names before creation. A service exit
fails the run and interrupts Playwright so it stops scheduling tests and closes
its browsers. Playwright has 10 minutes for a full run and 30 seconds for `--list`.
Teardown gives it five seconds to stop before forcing its process group, then
stops the services and attempts each resource deletion with a deadline. The
runner removes the temporary directory after Playwright exits and keeps it if
Playwright has to be forced. Press Ctrl-C once to let teardown finish. Press it
again to force-stop the run's groups, print any groups still present and show
where to look for this run's browser profile. Start and cleanup failures name
the failed step. A group ID can still be reused in the brief interval between
checks if the last descendant exits before the runner observes the group is gone.

## After a forced stop

Keep the output that shows the run ID, start time, runner PID, process group IDs,
temporary directory and resource names. After a hard kill or an incomplete
cleanup, check that the runner and every printed process group have stopped
before touching the resources.

- For each printed group ID, list its members with
  `ps -axo pid=,pgid=,lstart=,comm= | awk -v group=GROUP_ID '$2 == group'`.
  Confirm surviving members' start times and commands against the run's start
  time and the printed group label. For a specific PID, use
  `ps -p PID -o pid,pgid,lstart,command`. PIDs and group IDs can be reused.
  If you can verify that a group still belongs to this run, stop that exact
  group with `kill -TERM -- -GROUP_ID`, then use `kill -KILL -- -GROUP_ID` if
  needed and check again. Also check for a Chromium process tied to the run
  if Playwright was killed mid-test. Its browser profile path includes the
  printed temporary directory.
- In the local Postgres server on port 5433, connect to the `postgres`
  maintenance database and run
  `DROP DATABASE IF EXISTS "<exact printed database name>" WITH (FORCE);`.
- In local ElasticMQ on port 9324, delete the queue with the exact printed name
  using the local SQS client or CLI. Confirm the URL is
  `http://localhost:9324/000000000000/<exact printed queue name>`.
- In the local MinIO console, empty and delete the bucket with the exact
  printed name. Remove the printed temporary directory if it still exists.

Use the full names from the run output for every deletion. Integration tests
also use the `aptura_test_` database prefix.

The Mailpit inbox and the worker's fixed `/tmp/aptura-worker-heartbeat` path are
shared. Scope mail checks to the run's unique From address or a unique test
recipient. The current seed inserts file metadata without creating corresponding
objects. The Stage A gate will need the T5b reset hooks for seeded objects
and strand demo data.

## Writing specs

Each strand owns its own `e2e/*.spec.ts` files. Import `test` and `expect` from
`e2e/fixtures.ts` for automatic browser health checks. Use `signIn(page, 'expert')`
or `signIn(page, 'ops')`, and `seededAccount(app, index)` or `accountEmails[app]`
for seed accounts. Register an intentional HTTP failure with
`health.allowResponse(app, path, status)`. For an intentional network failure,
call `health.allowAbort(request, error)` with the exact Playwright request
immediately before triggering the failure and assert its outcome. The health
check also allows Chromium's default favicon probe to get a 404.

The foundation owns the runner, helpers and `e2e/smoke.spec.ts`. The
orchestrator owns `e2e/merged-stage-a.spec.ts` after the strands merge. Smoke
checks the private-page cover with direct `pagehide` and `pageshow` events,
checks for private content throughout real signed-out Back navigation and reports
whether Chromium restored the original document from BFCache.
