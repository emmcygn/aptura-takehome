import { expect, signIn, test } from './fixtures.js';

test('the pipeline columns are readable at 1440 and loaded matches are capped', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'ops');
  await page
    .getByRole('table', { name: 'Projects' })
    .getByRole('link', { name: 'DCF task batch – December', exact: true })
    .click();

  const board = page.getByTestId('project-pipeline-board');
  await expect(board.getByRole('region')).toHaveCount(8);
  // Columns keep a readable width and the board scrolls sideways instead of squeezing them.
  const widths = await board
    .getByRole('region')
    .evaluateAll((columns) => columns.map((column) => column.getBoundingClientRect().width));
  expect(Math.min(...widths)).toBeGreaterThanOrEqual(230);
  await expect(page.getByText('Scroll sideways to see all 8 stages →')).toBeVisible();
  // Nothing inside a card overflows: names, badges and buttons all fit their card.
  const overflowing = await board
    .locator('h3, [data-tone], button, a')
    .evaluateAll((nodes) =>
      nodes
        .filter((node) => node.scrollWidth > node.clientWidth + 1)
        .map((node) => node.textContent),
    );
  expect(overflowing).toEqual([]);

  await page.getByRole('button', { name: 'Load matches' }).click();
  const matched = page.getByRole('region', { name: /^Matched,/ });
  await expect(matched.getByRole('heading', { level: 3 })).toHaveCount(10);
  await expect(matched.getByRole('button', { name: 'Show more' })).toBeVisible();
  const matchedHeight = await matched.evaluate((column) => column.getBoundingClientRect().height);
  expect(matchedHeight).toBeLessThan(950);

  await page.setViewportSize({ width: 1024, height: 900 });
  await expect(page.getByText('Scroll sideways to see all 8 stages →')).toBeVisible();
});
