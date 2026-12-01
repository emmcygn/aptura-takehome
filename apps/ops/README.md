# Aptura Operations

Run `pnpm --filter @aptura/ops dev` with the API running on port 4000. Open
http://localhost:5174. The proxy sets `x-aptura-app: ops` and forwards the
browser's Origin unchanged. Match the browser origin in `OPS_APP_URL`.
`pnpm --filter @aptura/ops test` exercises the real router and checks the files written by a
production build.

## Production build

Run `pnpm --filter @aptura/ops run build` and publish the resulting
`apps/ops/dist` only after it succeeds. CI's root `pnpm build` runs the same
package script. It audits the written files after all Vite build hooks finish.
Direct Vite builds are for development and skip the final release audit.

## Adding pages

Place the route and its view in the owning folder under `src/strands/`. For
example, add these files in `pipeline/` to open a job detail page.

```ts
// job-details.route.ts
import { definePage } from '../../pages';

export default definePage({ path: '/jobs/$id', title: 'Job details' });
```

```tsx
// job-details.page.tsx
import type { PageProps } from '../../pages';

export default function JobDetails({ params }: PageProps) {
  return <p>Job {params.id}</p>;
}
```

Validate parameters before using them as inputs. The router supplies the title,
heading, session guard and page boundary. Replace the matching `.page.tsx` to take
over an existing page. Use `navOrder` on a top-level route to add a menu item.
Adding or replacing a file requires no shared route edits.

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
The current slots are `applicants`, `projects` and `experts`. A contributor
adds a matching `<name>.slot.tsx` default export in its own folder. For example,
Talent can add ranking to Pipeline's projects via `talent/projects.slot.tsx`.

For candidate ranking, Talent adds `talent/staffing-ranking.slot.tsx`. Pipeline owns the staffing route and renders the slot with the project ID.

## Browser smoke checks

Follow [the two-app browser checklist](../expert/README.md#browser-smoke-checks).
Operations users sign in with the seeded operations credentials. The operations
site has no sign-up form.
