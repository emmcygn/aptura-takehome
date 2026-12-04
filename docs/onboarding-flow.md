# Guided onboarding at `/welcome`

A new expert gives the bare minimum, a CV and a few details, in about two minutes. Everything
else (quiz, identity check, bank details, offer, terms) waits on Home under **What you need to
do**.

## The flow

| Step                | What the expert does                                                                                                                                                                                                                          | What we save                                                                                          |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **1. Your CV**      | Uploads a PDF, Word or text file, or pastes the text. The existing upload, check and attach run as on Profile. While the CV is read, **Next: your details** is already open. **Skip for now** moves on, with a note that applying needs a CV. | `expert_profiles.cv_file_id`; the CV reader queues as usual                                           |
| **2. Your details** | Full legal name, headline, main field, country, time zone, hours a week, phone, and how often we may email about new projects. The headline and field fill in from the CV once it's read; **Add all N skills** accepts the suggested skills.  | `experts.saveWelcomeDetails` (one transaction), `profiles.addTerm` for the field, contact preferences |
| **You're set up**   | **Go to Home**. A first expert with nothing started sees **Apply to your first project** in the next actions.                                                                                                                                 | Nothing                                                                                               |

The page sits at `apps/expert/src/strands/pipeline/welcome.page.tsx`, with the steps in
`welcome-steps.tsx`. It still links an outreach invite to the new account, as `/welcome` did
before.

## The rule: one server answer

`onboarding.status` (`apps/api/src/core/pipeline/onboarding-status.ts`) says whether setup is
finished. Finished means:

- **CV:** a checked, not-deleted CV file the expert owns is their current CV (`readApplyProof`).
- **Details:** the apply details are complete (`storedDetailsComplete`: legal name, phone,
  country, time zone, weekly hours, first save recorded), plus a non-blank `headline` and at
  least one `domains` entry.

It returns `{ cv, details, complete, done, nextStep }`. The page resumes at `nextStep`.
**One-click apply** (`applications/quick-apply.ts`) uses the same rule through
`readOnboardingProof`, so an expert who can apply in one click has always finished setup.

Phone is asked for because applying and the contract already need it. No migration: every
column already existed.

## The gate, kept gentle

- Sign-up lands on Home, and Home's hook (`pipeline/home-top.slot.tsx`, placed at the top of
  the Home page) sends an unfinished setup to `/welcome` once the job list has answered, so
  that list stays Home's first request. So does every new visit to Home.
- **I'll finish later** goes to Home and, for the rest of that tab's visit, shows a banner
  instead: **Finish setting up (1 of 2 done)** with a link that resumes at the right step.
- Only Home redirects. Profile, applications, sign-out and direct links always open. If the
  status can't be read, nothing is gated.
- Seeded experts who already have a CV and details never see it. Amara Okafor (draft, nothing
  uploaded) does, which makes her the account to demo it with.

## Demo it

1. Sign up on the expert app with a made-up email. `/welcome` opens at step 1.
2. Upload a short text CV that mentions a field, such as oncology, and choose **Next: your
   details**.
3. Choose **I'll finish later**. Home shows **Finish setting up (1 of 2 done)**. Choose
   **Continue setup**: it opens at step 2.
4. Fill in the details and choose **Save and finish**. **You're set up**, then **Go to Home**:
   the next action is **Apply to your first project**. A reload stays on Home.

## Tests

- API: `apps/api/src/modules/onboarding/status.test.ts`; the shared rule in
  `apps/api/src/modules/applications/quick-apply.test.ts`.
- Expert pages: `apps/expert/src/strands/pipeline/welcome.test.tsx` (step order, resume, skip,
  errors, banner, the Home hook).
- Browser: `e2e/welcome.spec.ts` (sign up to Home; leave half-way and resume at step 2).

## Next steps, not current capability

The stuck board can show identity and signing blockers and send a manual reminder. Automated
chase sequences, identity-expiry reminders, bank-detail reminders and escalation policies are
not built. Welcome and assessment-result email templates exist without senders. Add those only
after the core guided setup and project pipeline are stable.
