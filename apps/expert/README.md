# Aptura Expert portal

Run `pnpm --filter @aptura/expert dev` with the API running on port 4000. Open
http://localhost:5173. The proxy sets `x-aptura-app: expert` and forwards the
browser's Origin unchanged. Match the browser origin in `EXPERT_APP_URL`.
`pnpm --filter @aptura/expert test` exercises the real router and checks the files written by a
production build.

## Adding pages

Place the route and its view in the owning folder under `src/strands/`. For
example, add these files in `pipeline/` to open an application detail page.

```ts
// application-details.route.ts
import { definePage } from '../../pages';

export default definePage({ path: '/applications/$id', title: 'Application details' });
```

```tsx
// application-details.page.tsx
import type { PageProps } from '../../pages';

export default function ApplicationDetails({ params }: PageProps) {
  return <p>Application {params.id}</p>;
}
```

Validate parameters before using them as inputs. The router supplies the title,
heading, session guard and page boundary. Replace the matching `.page.tsx` to
take over an existing page. Use `navOrder` on a top-level route to add a menu
item. Adding or replacing a file requires no shared route edits.

An optional sibling `.badge.tsx` can export a component that takes `BadgeProps`
from `pages.ts`. Use an effect to call `report(count)` once you have a value,
and call `report(undefined)` when there is no count to show. For a cached read, pass a key and a callback to
`usePrivateApi().query(key, (rpc, signal) => rpc.…query(input, { signal }))`.
Use `usePrivateApi().rpc` for one-off calls. The session guard cancels private
requests on recheck and clears the cache when the session changes.

The `assessments/notifications.slot.tsx` default export supplies notifications
to the shell. Page owners can render `PageSlot`, passing their route parameters.
The current slots are `onboarding`, `projects` and `profile`. A contributor
adds a matching `<name>.slot.tsx` default export in its own folder. For example,
Pipeline can add the CV upload to Talent's profile via `pipeline/profile.slot.tsx`.

## Browser smoke checks

Start the local stack with `pnpm dev:up`, `pnpm db:reset` on the disposable
demo database, then `pnpm dev`. Use the seed accounts in
[the database guide](../../packages/db/README.md).

- Open both ports in one browser profile. Sign in on each with its own account.
  Revisit both tabs and sign out of one. The other should stay signed in.
- Open a protected page while signed out. Sign in and confirm the requested
  page opens. Sign up as a new expert with a made-up email and confirm the
  portal opens. A sign-in with the other site's account should receive the
  same message as a wrong password.
- At 375px and 1440px, open each menu page and an unknown path. Check the page
  title, main heading focus, skip link, current menu item and user menu. At
  375px, open the mobile menu by keyboard and select a page. The heading should
  take focus, and the page should fit without horizontal page scrolling.
- Use the fixture command below to obtain real development fake-provider refs.
  Open both paths as the owning seeded expert. Approve or fail the identity
  check, then sign or decline the contract. On refresh, the saved outcome
  should appear with no write controls. Repeat with fresh refs to verify the
  other outcomes. Sign in as a different expert and open the same paths. Both
  should show that the link is unavailable. The contract should display as
  text with no active HTML.

### Session recovery in both apps

Run these checks in Firefox 114 and current Chromium with DevTools preserving
the network log. Use two tabs on the same app origin. Repeat for the other app.

1. With network throttling enabled, sign in, reload a protected page, and sign
   out. Also create an expert account. Repeat without throttling. The ordinary
   operations should finish without the interrupted-session message.
2. Hold the response to a sign-in POST before its headers reach the browser.
   Keep the writer tab open and check that the second tab keeps private content
   covered while the writer holds its lock. Close the writer before the
   30-second client timeout while the response is held. Verify the POST is
   cancelled and the second tab displays the
   automatic-check estimate. Reload it or restart the browser partway through
   the 150 seconds. Verify the wait resumes from the stored dispatch time,
   no recovery `auth.me` starts early, and no POST is replayed. After the wait,
   verify the second tab shows the account identified by `auth.me` or redirects
   to sign-in. Repeat with the response headers delivered and only the body
   held. Closing the writer after the marker settles should allow an immediate
   session check.
3. While a dispatched marker is waiting, go offline before the automatic
   `auth.me`. Verify that the page stays covered and offers **Try again**.
   Reconnect and use that button. Verify it sends only `auth.me`.
4. In the first tab, pause the second Web Lock request for a sign-in before
   it reaches the lock manager. At that point the first lock must be free
   and the storage marker must end with `:start`. Use a DevTools override
   that defers just that request if needed. In the second tab, reload and
   sign in to a different account. Release the first tab's deferred request
   and verify it sends no POST and that both tabs show the verified account.
5. Close the tab with only a `:start` marker saved. The other tab should check
   immediately. Repeat with a sign-out that has already revoked the session
   but whose reply is still held. The other tab should check and redirect to
   sign-in without a 150-second wait.
6. Block access to site storage, then test separately with Web Locks disabled
   before app startup. Verify the app keeps private content covered and
   explains how to restore access.

### Create provider fixtures on the local demo database

Foundation onboarding has no route that starts the providers yet. This command
uses the API's real adapters with an existing seeded contract for
`jonas.weber@example.com`. It prints the two demo references for browser use.

```sh
pnpm --filter @aptura/api exec tsx --eval '
import { contracts, users } from "@aptura/db";
import { eq } from "drizzle-orm";
import { loadEnvOrExit } from "./src/core/run-process.ts";
import { createDeps } from "./src/deps.ts";

async function main() {
  const env = loadEnvOrExit();
  if (env.NODE_ENV !== "development" || env.IDENTITY_PROVIDER !== "fake" || env.ESIGN_PROVIDER !== "fake") {
    throw new Error("Run only with the development fake providers.");
  }
  const { db, ports } = createDeps("api", env);
  try {
    const [owner] = await db.select({
      contractId: contracts.id, expertId: users.id, name: users.fullName, email: users.email,
    }).from(contracts).innerJoin(users, eq(contracts.expertId, users.id))
      .where(eq(users.email, "jonas.weber@example.com")).limit(1);
    if (!owner) throw new Error("Reset the disposable development database first.");
    const returnUrl = new URL("/onboarding", env.EXPERT_APP_URL).href;
    const identity = await ports.identity.createSession({ expertId: owner.expertId, returnUrl });
    const sign = await ports.esign.createEnvelope({
      contractId: owner.contractId,
      signer: { name: owner.name, email: owner.email },
      html: "<p>Demo services agreement for the browser smoke check.</p>",
      returnUrl,
    });
    process.stdout.write(identity.providerRef + "\n" + sign.providerRef + "\n");
  } finally {
    await db.$client.end();
  }
}
void main();
'
```

Use the printed references in `/fake/identity/<ref>` and `/fake/sign/<ref>`.
