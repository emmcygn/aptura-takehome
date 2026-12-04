import { origin } from './runtime.js';
import { expect, signIn, test } from './fixtures.js';

const THEO = { email: 'theo.marsh@example.com' };
const JOB = 'DCF model task author';

test.describe.configure({ retries: 0 });

test('Theo sees the real bar and completes private practice', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page, 'expert', THEO);
  await page.goto(origin('expert') + '/opportunities');
  await page.getByRole('link', { name: `View ${JOB}` }).click();

  const panel = page
    .getByRole('heading', { name: 'How selective is this?' })
    .locator('xpath=ancestor::section');
  await expect(panel.getByText("About 15 in 100 people pass this project's test.")).toBeVisible();

  const panelDesktop = testInfo.outputPath('panel-1280.png');
  await panel.screenshot({ path: panelDesktop });
  await testInfo.attach('Selectivity panel at 1280px', {
    path: panelDesktop,
    contentType: 'image/png',
  });

  await page.setViewportSize({ width: 375, height: 812 });
  const panelMobile = testInfo.outputPath('panel-375.png');
  await panel.screenshot({ path: panelMobile });
  await testInfo.attach('Selectivity panel at 375px', {
    path: panelMobile,
    contentType: 'image/png',
  });

  await page.waitForLoadState('networkidle');
  const practiceProcedures: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/trpc/')) {
      practiceProcedures.push(url.pathname.slice('/api/trpc/'.length));
    }
  });
  await panel.getByRole('link', { name: 'Practice first' }).click();
  await page.reload();
  await expect(page.getByText(/Practice is private\. Nothing is saved or sent/)).toBeVisible();
  await expect(page.getByText('Item 1 of 5')).toBeVisible();

  const item = page
    .getByRole('heading', { name: 'Financial-model review practice' })
    .locator('xpath=ancestor::section');
  const itemMobile = testInfo.outputPath('practice-item-375.png');
  await item.screenshot({ path: itemMobile });
  await testInfo.attach('Practice item at 375px', { path: itemMobile, contentType: 'image/png' });

  await page.setViewportSize({ width: 1280, height: 900 });
  const itemDesktop = testInfo.outputPath('practice-item-1280.png');
  await item.screenshot({ path: itemDesktop });
  await testInfo.attach('Practice item at 1280px', { path: itemDesktop, contentType: 'image/png' });

  for (let index = 0; index < 5; index += 1) {
    await page.getByRole('radio', { name: index % 2 === 0 ? 'Yes' : 'No' }).check();
    await page.getByLabel('Why, in one line').fill('Because the task needs careful review.');
    await page.getByRole('button', { name: 'Reveal reviewer verdict' }).click();
    const verdict = page.getByRole('heading', { name: /^Reviewer verdict:/ }).locator('..');
    await expect(verdict).toBeFocused();
    await page
      .getByRole('button', { name: index === 4 ? 'See my match count' : 'Next item' })
      .click();
  }

  await expect(page.getByText(/You matched our reviewers on \d of 5\./)).toBeVisible();
  await expect(page.getByText('People who pass usually match 4 or more.')).toBeVisible();
  expect(new Set(practiceProcedures.filter((procedure) => procedure !== 'auth.me'))).toEqual(
    new Set(['jobs.get', 'experts.myEarnings']),
  );
});
