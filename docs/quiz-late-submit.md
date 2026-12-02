# Quiz Late Submit and S2

Two known limits in quiz hand-in. Both start the same way: the expert presses **Submit**, and the
reply never comes back clearly (timeout, lost connection, 5xx). The request may still reach the
server later and hand the quiz in.

- **Late Submit** is the server side: can that late request hand in answers the expert has since
  changed? The rule is that it can't, and this is now proved under real races.
- **S2** is the page side: a page opened _after_ the unclear Submit (reload, new tab, signing in
  again, another device) doesn't know about it. It shows an editable attempt with no warning. This
  is designed below, not built.

## The server rule

Every `saveAnswers` names the revision it was based on and raises the attempt's revision by one,
even with no changes (`changes: {}`). Every `submit` names the revision the expert reviewed. A
Submit hands in only if that is still the current revision. Otherwise it gets `stale` (a newer
save exists) or `closed` (the attempt already ended). So **one successful save, even an empty one,
stops every older Submit**. A save that is refused, or whose reply is unclear, settles nothing.

## Late Submit: what is proved

`apps/api/src/modules/assessments/quiz-delivery.test.ts` runs these against real Postgres over
HTTP. Racing calls use `lockRace`, which checks that the second call really waited for the first.

Added in this round, under "Late Submit: saves that do or do not settle an earlier Submit":

| Case                                                                                         | Result                                                                                                                                        |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Two saves from the same revision, both orders: empty + empty, empty + edited, edited + empty | The first wins (revision 2). The second gets `stale` and writes nothing. A late Submit of revision 1 gets `stale`. Submit of 2 hands in once. |
| Empty save while access is blocked                                                           | `access_ended`, writes nothing. After access returns, a Submit of revision 1 still hands in.                                                  |
| Empty save from a signed-out tab, or from another expert's account                           | Refused, writes nothing. The owner's Submit of revision 1 still hands in.                                                                     |
| A real save worked, then another device sent an empty save; the real save is repeated        | `stale`, but the answers shown are the repeated save's answers. `stale` doesn't mean lost.                                                    |
| Exact repeat of a save after the cutoff                                                      | `saved`. A fresh read then shows the attempt closed, and a late Submit gets `closed`. Marked once.                                            |

Already proved before this round, under "a Submit that arrives late": an empty save that finishes
first makes the Submit `stale`; an empty save that waits for a Submit gets `closed`; a held Submit
can't hand in an older revision after a newer save; it never touches a newer attempt; it follows
the revision after access is lost and returns; sign-out before and after the session check; and a
Submit whose database `COMMIT` reply is lost.

**Still not tested:** an empty save whose `COMMIT` reply is lost, and a late Start (quiz API issue
N1, which can use the last try). **Still a decision for a person:** whether the remaining page-side
risk (S2) is accepted for the demo. Nothing here accepts it.

## S2: a new page after an unclear Submit

### What happens today

The page keeps the unclear Submit in memory only (`apps/expert/src/strands/assessments/hand-in.ts`,
one store per sign-in). A reload, a new tab, a new sign-in or another device starts with an empty
store. That page then:

- shows the attempt as open and editable (`attempt.page.tsx`, `Runner` / `RunnerBody`)
- lets Review hand in again with no warning (`review.page.tsx`)
- says on Result that the expert can still answer (`result.page.tsx`)

The answers can't be silently replaced: any save from the new page makes the old Submit `stale`
(proved above). The harm is that the expert is told nothing, so they may think their hand-in
failed, or be surprised that it went through.

### Constraints

- **No browser storage.** Quiz pages keep nothing private in `localStorage` or IndexedDB.
- **Start can't prove an attempt is new.** `start` returns `{ attemptId, start }` with no "created
  now" flag, and a repeated Start request ID returns the same reply. So a page can't tell a fresh
  attempt from one that another tab already submitted.
- **Other devices can't be locked.** Only the server's revision check is certain across devices.

### Design (option B: every freshly loaded open attempt starts locked)

1. **Gate on load.** In `AttemptLoader` (`attempt.page.tsx`), when `getAttempt` returns
   `state: 'open'` and this sign-in's hand-in store has no entry for the attempt, render a
   `ResumeGate` instead of `Runner`. It shows the saved answers read-only and says:
   "If you pressed Submit before this page opened, that hand-in may still go through. Choose
   Continue to stop it and keep working, or Check the result." Buttons: **Continue working**,
   **Check the result**. Autosave is off (`SaveQueue.lock()`) while the gate shows.
2. **Continue sends one empty save.** Add `SaveQueue.sendEmpty(baseRevision)` in `save-queue.ts`.
   Today `pending()` (line 602) returns nothing when nothing changed, so `pump()` can't send `{}`.
   It uses one new `saveId` and repeats that exact ID on a timeout, network error or 5xx.
3. **Settle only on proof.**
   - `saved`, `state: 'open'`, revision above the shown one: every older Submit is now `stale`.
     Read `getAttempt` once more (an exact repeat can say `saved` after the attempt ended) and
     unlock only if that read is open at that revision or later.
   - `stale`: another tab or device saved. Show its answers, stay locked, ask again.
   - `closed`: the earlier hand-in or the cutoff won. Go to Result.
   - `access_ended`, a refusal, a timeout or a 5xx: stay locked. Nothing is settled. Offer Try
     again with the same `saveId`.
4. **Keep N in memory.** Extend `hand-in.ts` from a count to, per attempt, the highest unclear
   revision N plus settled facts. Settle only on a final state or an open revision above N. A late
   `open` reply can't lower N. This also fixes the same-tab case, where Back to the attempt page
   today allows edits while a Submit is unclear.
5. **Review.** On a fresh load, Review shows the same gate. Submit stays off until settled.
6. **Result, Start and My assessments.** For an open attempt, replace "You can still answer" with
   neutral text: "This attempt is open right now. A hand-in sent earlier may still go through."
   (`result.page.tsx`, `start-panel.tsx`, `assessments.page.tsx`). No lock here.
7. **Optional (B+).** A `BroadcastChannel` message from the tab that sends Submit, so other open
   tabs on this device lock at once. It can't reach a frozen tab or another device, so the server
   rule stays the real guard.

**Decision needed first:** option B locks every freshly loaded attempt, including a brand-new one,
which costs every expert one extra click. The alternative is a contract change: `start` returns
`created: true` only for the request that really created the attempt, never for a repeat. That
needs an owner, API tests and review, and the page could trust it only in memory for that sign-in.

### Tests

Page tests (mocked server, in `apps/expert/src/strands/assessments/`):

- a fresh load of an open attempt shows the gate, read-only, with autosave off
- Continue: `saved` at a higher revision, then an open read, unlocks; a `saved` repeat followed by a
  closed read goes to Result
- Continue: `stale` reloads and stays locked; `closed` goes to Result; `access_ended`, refusal,
  timeout and 5xx stay locked, and Try again resends the same `saveId`
- a late Submit reply after Continue can't unlock, end or replace anything newer
- N: two unclear Submits, then `stale` for the lower one, keep the warning until N is settled
- Review gate, and Result, Start and My assessments neutral text
- sign-out and a new sign-in start locked; nothing is written to browser storage

One Playwright spec (`e2e/quiz-late-submit.spec.ts`): hold the Submit with
`page.route('**/assessments.delivery.submit*')`, reload, see the gate, press Continue, then let the
held request through and check that Result says the attempt is still open and the quiz isn't
handed in. Existing page tests that load an open attempt and type at once need a Continue step
first; expect broad but mechanical churn.

### Size

Earlier page review estimated option B+ at 5.5 / 8.5 / 12 hours (best / likely / late) including
tests. Option B alone is likely 5 to 7 hours. Both are estimates from reading the code, not a
build plan.
