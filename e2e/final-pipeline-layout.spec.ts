import { expect, signIn, test } from './fixtures.js';

test('the pipeline fits at 1440 and caps loaded matches', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'ops');
  await page
    .getByRole('table', { name: 'Projects' })
    .getByRole('link', { name: 'DCF task batch – December', exact: true })
    .click();

  const board = page.getByTestId('project-pipeline-board');
  await expect(board.getByRole('region')).toHaveCount(8);
  const rightEdges = await board
    .getByRole('region')
    .evaluateAll((columns) => columns.map((column) => column.getBoundingClientRect().right));
  expect(Math.max(...rightEdges)).toBeLessThanOrEqual(1440);

  await page.getByRole('button', { name: 'Load matches' }).click();
  const matched = page.getByRole('region', { name: /^Matched,/ });
  await expect(matched.getByRole('heading', { level: 3 })).toHaveCount(10);
  await expect(matched.getByRole('button', { name: 'Show more' })).toBeVisible();
  const matchedHeight = await matched.evaluate((column) => column.getBoundingClientRect().height);
  expect(matchedHeight).toBeLessThan(950);

  await page.setViewportSize({ width: 1024, height: 900 });
  await expect(page.getByText('Scroll horizontally to see all 8 stages →')).toBeVisible();
});
