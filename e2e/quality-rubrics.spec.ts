import { origin } from './runtime.js';
import { expect, signIn, test } from './fixtures.js';

/*
 * The rubric editor: ops copies a seeded rubric, sees the checks react to a
 * bad weight and a vague descriptor, calibrates the assessor (the offline
 * fake) against the anchors, scores a made-up sample, and the version locks
 * so the next edit is a new version. Nothing calls Claude.
 */
const NAME = 'E2E memo check';

test.describe.configure({ retries: 0 });

test('ops designs a rubric, calibrates it on the fake and scores a sample', async ({ page }) => {
  test.setTimeout(120_000);

  await test.step('the seeded rubrics are listed, and ops starts one from a copy', async () => {
    await signIn(page, 'ops');
    await page.goto(origin('ops') + '/quality/rubrics');
    const list = page.getByRole('list', { name: 'Rubrics' });
    await expect(list.getByRole('link', { name: 'Oncology protocol review' })).toBeVisible();
    await expect(list.getByRole('link', { name: 'Financial model check' })).toBeVisible();
    await page.getByLabel('Rubric name').fill(NAME);
    await page.getByLabel('Task type').fill('e2e_memo_check');
    await page
      .getByLabel('Start from')
      .selectOption({ label: 'A copy of Financial model check (v1)' });
    await page.getByRole('button', { name: 'Create rubric' }).click();
    await expect(page).toHaveURL(/\/quality\/rubrics\/[0-9a-f-]{36}$/);
    await expect(page.getByRole('heading', { name: NAME })).toBeVisible();
  });

  const checks = page.getByRole('region', { name: 'Rubric checks' });

  await test.step('the checks catch a bad weight and a vague descriptor', async () => {
    await expect(checks.getByText('Ready to score')).toBeVisible();
    const weight = page.getByLabel('Criterion 4 weight');
    await weight.fill('15');
    await expect(checks).toContainText('Weights add up to 105 of 100.');
    await expect(checks.getByRole('list', { name: 'Errors' })).toContainText('must add up to 100');
    await weight.fill('10');
    await expect(checks.getByText('Ready to score')).toBeVisible();
    await page.getByLabel('Criterion 4, level 0').fill('Notes to self that are poor.');
    await expect(checks.getByRole('list', { name: 'Warnings' })).toContainText('“poor”');
    await page.getByRole('button', { name: 'Save v1' }).click();
    await expect(page.getByText('Saved v1').first()).toBeVisible();
  });

  await test.step('calibrating on the fake shows agreement with the anchors', async () => {
    await page.getByRole('tab', { name: /Calibrate/ }).click();
    await page.getByLabel('Assessor').selectOption('fake');
    await page.getByRole('button', { name: 'Calibrate 4 anchors' }).click();
    const summary = page.getByRole('region', { name: 'Calibration summary' });
    await expect(summary).toContainText('4 of 4 anchors graded by the fake');
    await expect(
      summary.getByRole('list', { name: 'By criterion' }).getByRole('listitem'),
    ).toHaveCount(4);
    await expect(
      page.getByRole('list', { name: 'Anchors graded' }).getByRole('listitem').first(),
    ).toBeVisible();
  });

  await test.step('scoring a sample locks the version, and edits need a new one', async () => {
    await page.getByRole('tab', { name: /Score work/ }).click();
    await page.getByLabel('Label').fill('sample_e2e');
    await page
      .getByLabel('Work to score')
      .fill(
        'BS!F42 hard-codes cash, so the balance sheet stops balancing in FY27; relink it to CF!F88. Value is overstated by $2.4m. Revenue growth of 14% is above the 9% in the cited market study.',
      );
    await page.getByRole('button', { name: 'Score this work' }).click();
    await expect(
      page.getByText(/^Scored [0-9.]+ \/ 100\. v1 is now locked\.$/).first(),
    ).toBeVisible();
    await expect(
      page.getByRole('region', { name: 'Score', exact: true }).getByText('Graded by the fake'),
    ).toBeVisible();
    await expect(page.getByRole('list', { name: 'Scores' })).toContainText('sample_e2e');

    await page.getByRole('tab', { name: 'Design' }).click();
    await expect(page.getByText('Locked: it has scored work')).toBeVisible();
    await expect(page.getByLabel('Criterion 1 name')).toBeDisabled();
    await page.getByRole('button', { name: 'New version from v1' }).click();
    await expect(page.getByText('Made v2, a draft copy').first()).toBeVisible();
    await expect(page.getByLabel('Version')).toHaveValue(/.+/);
    await expect(page.getByText('Draft: editable until it scores something')).toBeVisible();
    await expect(page.getByLabel('Criterion 1 name')).toBeEnabled();
  });

  await test.step('the eval page offers a capped Claude run, off on this stack', async () => {
    await page.goto(origin('ops') + '/quality/eval');
    await expect(page.getByText(/Claude is off on this deployment/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Run with Claude' })).toBeDisabled();
    await expect(page.getByText(/at most 20 samples a run/)).toBeVisible();
  });
});
