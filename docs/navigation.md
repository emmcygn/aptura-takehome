# Navigation

How the two apps' menus are shaped, and why. The menus are data: `apps/ops/src/nav.ts` and
`apps/expert/src/nav.ts`. The sidebar, the tab bars and the tests all read those files.

## Rules

- **Two levels in the sidebar.** A section is either a plain link (when it holds one page) or a
  heading that opens a list of pages. Nothing nests deeper.
- **Siblings get a tab bar.** When one menu item covers a few sibling pages, such as Outreach
  (Campaigns, Sequences, Templates), each of those pages shows a row of tabs under its heading.
  The tabs are links to real routes, so they can be shared, bookmarked and reached with Back.
  Detail pages (one sequence, one job) don't show the tab bar.
- **Every route has one home.** Each route in `strands/*/*.route.ts` is listed under exactly one
  menu item, including detail pages and pages nothing links to yet. Opening any page marks its
  item and opens its group. `nav.test.tsx` in each app fails if a route has no home or two.
- **Name pages for what they do.** The expert landing page shows what needs doing, so it's
  called Home, not Opportunities.
- **Old links keep working.** When a page moves, its old path goes in `REDIRECTS` in `nav.ts`.
  A key can carry a `#hash`, for old links to a section of a page.

## Behaviour

- Groups are disclosures: the heading is a button with `aria-expanded` and `aria-controls`.
  Tab moves between headings and links; Enter or Space opens and closes a group.
- The group holding the current page opens by itself whenever the page changes. A closed group
  shows the total of its items' counts.
- Which groups are open is remembered per app in `localStorage` (`aptura:ops:nav-open`,
  `aptura:expert:nav-open`). If storage is blocked, the menu still works and just forgets.
- Below the `lg` breakpoint the same menu opens as a drawer from the menu button, sharing the
  same open groups.
- Shared code lives in `packages/ui`: `SideNav` and `useNavGroups` (`side-nav.tsx`), `TabNav`
  (`tab-nav.tsx`) and the menu model with `checkNav` (`nav-tree.ts`).

## Ops

```mermaid
graph LR
  ops[Aptura Operations]
  ops --> home[Home: Who is stuck<br/>/onboarding]
  ops --> sourcing[Sourcing]
  sourcing --> s1[Overview<br/>/sourcing]
  sourcing --> s2[Prospects<br/>/prospects, /prospects/:id]
  sourcing --> s3[Duplicates<br/>/sourcing?tab=duplicates]
  sourcing --> s4[Sources and keys<br/>/sources]
  sourcing --> s5[Outreach]
  s5 -.tab.-> s5a[Campaigns<br/>/outreach]
  s5 -.tab.-> s5b[Sequences<br/>/outreach/sequences, /outreach/sequences/:id]
  s5 -.tab.-> s5c[Templates<br/>/outreach/templates]
  ops --> pipeline[Pipeline]
  pipeline --> p1[Jobs<br/>/jobs, /jobs/:id, /jobs/:id/quiz]
  pipeline --> p2[Experts in review<br/>/applicants, /applicants/:id,<br/>/applications/:id/offer]
  pipeline --> p3[Assessments]
  p3 -.tab.-> p3a[Library<br/>/assessments]
  p3 -.tab.-> p3b[Held results<br/>/assessments/held]
  ops --> projects[Projects]
  projects --> j1[Projects<br/>/projects, /projects/:id,<br/>/projects/:id/staffing, /matching/:id]
  projects --> j2[Bring back<br/>/bring-back]
  ops --> experts[Experts: Expert search<br/>/search, /experts, /experts/:id,<br/>/profiles/experts/:id]
  ops --> quality[Quality]
  quality --> q1[Reviews<br/>/quality, /quality/reviews/:id,<br/>/quality/restaff]
  quality --> q2[Rubrics<br/>/quality/rubrics, /quality/rubrics/:id]
  quality --> q3[Eval<br/>/quality/eval]
  ops --> payouts[Payouts<br/>/payouts]
  ops --> internal[Internal tools: About this demo<br/>/about-demo]
```

Choices worth knowing:

- **Home is the stuck board.** There's no ops dashboard yet, and the stuck board is the ops
  to-do list. Ops lands there (`HOME` in `site.ts`): `/` and sign-in go to `/onboarding`,
  unless sign-in has a return path, which wins.
- **Duplicates sits in Sourcing.** It's a tab of the Sourcing overview (`?tab=duplicates`), not a
  route, so its menu link carries the query and is current only when the query matches.
- **Offers live with Experts in review.** There's no list of offers and contracts yet; an offer
  is sent from an application, so `/applications/:id/offer` belongs there.
- **Rubrics, Eval and Held results moved out of Internal tools.** They are part of the quality
  and assessment work, so they sit with it. Internal tools now holds only the demo notes.
- **Unfinished `/experts`** has no link yet but still sits under Experts, so the test stays
  strict.

## Expert portal

```mermaid
graph LR
  expert[Aptura Expert portal]
  expert --> home[Home<br/>/home, /welcome]
  home -.section.-> h1[Next actions]
  home -.section.-> h2[Opportunities: first 3]
  expert --> opps[Opportunities<br/>/opportunities, /opportunities/:id]
  expert --> work[My work]
  work --> w1[Applications<br/>/applications, /applications/:id]
  work --> w2[Onboarding<br/>/onboarding]
  work --> w3[Projects and invites<br/>/projects]
  work --> w4[Assessments<br/>/assessments and every attempt,<br/>result, review and start page]
  expert --> pay[Payments<br/>/payments, /payments/:id]
  expert --> profile[Profile]
  profile -.tab.-> f1[Details: CV, details, terms<br/>/profile]
  profile -.tab.-> f2[Availability<br/>/profile/availability]
  profile -.tab.-> f3[Contact<br/>/profile/contact]
  profile -.tab.-> f4[ID check<br/>/profile/id-check]
```

Choices worth knowing:

- **Home is new; Opportunities is now only for browsing.** The old `/opportunities` page held the
  to-do list and the job list. Home (`/home`) now has **Next actions** (the same to-do cards,
  with a line when there's nothing to do) and **Opportunities** (the first three open projects
  and a link to all of them). Experts land on Home after sign-in. `/opportunities` keeps every
  open project, a page at a time, so old links to it still work.
- **Profile is one menu item with four tabs.** Availability and contact preferences were cards at
  the bottom of `/profile`; each is now its own tab page.
- **The identity check lives only in Profile → ID check.** Onboarding keeps the offer and the
  agreement, plus a one-line link to Profile → ID check. When a job the expert is working towards
  requires the check, and they have no approved check that is still valid, Home → Next actions
  shows a "Verify your identity" card that links there. The API offers `start` (or `continue`)
  only in that case; an approved check reads as `current` and a lapsed one as `expired`.
- **`/welcome`** (where an outreach invite lands) counts as Home.

## Moved routes and redirects

| Old link                       | Now                     | How                                     |
| ------------------------------ | ----------------------- | --------------------------------------- |
| `/` (expert)                   | `/home`                 | `HOME` in `apps/expert/src/site.ts`     |
| `/profile#availability`        | `/profile/availability` | `REDIRECTS` in `apps/expert/src/nav.ts` |
| `/profile#contact-preferences` | `/profile/contact`      | `REDIRECTS` in `apps/expert/src/nav.ts` |

No ops route moved. Menu labels changed only: Sources is now "Sources and keys", Search is
"Expert search", Quality eval is "Eval", and the Assessments tabs are "Library" and
"Held results".
