# Aptura Expert portal

Run `pnpm --filter @aptura/expert dev` with the API running on port 4000. Open
http://localhost:5173. The proxy sets `x-aptura-app: expert` and forwards the
browser's Origin unchanged. Match the browser origin in `EXPERT_APP_URL`.
`pnpm --filter @aptura/expert test` exercises the real router and checks the files written by a
production build.

## Production build

Run `pnpm --filter @aptura/expert run build` and publish the resulting
`apps/expert/dist` only after it succeeds. CI's root `pnpm build` runs the same
package script. It audits the written files after all Vite build hooks finish.
Use `vite build` directly for local work and browser tests with unpublished output only.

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
Use `usePrivateApi().rpc` for one-off calls. During a routine check the signed-in
page stays usable. Private requests wait for any pending session verification
before dispatch and reply acceptance. A session change cancels private requests
and clears the cache.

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
  take focus without a heading outline. Tab to a control and check that its
  focus outline is visible. The page should fit without horizontal scrolling.
- Use the fixture command below to obtain real development fake-provider refs.
  Open both paths as the owning seeded expert. Approve or fail the identity
  check, then sign or decline the contract. On refresh, the saved outcome
  should appear with no write controls. Reset the disposable demo database and
  create fresh links to verify the other outcomes. Sign in as a different
  expert and open both links. Each should show that the link is unavailable. The contract should display as
  text with no active HTML. On an open contract, type part of the name, place
  the caret within the text, and refocus the window with `auth.me` throttled.
  While the check is held, confirm the same field stays visible with its text,
  focus and caret intact. Repeat with the answer POST held. The request should
  finish once and show its saved result.
- Submit an answer just before a held `auth.me` and fail that check before the
  answer POST starts. After a successful check, verify the original draft can be
  submitted once. Open a fresh contract in two tabs, sign it in the first tab and
  hold the second tab’s result GET after the answer marker is removed. The
  second tab’s name field should stay in place with the typed text, focus and
  caret. Sign, decline and Enter should send no POST while it refreshes.

### Answer recovery in Expert

Use a fresh fixture for each outcome. In DevTools preserve the network log and
inspect the JSON sent to the identity and contract answer procedures.

1. On an identity link, intercept the answer POST so it reaches neither the
   API nor the provider, then let the browser see a failed request. The next
   request should be a GET to `fakeProviders.identity.status`. While that GET
   is held, reload. When a status check returns `pending`, confirm the page
   shows the original choice and **Try again**. Open the same link in a second
   tab and try again there. Compare the two POST bodies. The UUID and outcome
   should match, and the saved result should replace the retry controls.
2. Repeat with the first POST delayed until after a pending status response.
   Release it before the retry in one run and after it in another. Both
   responses should agree on the saved result. Repeat with the reply lost
   after the API saves the answer. A status GET should show the result without
   a second POST. Reload the finished page and verify the result remains.
3. Open a fresh identity link in two tabs. Delay the second tab’s answer
   storage notices with a DevTools override so its initial choices stay
   visible. Approve in the first tab and wait for the saved result and marker
   removal. Before delivering either storage notice, select Fail in the second
   tab. It should check status and say a different answer was already saved,
   with zero second POSTs. Deliver the notices and confirm the approval remains.
   An unrelated storage key change should leave the choices alone. Repeat
   with the second tab's status GET failing before it can reserve a choice.
   It should show the connection problem and send zero POSTs. Open the link
   as another expert and verify it is unavailable, with no retry. Return to
   the owner to confirm the saved outcome.
4. Repeat the lost-reply check on a decline and compare the two UUIDs.
   For a signature, drop the POST before it reaches the API and verify that
   a reload or another tab asks for the name again with only the signing
   choice available. The hint should show the contract's signer name. Verify
   the previous text is absent, the page explains why the choice is fixed,
   and browser storage contains no signature.
   Submit a wrong name, then correct it using different case and outer
   spaces. The POSTs should use the first UUID. Repeat with the original
   POST reaching the API before and after the retry, and reload again after
   saving to see the result without another POST.
5. Make a pending link unavailable after a lost reply. Expire the identity
   check or void the unsigned contract in the disposable database. Select
   **Check status again** and verify that the unavailable message replaces
   the controls and any name draft. Confirm that a reload still shows the
   unavailable message.
6. Hold `auth.me`, submit a contract answer, then fail session verification
   before the answer POST. Use a DevTools override to reject the next answer
   lock request. Repeat with storage removal failing, and with the first
   storage read failing just after the reservation is written. Restore storage,
   locks and session verification. **Check status again** should clear the
   unused reservation before checking the result and restore both choices.
   Confirm the network log shows zero answer POSTs. If another tab replaced
   the reservation, verify the newer answer choice stays in effect.

7. Hold an answer POST beyond 15 seconds. Confirm **Check status again** and
   the original choice are available, and retry with the same ID. Hold a
   status GET beyond 10 seconds. Confirm the same button keeps keyboard focus,
   announces progress and can be activated again after the time limit. Check
   that Enter during the hold starts no duplicate GET. Return an old reply
   after a successful retry, after opening a different link and after a
   different expert signs in. The old reply should leave the current page
   intact. Repeat with dispatch blocked until after the answer deadline.
   The marker should clear, there should be zero answer POSTs, and both
   choices should be usable again.
8. Make the answer marker write fail with `QuotaExceededError` using a
   DevTools override. Verify the error names the attempted choice, both choices
   stay available, the typed name stays visible, and zero answer POSTs are sent.
   Trigger a status refresh on the same key and confirm a pending result
   leaves the storage message visible.
9. Hold the answer lock and, for a contract, the contract-details GET while
   status returns a saved result. Verify the result appears immediately and
   survives a reload with the marker still present. Confirm a stalled details GET
   leaves the result and shows a short details message, including on a reload
   after the marker has cleared. Let cleanup fail once,
   then restore access and verify the marker eventually clears. Repeat for all
   four outcomes. Use a screen reader and press Enter on **Check status again**.
   Verify the result heading takes focus and is announced once. Repeat while
   moving focus to another control before the reply and verify focus stays there
   and the result is still announced once.

### Session recovery in both apps

Run these checks in Firefox 114 and current Chromium with DevTools preserving
the network log. Use two tabs on the same app origin. Repeat for the other app.

1. While signed out, hold `auth.me` and regain focus with a partially typed
   email and password. Repeat on returning to a visible tab, going Back, and
   waiting for the minute poll. The form should stay visible and usable, with
   its focus, text and caret intact. Submit during a held check, switch tabs
   before releasing it, then return. Verify one POST after foreground
   verification. Repeat with a session marker change while away and verify
   zero POSTs. Repeat the regular submission on Expert sign-up.
2. While signed in, throttle `auth.me` and trigger a check by refocusing the
   window, returning to a visible tab, reconnecting and waiting for the minute poll. During
   each held check, verify the same controls stay usable, with focus and any
   draft text intact and no session loading announcement. Fail two checks
   in succession and verify one polite **Connection problem** message appears
   without shifting the page or moving focus. Restore connectivity with the
   same tab visible and focused. Verify the immediate successful check clears it.
   Repeat with an offline check still held when the tab goes online. Fail
   the held check and verify exactly one follow-up. If that fails, wait for
   the next normal check trigger. Repeat with the tab hidden when the held
   check fails and verify there is no immediate follow-up.
3. Navigate away and go Back to a page restored from the Back cache. Verify
   private content is covered until verification finishes. With a check held
   and notifications delayed, change the stored session marker and trigger
   another check. Verify immediate cover. Repeat with an unsettled marker and
   with storage access blocked. When `auth.me` identifies a different account
   or no account, verify the old draft and page are cleared.
4. With network throttling enabled, sign in, reload a protected page, and sign
   out. Also create an expert account. Repeat without throttling. The ordinary
   operations should finish without the interrupted-session message.
5. Hold the response to a sign-in POST before its headers reach the browser.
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
6. While a dispatched marker is waiting, go offline before the automatic
   `auth.me`. Verify that the page stays covered and offers **Try again**.
   Reconnect and use that button. Verify it sends only `auth.me`.
7. In the first tab, pause the second Web Lock request for a sign-in before
   it reaches the lock manager. At that point the first lock must be free
   and the storage marker must end with `:start`. Use a DevTools override
   that defers just that request if needed. In the second tab, reload and
   sign in to a different account. Release the first tab's deferred request
   and verify it sends no POST and that both tabs show the verified account.
8. Close the tab with only a `:start` marker saved. The other tab should check
   immediately. Repeat with a sign-out that has already revoked the session
   but whose reply is still held. The other tab should check and redirect to
   sign-in without a 150-second wait. Now close the tab after it saves
   `:signing-out` and before it sends the POST. In the other tab, select
   **Finish signing out**. Before clicking it, focus it and trigger a check
   that still finds an active session. Verify focus stays on the same button
   and the status region announces the check. Hold or fail a recovery response
   once and verify the cover stays up and a retry is available. Release the
   next attempt and verify `auth.me` returns null before sign-in appears.
9. Hold an ordinary `auth.me` in one tab and select **Sign out** in another.
   Release the check within 30 seconds and verify the writer signs out. With
   the first tab's notifications delayed, its rendered content should be
   covered as soon as it receives the change message. In one tab, start signing
   out while its own passive check is held. Repeat with a 503 and with the
   check timing out. The page should stay covered and send one sign-out POST
   after the lock check. Change the session marker while the check is held
   and verify that the stale sign-out sends zero POSTs.
10. Block access to site storage, then test separately with Web Locks disabled
    before app startup. Verify the app keeps private content covered and
    explains how to restore access.

### Create provider fixtures on the local demo database

Run the command from the repository root with the API development settings
and `DATABASE_URL` pointing to the disposable, freshly seeded demo database.
It creates a live identity check and a separate draft contract, then links and
sends the contract using the API’s fake providers. Each provider operation gets
a fresh UUID. Open the two full URLs it prints as `jonas.weber@example.com`.
Use a freshly reset demo database to get new links for a second pass or after a
failed setup.

```sh
pnpm --filter @aptura/api exec tsx --eval '
import {
  contracts,
  contractTemplates,
  contractTemplateVersions,
  expertProfiles,
  identityVerifications,
  newId,
  users,
  lockExpertsForPersonalData,
  type Tx,
} from "@aptura/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { ownsLiveFakeState } from "./src/core/fake-providers/store.ts";
import { loadEnvOrExit } from "./src/core/run-process.ts";
import { retryableTransaction } from "./src/core/transaction.ts";
import { createDeps } from "./src/deps.ts";

const email = "jonas.weber@example.com";
const opsEmail = "olivia.park@aptura.test";
const terms = "Demo services agreement for the browser smoke check.";

async function lockOwner(tx: Tx, id: string, opsId?: string) {
  await lockExpertsForPersonalData(tx, [id], [], opsId ? [opsId] : []);
  const [owner] = await tx
    .select({ name: users.fullName })
    .from(users)
    .where(and(eq(users.id, id), eq(users.email, email), eq(users.status, "active")));
  if (!owner) throw new Error("The demo expert must be active.");
  return owner;
}

async function lockProfile(tx: Tx, id: string) {
  const [profile] = await tx
    .select({ id: expertProfiles.userId })
    .from(expertProfiles)
    .where(eq(expertProfiles.userId, id))
    .for("key share");
  if (!profile) throw new Error("Seed the disposable development database first.");
}

async function main() {
  const env = loadEnvOrExit();
  if (
    env.NODE_ENV !== "development" ||
    env.IDENTITY_PROVIDER !== "fake" ||
    env.ESIGN_PROVIDER !== "fake"
  ) {
    throw new Error("Run only with the development fake identity and e-sign providers.");
  }
  const { db, ports } = createDeps("api", env);
  try {
    const [expert] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.email, email), eq(users.role, "expert"), eq(users.status, "active")));
    const [ops] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.email, opsEmail), eq(users.role, "ops"), eq(users.status, "active")));
    if (!expert || !ops) throw new Error("Seed the disposable development database first.");
    const expertId = expert.id;
    const [contractId, templateId, templateVersionId] = [newId(), newId(), newId()];
    const staged = await retryableTransaction(db, async (tx) => {
      const owner = await lockOwner(tx, expertId, ops.id);
      const [author] = await tx
        .select({ id: users.id })
        .from(users)
        .where(
          and(
            eq(users.id, ops.id),
            eq(users.email, opsEmail),
            eq(users.role, "ops"),
            eq(users.status, "active"),
          ),
        );
      if (!author) throw new Error("The demo template author must be active.");
      await lockProfile(tx, expertId);
      const [pending] = await tx
        .select({ id: identityVerifications.id })
        .from(identityVerifications)
        .where(
          and(
            eq(identityVerifications.expertId, expertId),
            eq(identityVerifications.status, "pending"),
          ),
        );
      if (pending) throw new Error("Use a freshly seeded disposable database for new links.");
      await tx.insert(contractTemplates).values({
        id: templateId,
        key: "fake_provider_smoke",
        name: "Demo services agreement",
        createdBy: author.id,
      });
      await tx.insert(contractTemplateVersions).values({
        id: templateVersionId,
        templateId,
        version: 1,
        body: terms,
        publishedAt: sql`clock_timestamp()`,
        createdBy: author.id,
      });
      await tx
        .insert(contracts)
        .values({ id: contractId, expertId, templateId, templateVersionId });
      return owner;
    });

    // The envelope store finds the owner through a committed contract.
    const returnUrl = new URL("/onboarding", env.EXPERT_APP_URL).href;
    const identity = await ports.identity.createSession({
      operationId: newId(),
      expertId,
      returnUrl,
    });
    const sign = await ports.esign.createEnvelope({
      operationId: newId(),
      contractId,
      signer: { name: staged.name, email },
      html: "<p>" + terms + "</p>",
      returnUrl,
    });
    await retryableTransaction(db, async (tx) => {
      const owner = await lockOwner(tx, expertId);
      if (owner.name !== staged.name) throw new Error("The demo signer changed during setup.");
      await lockProfile(tx, expertId);
      const [sent] = await tx
        .update(contracts)
        .set({
          status: "sent",
          esignProvider: "fake",
          esignReference: sign.providerRef,
          sentAt: sql`clock_timestamp()`,
        })
        .where(
          and(
            eq(contracts.id, contractId),
            eq(contracts.expertId, expertId),
            eq(contracts.status, "draft"),
            isNull(contracts.esignReference),
          ),
        )
        .returning({ id: contracts.id });
      if (!sent) throw new Error("The draft contract changed during setup.");
      await tx.insert(identityVerifications).values({
        expertId,
        provider: "fake",
        providerReference: identity.providerRef,
        expiresAt: sql`clock_timestamp() + make_interval(days => 1)`,
      });
    });

    if (
      !(await ownsLiveFakeState(db, identity.providerRef, expertId, "identity")) ||
      !(await ownsLiveFakeState(db, sign.providerRef, expertId, "esign"))
    ) {
      throw new Error("The demo provider links are unavailable.");
    }
    process.stdout.write(identity.url + "\n" + sign.signUrl + "\n");
  } finally {
    await db.$client.end();
  }
}

void main().catch(() => {
  console.error(
    "Could not create demo links. Check the development settings and use a freshly seeded disposable database.",
  );
  process.exitCode = 1;
});
'
```
