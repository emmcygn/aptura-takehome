# Known issues: assigning one expert

**This version is only for a local run with made-up data.** It isn't approved for merge, handover or real data. The action hasn't been reviewed. The checker fix (`452b62d`) and event (`84dcc22`) also need review. All results are from Node 26.13.0. The repo pins 22.22.2, so nothing here is proved on Node 22.

## What works

Ops can list ready experts, preview one, assign them and see the saved assignments. Experts can see their own. `assignment-action.test.ts` tests this through the real HTTP routes, with a temporary database. The rows before assignment are fixtures, so it doesn't prove the full journey.

The action reads every fact again after its locks, then checks them at one exact time. It also checks consent again, because an expert can withdraw it while their application is still `ready`.

## Before handover or real data

1. **Races:** run every race in the plan in both orders, and check what each one waits for. Include withdrawing or agreeing again, offer and term changes, the last place, weekly hours, and two ops users. Today's tests only send two requests together. They check for a safe result in two cases: the same request twice, and assigning against withdrawing.
2. **Retries:** test a real `40P01`, a forced `40001`, three failures in a row, deadlines, lost connections, and a reply lost after commit. The action uses the shared `retryableTransaction`, but these cases aren't tested for it.
3. **Rollback:** only a failure on the last event is tested. Test a failure after every row, event and job, and at the last deadline check.
4. **Migration:** add the missing guards listed in the plan. Then check every trigger, key, role and wait against the final migration. The database doesn't limit a project's headcount or an expert's hours, or check the full `ready` rules. The action does, but **other writers and direct SQL can get around it.**
5. **Other writers:** check every final writer's lock order, including offers, consent, proof, jobs, project settings, accounts and pool status, test results, sweeps and the seed. The consent routes lock the expert first in this base. Check the final offers code again.
6. **Future dates:** future identity, signing and consent dates still aren't refused. Infinite times, and those outside years 1-9999, are never accepted as exact times. Only identity expiry is tested with real bad rows. Test every other time and start date too.
7. **Reads:** test paging with equal times, 25 and 26 rows, every role and site, erased and inactive people, missing links, old assignments and snapshots. If the last row on a full page has an unusable time, the list gives an error instead of hiding the remaining people.
8. **Rate limit:** 300 tries per ops user every 15 minutes. It isn't tested for this route.
9. **Boundary test:** `boundaries.test.ts` hasn't been run. It needs these three approved writes in `modules/staffing/assignment-action.ts`: `saveAssignment:projectConsents`, `saveAssignment:projectAssignments` and `saveAssignment:projectAssignmentTerms`. It also doesn't list any of the consent writes in `consent.ts`. Check those separately, as this work didn't change them.
10. **Full journey:** run quiz, Pass, offer, identity, signing, assignment and both saved pages with the final combined code.

## Not available yet

- **Project tests:** any required project or job test gives `needs_test` or `result_updating`, even if it was passed. Build the plan's exact test reader before allowing them.
- **Full projects:** these return `project_full`. Going over the limit, confirming, assigning several people, inviting, removing and `unstaffed` aren't available.
- **Notifications:** the three events queue their normal jobs, but nobody is notified.
- **Old service:** the shared staffing `check`, `assign` and `invite` haven't changed. `check` can still wrongly say `needs_consent`, so don't use it to show staffing status.
- **Unknown hours:** these are left out of the weekly total. Don't show them as zero or confirmed.

## Uncertain replies

After a timeout, server error or lost reply, run `preview` again and **never resend automatically**. A repeat can't assign someone twice while the assignment is active. This isn't proved safe after one ends, so keep ending assignments off.

Ops errors don't have the plan's `format` and `path` yet. Until they do, **treat every assign error as uncertain**. Normal refusals aren't affected, because they're successful replies. The unfinished error change (step 5) isn't committed or in use. Its test file, `apps/ops/src/problems.test.ts`, needs that change to pass. Until then, it also makes the ops typecheck fail in this worktree.

With or without that error change, `app.test.tsx` gives the same results on Node 26. In the full file, 68 of 90 tests fail. Without its two account-change tests, 87 pass and 1 fails. Those two tests sometimes time out when run alone, even without the change. Check all of this on Node 22.
