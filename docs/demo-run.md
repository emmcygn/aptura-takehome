# Local demo run: from job to assignment

This uses made-up data and real pages. **All 10 steps passed in one fresh run of local commit
`9b751b1`.** The run was on 1 December 2026, from 22:23 to 22:28 GMT. Nobody edited the database or
skipped a step. If you run a newer commit, write down which one and check every step again.

| Step              | Result at `9b751b1`                                                  |
| ----------------- | -------------------------------------------------------------------- |
| 1: job            | Saved and published at £50 per hour, with all 5 steps                |
| 2: account        | New expert signed up                                                 |
| 3: CV and details | Both were still saved after a reload                                 |
| 4: submit         | Application moved to the assessment stage                            |
| 5: quiz           | Revision 2 submitted once and passed; ops showed 100/100             |
| 6: ops Pass       | Status became **Passed**, with a **Send offer** link                 |
| 7: offer          | Sent once and accepted; both apps showed the same terms              |
| 8: identity       | Started and approved on the demo page; onboarding showed it was done |
| 9: MSA            | Pay, hours and start date shown; signed; ops then showed **Ready**   |
| 10: assignment    | Both apps showed the same terms after a reload; status **Staffed**   |

After the last step, the API log had 111 responses, all with status 200. The API and worker logs had
no warnings or errors.

**What this run doesn't prove:**

- It was one normal run on Node 26, in Claude's built-in browser. Claude ran both apps in two tabs of
  that browser. It wasn't on Node 22 or in CI, and there were no automated browser tests.
- Identity and signing used practice providers. No real provider was used.
- The CV was a made-up text file. A script put it in the page's file input instead of using the file
  picker. The page's real **Upload CV** button then uploaded it. CV parsing isn't built.
- **The signed MSA doesn't include the exact text accepted with the offer.** It has the same pay,
  hours and start date, but not the project or required tests. The app saves the accepted text
  separately. This needs a decision before handover.
- Nobody opened the CV or signed PDF. Nobody checked the exact quiz version in the database.
- It didn't test failed steps, retries, two people acting at once, blocked accounts, withdrawal or
  deletion. Reviews and fixes needed before handover are still open. **Don't use real data.**

## Second full run: CV suggestions and ranking

**Commit `c52e1a4` passed the same 10 steps in one run, from 23:36 to 23:41 GMT on 1 December 2026.** It also covered these parts:

- **CV:** the worker read the text CV and made labelled demo suggestions, each with a quote from it.
  The expert accepted the skills, and they were added to their profile.
- **Ranking:** the expert ranked first out of three, with a score of 66.7. **Why?** showed points for
  both accepted skills and the quiz score.
- **Staffing:** ops opened it from the **Projects** page and didn't need to enter an address.
- **Final result:** both apps showed the same assignment after a reload. At 23:41, all 132 API
  responses had status 200. The API and worker logs had no warnings or errors.

After the run, searching everyone found all 13 experts. The expert's signed PDF opened from local
storage, but nobody checked its text. The three seeded PDFs weren't opened in the browser.

**This run has the same limits as the first one:** one normal run on Node 26, in Claude's built-in
browser, with made-up data and practice providers. A script put the CV in the file input again.
It didn't change accounts just before a request. The demo suggestions only match words from our
list, and Claude wasn't called. Hugo and Grace's full journeys weren't run. **This isn't handover
approval.**

## Before you start

- **Apps:** the local demo runner uses `http://localhost:5173` for the expert app and
  `http://localhost:5174` for the ops app. Use the addresses it prints if they're different.
- **Ops:** sign in as `olivia.park@aptura.test`.
- **Password:** the demo runner uses `seedPassword` in `e2e/runtime.ts`. It doesn't use
  `SEED_PASSWORD` from `.env.example`. That setting is only for a database made by `pnpm db:reset`.
  Don't write either value here.
- **Expert:** create a **new** account in step 2. Don't use a seeded expert. They already have
  applications and results, so their journey doesn't prove anything.
- **Quiz answers:** these are in a private local note outside the repo. Don't copy them here.
- **Quiz:** use **Clinical research fundamentals**. It has 2 questions, 45 minutes, a 70% pass mark
  and 2 tries. Results last 365 days. Both answers must be right to pass. **A fail starts a 72-hour
  wait, so you can't try again tonight.**
- **Quiz version:** a job stores the quiz, not its version. Start uses the newest published version.
  Before you start, check that the seeded version 1 is still the newest. Don't publish any quiz
  changes during the run.
- **Project:** use **Financial model evaluation**. It's active and needs 5 people. The seed gives it
  1 active person, so 4 places should be free. Its seeded job has no project test.
- Keep the worker running. Leave waiving off, and don't close the job or pause the project.

## Made-up details

| Field                      | Value                                                  |
| -------------------------- | ------------------------------------------------------ |
| Expert name and legal name | `Dana Demo`                                            |
| Expert email               | `dana.demo.e2e@example.com`                            |
| Expert password            | A new made-up one, 12+ characters. Don't write it here |
| Phone                      | `+442079460123`                                        |
| Country code               | `GB`                                                   |
| Time zone                  | `Europe/London`                                        |
| Hours available each week  | `20`                                                   |
| Expert's hourly rate       | `5000` `GBP` minor units (£50.00)                      |
| Offer                      | £50.00 per hour, `20` hours a week                     |
| Offer start date           | `2027-01-15` (on or after the offer's expiry date)     |

If that email is already in use, add a number before the `@`, such as `dana.demo.e2e2@example.com`.

**CV:** the app accepts plain text, so you don't need to make a PDF. Save this as `dana-demo-cv.txt`:

```text
Dana Demo
Made-up CV for a local test.
Financial modelling and valuation reviewer.
Five years of made-up experience checking models.
Skills: financial modelling, valuation, review.
```

## 1. Create and publish the job (ops)

1. Sign in, open **Jobs** at `/jobs` and choose **New job**.
2. Fill in:

   | Field                              | Value                                                |
   | ---------------------------------- | ---------------------------------------------------- |
   | Title                              | `Demo financial model reviewer`                      |
   | Description                        | `Review made-up valuation models and record errors.` |
   | Project                            | `Financial model evaluation (active)`                |
   | Requirements                       | `Experience reviewing financial models`              |
   | Skills                             | `financial modelling, valuation`                     |
   | Domains                            | `finance`                                            |
   | How is pay shown?                  | `Single rate`                                        |
   | Pay is for                         | `Per hour`                                           |
   | Currency, then the rate            | `GBP`, then `5000`                                   |
   | Upload CV (minutes)                | `5`                                                  |
   | Personal details (minutes)         | `5`                                                  |
   | Identity check, Contract (minutes) | `5`, then `10`                                       |

3. Under **Add a quiz**, choose `Clinical research fundamentals (45 min)` and add it. Add only this
   quiz.
4. Check that the steps are CV, personal details, quiz, identity check and contract. The editor adds
   every step except the quiz. It can't add a project test.
5. Choose **Create job**. Fix anything under **Before you publish**, then choose **Publish job**.

**Proof:**

- **Ops:** the job says **Published**, and `jobs.opsGet` has the right project, quiz and steps.
- **Expert:** after step 2, the new expert can open it from `/opportunities` and see £50.00 per hour.

**If it stops:** check `/jobs/$jobId`, `jobs.opsOptions`, `jobs.create` and `jobs.publish`.

## 2. Create the expert account (expert)

Use the expert app in a separate browser profile. Choose **Create account**, then enter the name,
email and new password above. You should be signed in to the expert app.

**Proof:**

- **Expert:** `/opportunities` opens, and `auth.me` returns this account.
- **Ops:** there's no application yet, so this expert isn't on `/applicants`.

**If it stops:** check `auth.signUp` and the expert session.

## 3. Start the application and add the CV and details (expert)

1. Open **Opportunities**, then **Demo financial model reviewer**. Choose **Start application**.
2. In **Your CV**, choose `dana-demo-cv.txt`, then **Upload CV**. Wait until it's saved.
3. Enter the personal details above and choose **Save details**. Use `Dana Demo` as the legal name,
   so it matches the name you'll sign with.
4. Reload once. Check that the CV and details are still saved.

**Proof:**

- **Expert:** the application page shows the saved CV and details. `applications.get` shows a draft.
- **Ops:** there's nothing to do yet. Ops checks the CV in step 6.

**If it stops:** check the upload message, then `experts.attachCv`, `experts.saveMyDetails` and
`applications.get`.

## 4. Submit the application (expert)

Check the job, pay, CV and details, then choose **Submit application** once. Read any message before
trying again. If it isn't clear whether it worked, check the application's status first.

**Proof:**

- **Expert:** the application is in assessment and shows **Open assessment**.
- **Ops:** Dana Demo is on `/applicants`, and `applications.opsList` returns the application.

**If it stops:** check `applications.submit`, `applications.get` and the worker. Don't submit from a
second tab.

## 5. Take and pass the quiz (expert)

1. Choose **Open assessment**. Check the quiz title, 45-minute limit and number of tries, then choose
   **Start quiz**.
2. Answer both questions using the private note. Wait until each answer says **Saved**.
3. Choose **Review answers**. **Check both answers**, then choose **Submit revision N** once. Use the
   number on the button.
4. If it isn't clear whether it was handed in, don't assume it failed. Check the result page first.
   **A page that says the quiz is open doesn't mean an earlier Submit was stopped.** Late Submit
   didn't hold up this local run. It still blocks handover, and nobody has accepted that risk.
5. Open the result. Wait for it to pass and for the application to finish updating.

**Proof:**

- **Expert:** `assessments.delivery.getResult` shows `passed`, and its application state is `current`.
- **Ops:** the review page shows that the quiz step passed.
- **Exact version:** with a read-only check, confirm the attempt's `assessment_version_id` is the
  quiz's version 1. Don't put answers or private details in a screenshot or log.

**If it stops:** check `assessments.delivery.getStart`, `start`, `saveAnswers`, `submit` and
`getResult`. If it's marked but still updating, check the worker's `pipeline.reconcile_attempt` job.

## 6. Pass the application (ops)

1. Open **Applicants** at `/applicants`, then Dana Demo's application.
2. Check the passed quiz step, submitted CV and current details.
3. Choose **Pass** once. If it's off because the result is updating, wait and reload.

**Proof:**

- **Ops:** `/applicants/$applicationId` shows that it passed, and so does `applications.opsGet`.
- **Expert:** after a reload, the application shows its new status. **NOT CHECKED:** this page wasn't
  opened between Pass and the offer.

**If it stops:** check `applications.opsGet` and `applications.pass`.

## 7. Send and accept the offer (ops, then expert)

1. In ops, choose **Send offer** on the passed application. Enter these values:

   | Offer field    | Value                              |
   | -------------- | ---------------------------------- |
   | Rate           | `5000` `GBP` minor units, per hour |
   | Hours per week | `20`                               |
   | Start date     | `2026-12-07`                       |
   | Expires in     | `7` days                           |
   | Message        | `Made-up offer for the local run.` |

2. Choose **Review offer**, check everything, then choose **Send offer** once. Each application can
   have only one offer. You can't change, withdraw or replace it. If it isn't clear whether it was
   sent, check before trying again.
3. As the expert, open **Onboarding** at `/onboarding`. Read all the terms, tick the box and choose
   **Accept offer**. This answer is final.

An agreement can't be used after its start date, so keep the date in the future.

**Proof:**

- **Ops:** the page says **Offer sent**. **NOT CHECKED:** whether ops shows that it was accepted.
- **Expert:** Onboarding says **You accepted this offer**, with the same pay, hours and start date.
  The identity step opens.

**If it stops:** check `onboarding.sendOffer`, `myOffers` and `respondToOffer`.

## 8. Complete the identity check (expert)

This uses a practice identity provider. Don't use real documents.

1. On **Onboarding**, choose **Start identity check**. If it's already starting, choose **Continue
   identity check**.
2. On the demo page, choose **Approve identity check**. Use the link back to onboarding. If its status
   hasn't changed, choose **Check again**.

**Proof:**

- **Expert:** Identity check shows it's complete, and `onboarding.myProof` shows its current status.
- **Ops:** use `onboarding.expertProof`. The ops onboarding page is still a placeholder.

**If it stops:** check `onboarding.startIdentity`, `refreshIdentity` and `myProof`.

## 9. Read and sign the MSA (expert)

This uses a practice signing provider.

1. Under **Agreement**, choose **Review and sign**. Read the demo MSA and check that its pay,
   hours and start date match step 7. It won't show the project or required tests.
2. In **Your name**, type the name exactly as shown. Choose **Sign demo contract**.
3. Use the link back to onboarding. If its status hasn't changed, choose **Check again**.

**Proof:**

- **Expert:** Agreement shows it's signed. `onboarding.myProof` shows its current status.
- **Ops:** the application review shows **Ready**, and the identity and contract steps show
  **Passed**. The app does this itself. No one has to change the status.

**If it stops:** check `onboarding.startContract`, `refreshContract`, `myProof` and the worker.

## 10. Assign the expert (ops)

1. Open `/projects/$projectId/staffing`, using the ID for **Financial model evaluation**. **The ops
   Projects page doesn't link here yet**, so you need to enter the address yourself. In this run, the
   ID came from the project's option in the job form's **Project** list. It changes with each new
   database.
2. Under **Ready people**, choose **Review** for Dana Demo. Check the terms they agreed to.
3. Choose **Assign Dana Demo** once. If it isn't clear whether it worked, choose **Check again**.
   Don't assign them again.

**Proof:** reload both apps.

- **Ops:** **Current assignments** lists Dana Demo with the same pay, hours and start date. The
  application says **Staffed**.
- **Expert:** **Projects** at `/projects` shows the same project and terms. The application says **On
  a project**, with 5 of 5 steps done.

Keiko Tanaka's seeded assignment says its terms weren't saved. That's older made-up data, not part of
this run. Never add an assignment directly to the database.

## Resetting the demo

Use `pnpm demo:reset` to rerun part of this guide without wiping the database. It prints its plan
and saves nothing until you add `--yes`. It runs in one transaction, refuses production and any
database that isn't on this machine, and leaves `pnpm dev` running.

| To rerun                         | Command                                                               |
| -------------------------------- | --------------------------------------------------------------------- |
| The last step for one expert     | `pnpm demo:reset --email hugo.almeida@example.com --back 1 --yes`     |
| From a named step                | `pnpm demo:reset --email hugo.almeida@example.com --to offered --yes` |
| Steps 3 to 10 for the new expert | `pnpm demo:reset --email dana.demo.e2e@example.com --to start --yes`  |
| Hugo, Grace and the seeded story | `pnpm demo:reset --all-demo --yes`                                    |
| The same, and remove new people  | `pnpm demo:reset --all-demo --include-new --yes`                      |
| Any of these on the hosted demo  | `node demo-reset.js --all-demo` as a one-off ECS task (see below)     |

Stages, earliest first: `start` (signed up, no application), `draft`, `in_assessment` (submitted),
`assessed` (quiz started or handed in), `passed`, `offered`, `onboarding` (offer accepted),
`identity` (identity check done), `ready` (MSA signed), `staffed`. Add
`--job "<job ID or exact title>"` when the expert has more than one application.

What each step back removes:

| Back from       | Removes                                                                               |
| --------------- | ------------------------------------------------------------------------------------- |
| `staffed`       | The assignment and its saved terms. The consent it used is active again.              |
| `ready`         | The contract, its signed-PDF record, provider work and practice-signing state.        |
| `identity`      | Identity checks started after the offer was accepted, and their provider work.        |
| `onboarding`    | The consent and accepted offer text. The offer is unanswered again.                   |
| `offered`       | The offer.                                                                            |
| `passed`        | The pass decision.                                                                    |
| `assessed`      | Quiz attempts, marks, start receipts and quiz results. The quiz step opens again.     |
| `in_assessment` | The submission. The application is a draft again.                                     |
| `draft`         | The application. With no other application left, the CV, CV readings and details too. |
| `declined`      | An offer decline (back to `offered`), or a decline after the quiz.                    |

Every step also removes the events that drove that stage, their in-app notifications and their
unfinished queued jobs. **These stay, and the output says so:** sent email records (an email can't
be unsent), CV and signed PDF bytes in storage, and the project's staffing counter. A seeded quiz
attempt that was answered during the demo keeps its answers. `--all-demo` also keeps new quizzes,
projects, ops accounts and sign-in history; `pnpm db:reset` removes those.

**Hosted demo:** https://app.apturademo.emmanuelcuyugan.com (experts) and
https://ops.apturademo.emmanuelcuyugan.com (ops). The single-server stack below
(`aptura-demo-app`) is torn down, so `live.sh reset` no longer has a target. On the hosted
stack, run the API image's `node demo-reset.js` as a one-off ECS task (not yet tried there),
the way `docs/deploy-production.md` runs `demo-seed.js`. The old instructions stay for reference.

**On the old single-server AWS demo:** `live.sh reset` runs the same command on the server through SSM, with the
running app's image, sent through AWS-RunShellScript like `seed --reset`. It needs an image built
after this command was added (`live.sh images`, then `release`). Unlike `seed --reset`, it keeps
the database. A dry run needs no phrase. With `--yes`, add `--confirm "reset aptura-demo-app"`:

```sh
infra/demo/scripts/live.sh reset --region us-east-1 -- --email hugo.almeida@example.com --back 1
infra/demo/scripts/live.sh reset --region us-east-1 --confirm "reset aptura-demo-app" -- --all-demo --yes
```

## Record the run

For each step, write down the commit, time, page address, what both roles saw, and whether it passed.
Use made-up data only. If a step fails, stop and write down its exact page message and request ID.
Don't save passwords, cookies, quiz answers, CV contents or private logs. Delete the private answer
note after the run.

**A successful run doesn't mean the app is ready to hand over.** The limits are near the top of this
guide.

## Third run: seeded Hugo through the new onboarding page (2 Dec, about 00:12–00:14, `e79900d`)

Checked in the built-in browser with the local demo's own temporary data.

| Step                       | Result                                                                                                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Accept Hugo's seeded offer | Saved. The identity step appeared straight away, with no reload.                                                                                                |
| Identity check (practice)  | Approved. Onboarding showed it done, valid for two years.                                                                                                       |
| Decline confirmation       | Opened outside `#root` with Cancel focused. With the page cover on, its outer element had `display: none` and no boxes. Escape closed it, and nothing was sent. |
| Sign the MSA (practice)    | Signed. The MSA showed Hugo's name, country, date and the offer's pay, hours and start date.                                                                    |
| Ops staffing               | Hugo was Ready and ranked first. Assigned once. The saved terms matched the offer.                                                                              |
| Logs                       | 65 API replies, all 200. No warnings or errors from the API or worker.                                                                                          |

Not checked in this run: the full new-expert journey (run 2 covers it on `c52e1a4`), opening the signed PDF, Grace's journey, or Back after the page cover. Seeded experts score 0 on skills and fields for the Oncology project, and Jonas's seeded assignment has no saved terms. Both make the demo look weaker and are on the polish list.

## Fourth run: seeded Grace and the reviewer fixes (2 Dec, about 00:54–00:57, `8a654b9`)

Checked in the built-in browser with the local demo's own temporary data.

| Step                                        | Result                                                                                                     |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Accept Grace's seeded offer (JPY, per task) | Saved. The identity step appeared straight away.                                                           |
| Fail identity check                         | Asked first: "Fail this identity check?", with Cancel focused. Escape closed it, and nothing was sent.     |
| Approve identity, sign the MSA              | Both done. Onboarding showed **View signed PDF**.                                                          |
| Ops ranking for Financial model evaluation  | Seeded skills now count. Grace scored 83.3 (skills 44.4/44.4, fields 22.2/22.2), Ines 75.0 and Jonas 16.7. |
| Assign Grace                                | Saved once: "The assignment is saved."                                                                     |
| Logs                                        | 63 API replies, all 200. No warnings or errors from the API or worker.                                     |

Seeded assignments for Jonas and Keiko still show "The terms for this assignment were not saved". The seed has no accepted offer text for them, and we won't invent it.

## Fifth run: full journey on the restyled app (2 Dec, about 01:44–01:48 UTC, `d82e1d1`)

A new expert went through every step in the built-in browser, using the local demo's own temporary data.

| Step                                 | Result                                                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Ops creates and publishes the job    | Published, with steps CV, details, quiz, identity and contract.                                                    |
| New expert signs up and sees the job | The job is on Opportunities.                                                                                       |
| CV (plain text) and details          | Both saved, 2 of 5 steps done.                                                                                     |
| Submit, then the quiz                | Assessment stage. The quiz passed 100/100, and the result page said "Next step: the Aptura team".                  |
| Ops review and Pass                  | "Status: In assessment" and "Pass is final…", then "Status: Passed" and a Send offer link.                         |
| Send offer                           | The form allows start dates on or after 2026-12-09, the offer's expiry date. Sent with a start date of 2027-01-15. |
| Accept, identity, sign               | All done. Onboarding showed View signed PDF.                                                                       |
| Ready and assign                     | Dana was under Ready people and in the ranking. Assigned once, with the same pay, hours and start date.            |
| Logs                                 | 109 API replies, all 200. No warnings or errors from the API or worker.                                            |

Not covered in this run: CV suggestions (run 2 covers them), opening the signed PDF, and phone widths. At about 650 px, the Applicants table squeezed the job title to one letter per line. `ee82cc2` adds a minimum width with scrolling, but it wasn't built into this run.

## Sixth run: focused checks after the polish merges (2 Dec, about 02:25 local, `bd60392`)

| Check                            | Result                                                                                                                  |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Practice identity page           | Restyled, with a "DEMO" notice, a black Approve button and a quiet Fail button. Approving works.                        |
| Applicants at about 650 px       | Names and job titles read normally, and the extra columns scroll inside the frame.                                      |
| Ops search for `clinical trials` | 4 experts, labelled "Skill: Clinical trials, added by the expert, not checked by Aptura".                               |
| Expert Profile                   | CV suggestions and "Your skills and fields" load. The expert's own list still shows lowercase terms (sent to Strand 2). |

## Seventh run: hour-4 full journey with talent (2 Dec, 03:34–03:38 local, `79d743f`)

The whole journey in the built-in browser, including CV suggestions, which run 5 skipped.

| Step                                                       | Result                                                                                                                                                     |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ops creates and publishes the job                          | Published.                                                                                                                                                 |
| New expert signs up, uploads the text CV and saves details | 2 of 5 steps done.                                                                                                                                         |
| Profile → demo suggestions                                 | Labelled "only match words from our list". Each one quotes the CV. Accepted, they show as "Financial modelling" and "Valuation".                           |
| Submit, then the quiz                                      | Revision 2 saved, passed 100/100.                                                                                                                          |
| Ops Pass, then send an offer (start date 2027-01-15)       | "Status: Passed", then "Offer sent".                                                                                                                       |
| Accept, identity, sign                                     | Done. **View signed PDF** opened a valid PDF (15.7 KB) from a 60-second link.                                                                              |
| Ranking                                                    | Dana ranked first at 66.7: skills 44.4/44.4 ("Exact match"), and "Assessment: Clinical research fundamentals, 100 out of 100 (passed)". The points add up. |
| Assign                                                     | "The assignment is saved."                                                                                                                                 |
| Logs                                                       | 121 API replies, all 200. No warnings or errors from the API or worker.                                                                                    |

Small note: the demo suggestions list shows terms in lowercase ("financial modelling") before they're accepted.
