import type { Locator, Page } from '@playwright/test';
import { SEED_EMAILS } from '../packages/db/src/seed.js';
import { expect, signIn, test } from './fixtures.js';
import { origin } from './runtime.js';

/*
 * Set 1 in two real browsers, starting from each menu. This run has only the
 * core seed, not the demo terms, so the expert starts with nothing shared.
 */

const INES = 'ines.castillo@example.com';
const SKILL = 'financial modelling';
const PROJECT = 'Financial model evaluation';
const EMPTY = 'Skills and fields appear here once the expert confirms or adds them.';

async function expectNoSidewaysScroll(page: Page) {
  // Return plain numbers: an element's sizes don't survive the trip back from the browser.
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
}

const rowFor = (page: Page, name: string): Locator =>
  page.getByRole('listitem').filter({ has: page.getByRole('link', { name, exact: true }) });

// The first try changes saved data, so a retry would start from different data.
test.describe.configure({ retries: 0 });

test('only a skill the expert adds reaches ops, and removing it hides it again', async ({
  browser,
  context,
  page: expert,
}) => {
  expect(SEED_EMAILS.experts).toContain(INES);
  await signIn(expert, 'expert', { email: INES });
  await expert.getByRole('link', { name: 'Profile', exact: true }).click();
  const unknown = expert.getByRole('region', { name: 'Skills already on your profile' });
  await expect(unknown.getByText(SKILL, { exact: true })).toBeVisible();
  await expect(expert.getByText("CV reading isn't available yet", { exact: false })).toBeVisible();

  // Both apps run on the same host, so each keeps its own session.
  const ops = await context.newPage();
  await signIn(ops, 'ops');
  await ops.getByRole('link', { name: 'Projects', exact: true }).click();
  await ops.getByRole('link', { name: PROJECT, exact: true }).click();
  await expect(ops.getByRole('heading', { name: `Matches: ${PROJECT}` })).toBeVisible();
  const row = rowFor(ops, 'Ines Castillo');
  const why = row.getByRole('button', { name: 'Why? for Ines Castillo' });
  const reasons = row.getByRole('region', { name: "Reasons for Ines Castillo's score" });
  // Leaving or refreshing cancels a staffing check that's still running. Its result shows it's done.
  const staffingLoaded = () =>
    expect(row.getByRole('group', { name: 'Staffing status' })).toBeVisible();
  await why.click();
  await expect(reasons.getByText('No matching skill')).toHaveCount(2);
  await expect(reasons).not.toContainText('Added by the expert');
  await staffingLoaded();
  await row.getByRole('link', { name: 'Ines Castillo', exact: true }).click();
  await expect(ops.getByText(EMPTY)).toHaveCount(2);

  // Add it using only the keyboard.
  const add = unknown.getByRole('button', { name: `Add ${SKILL} as mine` });
  await add.focus();
  await expert.keyboard.press('Enter');
  await expect(expert.getByText(`Added ${SKILL}.`)).toBeVisible();
  await expect(expert.getByRole('heading', { name: 'Your skills and fields' })).toBeFocused();

  await ops.reload();
  const skills = ops.getByRole('region', { name: 'Skills', exact: true });
  await expect(skills.getByText(SKILL, { exact: true })).toBeVisible();
  await expect(skills.getByText('Added by the expert, not checked by Aptura')).toBeVisible();
  await expect(ops.getByText(EMPTY)).toHaveCount(1);
  await ops.goBack();
  await expect(ops.getByRole('heading', { name: `Matches: ${PROJECT}` })).toBeVisible();
  await why.click();
  await expect(reasons).toContainText(
    'Financial modelling. Added by the expert, not checked by Aptura',
  );
  await staffingLoaded();

  // Save rules, then check that a refresh shows what was saved.
  await ops.getByRole('button', { name: 'Edit rules' }).click();
  const dialog = ops.getByRole('dialog', { name: 'Edit rules' });
  await dialog.getByRole('button', { name: 'Remove valuation' }).click();
  ops.once('dialog', (leaving) => void leaving.dismiss());
  await ops.goBack();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Save rules' }).click();
  await expect(ops.getByText('Rules saved.', { exact: false })).toBeVisible();
  const rules = ops.getByRole('region', { name: 'Rules in use' });
  await expect(rules).toContainText('Saved for this project.');
  await staffingLoaded();
  await ops.reload();
  await expect(rules).toContainText('Saved for this project.');
  await expect(rules).toContainText(`Skills: ${SKILL} (required)`);
  await expect(rules).not.toContainText('valuation');

  await expert.getByRole('button', { name: `Remove ${SKILL}` }).click();
  await expect(expert.getByText(`Removed ${SKILL}.`)).toBeVisible();
  const removed = expert.getByRole('region', { name: 'Skills you removed' });
  // The message comes first, so wait for the profile to load again.
  await expect(removed.getByText(SKILL, { exact: true })).toBeVisible();
  await expert.reload();
  await expect(removed.getByText(SKILL, { exact: true })).toBeVisible();

  await staffingLoaded();
  await ops.getByRole('button', { name: 'Refresh' }).click();
  await why.click();
  await expect(reasons).toContainText('No matching skill');
  await expect(reasons).not.toContainText('Added by the expert');
  await staffingLoaded();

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
