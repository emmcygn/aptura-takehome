import { expect, signIn, test } from './fixtures.js';

/*
 * Pool search, starting from each app's menu. The seed has too few people for
 * a second page, so `search.db.test.ts` covers changes between pages.
 */

/*
 * The demo terms add every other seeded skill for these experts, so this one
 * is on Hugo's seeded profile but shared by nobody until he adds it.
 */
const HUGO = 'hugo.almeida@example.com';
const NAME = 'Hugo Almeida';
const SKILL = 'good clinical practice';
/** How the expert's own profile shows it. Ops pages still show the stored term. */
const SHOWN = 'Good clinical practice';
const NONE = 'No experts match these filters';

function hasSkillQueryValue(url: string, skill: string): boolean {
  function contains(value: unknown): boolean {
    if (typeof value === 'string') {
      // Text can hold more JSON. If that can't be read, this throws and the test fails.
      return value === skill || (/^\s*[[{"]/.test(value) && contains(JSON.parse(value)));
    }
    if (Array.isArray(value)) return value.some(contains);
    return value !== null && typeof value === 'object' && Object.values(value).some(contains);
  }

  // Decode each value explicitly. URLSearchParams silently repairs invalid escapes.
  const values = new URL(url).search
    .slice(1)
    .split('&')
    .map((pair) => {
      const equals = pair.indexOf('=');
      const key = equals < 0 ? pair : pair.slice(0, equals);
      const value = decodeURIComponent(
        (equals < 0 ? '' : pair.slice(equals + 1)).replace(/\+/g, ' '),
      );
      return decodeURIComponent(key) === 'input' ? (JSON.parse(value) as unknown) : value;
    });
  return values.some(contains);
}

// This changes Hugo's profile, so a second try would start from different data.
test.describe.configure({ retries: 0 });

test('ops can only find a skill while the expert shares it, and can open staffing', async ({
  context,
  page: expert,
}) => {
  const ops = await context.newPage();
  const requests: string[] = [];
  ops.on('request', (request) => requests.push(request.url()));
  await signIn(ops, 'ops');
  await ops.getByRole('link', { name: 'Search', exact: true }).click();
  await expect(ops.getByRole('heading', { name: 'Filters' })).toBeVisible();
  const search = ops.getByRole('button', { name: 'Search', exact: true });
  await ops.getByLabel('Add a skill').fill(SKILL);
  await ops.getByLabel('Add a skill').press('Enter');
  await expect(ops.getByRole('button', { name: `Remove ${SKILL}` })).toBeVisible();

  // It's on Hugo's seeded profile, but Hugo hasn't added it.
  await search.click();
  await expect(ops.getByText(NONE)).toBeVisible();

  await signIn(expert, 'expert', { email: HUGO });
  await expert.getByRole('link', { name: 'Profile', exact: true }).click();
  await expert.getByRole('button', { name: `Add ${SHOWN} as mine` }).click();
  await expect(expert.getByText(`Added ${SHOWN}.`)).toBeVisible();
  // The message comes first, so wait for the profile to load again.
  await expect(expert.getByRole('button', { name: `Remove ${SHOWN}` })).toBeVisible();

  await search.click();
  const result = ops
    .getByRole('listitem')
    .filter({ has: ops.getByRole('link', { name: NAME, exact: true }) });
  await expect(result).toHaveCount(1);
  await expect(result.getByRole('list', { name: `Why ${NAME} matched` })).toContainText(
    'Added by the expert, not checked by Aptura',
  );
  await expect(ops.getByText('1 match found. Everyone has been searched.')).toBeVisible();

  await expect(
    ops.getByText(
      "Staffing status isn't shown here. The project's staffing page lists people whose application for this project is ready.",
      { exact: true },
    ),
  ).toHaveCount(1);
  const staffing = ops.getByRole('link', { name: "Open the project's staffing page", exact: true });
  await expect(staffing).toHaveCount(0);
  const project = ops.getByLabel('Next project');
  await project.selectOption({ label: 'Financial model evaluation' });
  await expect(staffing).toHaveAttribute(
    'href',
    `/projects/${await project.inputValue()}/staffing`,
  );
  expect(requests.filter((url) => /checkStaffing|staffing\.check/.test(url))).toEqual([]);

  // No filter is in an address, and nothing is left after opening the profile.
  expect(requests.filter((url) => hasSkillQueryValue(url, SKILL))).toEqual([]);
  expect(new URL(ops.url()).search).toBe('');
  await ops.setViewportSize({ width: 375, height: 800 });
  // Return plain numbers: an element's sizes don't survive the trip back from the browser.
  const { scrollWidth, clientWidth } = await ops.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
  await result.getByRole('link', { name: NAME, exact: true }).click();
  // The results use a level 3 heading. Only the loaded profile uses level 2.
  await expect(ops.getByRole('heading', { name: NAME, level: 2, exact: true })).toBeVisible();
  const shared = ops.getByRole('region', { name: 'Skills', exact: true });
  await expect(shared.getByText(SKILL, { exact: true })).toBeVisible();
  await ops.goBack();
  // This only appears once the search options have loaded again.
  await expect(ops.getByRole('heading', { name: 'Filters' })).toBeVisible();
  await expect(ops.getByText(NAME)).toHaveCount(0);

  await expert.getByRole('button', { name: `Remove ${SHOWN}` }).click();
  await expect(expert.getByText(`Removed ${SHOWN}.`)).toBeVisible();
  const removed = expert.getByRole('region', { name: 'Skills you removed' });
  await expect(removed.getByText(SHOWN, { exact: true })).toBeVisible();
  await ops.getByLabel('Add a skill').fill(SKILL);
  await ops.getByLabel('Add a skill').press('Enter');
  await expect(ops.getByRole('button', { name: `Remove ${SKILL}` })).toBeVisible();
  await search.click();
  await expect(ops.getByText(NONE)).toBeVisible();
});
