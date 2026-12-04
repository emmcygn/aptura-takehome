import type { Page } from '@playwright/test';
import { SEED_EMAILS } from '../packages/db/src/seed.js';
import { expect, openMenuItem, signIn, test } from './fixtures.js';
import { origin } from './runtime.js';

/*
 * Set 1 in two real browsers, starting from each menu. This run has the demo
 * terms and demo CV reading, so Ines already shares some skills and fields, and
 * her CV can suggest the skill below. Only adding it shares it with ops.
 */

const INES = 'ines.castillo@example.com';
const SKILL = 'financial modelling';
/** How the expert's own profile shows it. Ops pages still show the stored term. */
const SHOWN = 'Financial modelling';
const PROJECT = 'Financial model evaluation';

async function expectNoSidewaysScroll(page: Page) {
  // Return plain numbers: an element's sizes don't survive the trip back from the browser.
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
}

// The first try changes saved data, so a retry would start from different data.
test.describe.configure({ retries: 0 });

test('only a skill the expert adds reaches ops, and removing it hides it again', async ({
  browser,
  context,
  page: expert,
}) => {
  expect(SEED_EMAILS.experts).toContain(INES);
  await signIn(expert, 'expert', { email: INES });
  const me = (await (await expert.request.get(origin('expert') + '/api/trpc/auth.me')).json()) as {
    result: { data: { user: { id: string } } };
  };
  const expertId = me.result.data.user.id;
  expect(expertId).toMatch(/^[0-9a-f-]{36}$/);
  await expert.getByRole('link', { name: 'Profile', exact: true }).click();
  const unknown = expert.getByRole('region', { name: 'Skills already on your profile' });
  await expect(unknown.getByText(SHOWN, { exact: true })).toBeVisible();
  // Demo CV reading runs in the worker, so the suggestions may still be waiting. Either way they
  // stay private: ops only sees the skill once she adds it, which is checked below.
  await expect(
    expert
      .getByRole('region', { name: 'Demo suggestions' })
      .or(expert.getByRole('region', { name: 'Suggestions from your CV' })),
  ).toBeVisible();

  // Both apps run on the same host, so each keeps its own session.
  const ops = await context.newPage();
  await signIn(ops, 'ops');
  await ops.goto(`${origin('ops')}/profiles/experts/${expertId}`);
  await expect(ops.getByRole('heading', { name: 'Ines Castillo', level: 2 })).toBeVisible();
  const profileUrl = ops.url();
  const skills = ops.getByRole('region', { name: 'Skills', exact: true });
  // What she already shares has loaded, and the CV suggestion isn't there.
  await expect(skills.getByText('contract review', { exact: true })).toBeVisible();
  await expect(skills.getByText(SKILL, { exact: true })).toHaveCount(0);

  // Add it using only the keyboard.
  const add = unknown.getByRole('button', { name: `Add ${SHOWN} as mine` });
  await add.focus();
  await expert.keyboard.press('Enter');
  await expect(expert.getByText(`Added ${SHOWN}.`)).toBeVisible();
  await expect(expert.getByRole('heading', { name: 'Your skills and fields' })).toBeFocused();

  await ops.reload();
  const added = skills.getByRole('listitem').filter({
    has: ops.getByText(SKILL, { exact: true }),
  });
  await expect(added).toHaveCount(1);
  await expect(added).toContainText('Added by the expert, not checked by Aptura');

  await openMenuItem(ops, 'Projects');
  await ops
    .getByRole('region', { name: 'Ranked experts by project' })
    .getByRole('link', { name: PROJECT, exact: true })
    .click();
  const matchingUrl = ops.url();
  await expect(ops.getByRole('heading', { name: `Matches: ${PROJECT}` })).toBeVisible();
  await expect(
    ops.getByText(
      "Staffing status isn't shown here. The project's staffing page lists people whose application for this project is ready.",
      { exact: true },
    ),
  ).toBeVisible();

  // Save rules, then check that a refresh shows what was saved.
  await ops.getByRole('button', { name: 'Edit rules' }).click();
  const dialog = ops.getByRole('dialog', { name: 'Edit rules' });
  await dialog.getByRole('button', { name: 'Remove valuation' }).click();
  // The editor no longer asks the browser to stop Back or a reload, so save straight away.
  await dialog.getByRole('button', { name: 'Save rules' }).click();
  await expect(ops.getByText('Rules saved.', { exact: false })).toBeVisible();
  const rules = ops.getByRole('region', { name: 'Rules in use' });
  await expect(rules).toContainText('Saved for this project.');
  await ops.reload();
  await expect(rules).toContainText('Saved for this project.');
  await expect(rules).toContainText(`Skills: ${SKILL} (required)`);
  await expect(rules).not.toContainText('valuation');

  await expert.getByRole('button', { name: `Remove ${SHOWN}` }).click();
  await expect(expert.getByText(`Removed ${SHOWN}.`)).toBeVisible();
  const removed = expert.getByRole('region', { name: 'Skills you removed' });
  // The message comes first, so wait for the profile to load again.
  await expect(removed.getByText(SHOWN, { exact: true })).toBeVisible();
  await expert.reload();
  await expect(removed.getByText(SHOWN, { exact: true })).toBeVisible();

  await ops.goto(profileUrl);
  await expect(skills.getByText('contract review', { exact: true })).toBeVisible();
  await expect(skills.getByText(SKILL, { exact: true })).toHaveCount(0);
  await ops.goto(matchingUrl);
  await expect(rules).toContainText('Saved for this project.');

  // A narrow phone. At 200% zoom, a 750px window has the same 375px of space.
  for (const page of [expert, ops]) {
    await page.setViewportSize({ width: 375, height: 800 });
    await expectNoSidewaysScroll(page);
  }
  await ops.getByRole('button', { name: 'Edit rules' }).click();
  await expect(dialog.getByRole('button', { name: 'Save rules' })).toBeVisible();
  await expectNoSidewaysScroll(ops);

  // Nothing private is left for someone who isn't signed in.
  const signedOut = await browser.newContext();
  try {
    const visitor = await signedOut.newPage();
    await visitor.goto(`${origin('ops')}${new URL(ops.url()).pathname}`);
    await expect(visitor.getByRole('heading', { name: 'Sign in', level: 1 })).toBeVisible();
    await expect(visitor.getByText('Ines Castillo')).toHaveCount(0);
  } finally {
    await signedOut.close();
  }
});
