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
  ops --> projects[Projects<br/>/projects and project detail routes]
  ops --> stuck[Who is stuck<br/>/onboarding]
  ops --> experts[Experts<br/>/search and expert detail routes]
  ops --> payouts[Payouts<br/>/payouts]
  ops --> more[More]
  more --> sourcing[Sourcing, prospects, duplicates,<br/>sources and outreach]
  more --> pipeline[Jobs, experts in review,<br/>assessments and bring back]
  more --> quality[Quality reviews, rubrics and eval]
  more --> internal[About this demo]
```

Choices worth knowing:

- **Projects is the landing page.** `/`, sign-in without a return path, and the first visible menu
  item all lead to `/projects`. Project detail, pipeline, staffing and matching routes live there.
- **Four daily destinations stay visible.** Projects, Who is stuck, Experts and Payouts are the
  final-build operational flow. Broader sourcing, review and quality tools remain reachable under
  **More**.
- **Existing route ownership is unchanged under More.** Outreach and assessment tabs still use
  their real routes, and offer detail stays with Experts in review.

## Expert portal

```mermaid
graph LR
  expert[Aptura Expert portal]
  expert --> home[Home<br/>/home, /welcome]
  home -.section.-> h1[Setup steps and current work]
  home -.section.-> h2[Eligible jobs and upcoming calls]
  expert --> earnings[Earnings<br/>/earnings and /payments routes]
  expert --> profile[Profile]
  profile -.tab.-> f1[Details: CV, details, terms<br/>/profile]
  profile -.tab.-> f2[Availability<br/>/profile/availability]
  profile -.tab.-> f3[Contact<br/>/profile/contact]
  profile -.tab.-> f4[ID check<br/>/profile/id-check]
  expert --> more[More]
  more --> opps[Opportunities and practice]
  more --> apps[Applications and onboarding]
  more --> projects[Projects and invites]
  more --> assessments[Assessments]
```

Choices worth knowing:

- **Home is the readiness view.** It combines setup steps, eligible jobs, current work and upcoming
  calls. Experts land there after sign-in; `/welcome` is also owned by Home.
- **Earnings replaces Payments in the top level.** `/earnings` is the summary, while existing
  payment and invoice routes remain working and highlight the same menu item.
- **Everything else is under More.** Opportunities (including private practice), applications,
  onboarding, projects and assessments keep their old routes.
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

No ops route moved. The final build changes which destinations are top-level, not their URLs.
