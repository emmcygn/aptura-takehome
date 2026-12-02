import { origin } from './runtime.js';
import { expect, signIn, test } from './fixtures.js';

/*
 * The ops expert record: everything about one seeded expert on one page, a private
 * note, and removal from a project and from the pool, each with a recorded reason.
 * The expert never sees the notes.
 */
const JONAS = { name: 'Jonas Weber', email: 'jonas.weber@example.com' };
const NOTE = 'Prefers short async reviews (record run).';
const POOL_NOTE = 'Asked to pause all work (record run).';

test.describe.configure({ retries: 0 });

test('ops reviews an expert record, adds a note and removes the expert', async ({
  context,
  page: ops,
}) => {
  test.setTimeout(120_000);

  await test.step('ops opens the record from a staffed application', async () => {
    await signIn(ops, 'ops');
    await ops.goto(origin('ops') + '/applicants?status=staffed');
    await ops
      .getByRole('row')
      .filter({ hasText: JONAS.name })
      .getByRole('link', { name: 'Review application' })
      .first()
      .click();
    await ops.getByRole('link', { name: 'Open expert record' }).click();
    await expect(ops).toHaveURL(/\/experts\/[0-9a-f-]{36}$/);
    await expect(ops.getByRole('heading', { name: JONAS.name })).toBeVisible();
    for (const section of [
      'Skills and fields',
      'Current CV',
      'Applications and stage history',
      'Past quiz results',
      'Projects',
      'Private notes',
      'Remove from pool',
    ]) {
      await expect(ops.getByRole('heading', { name: section, exact: true })).toBeVisible();
    }
    await expect(ops.getByText(/clinical trials/).first()).toBeVisible();
    await expect(ops.getByText(/Clinical research fundamentals, attempt 1/).first()).toBeVisible();
  });

  await test.step('ops adds a private note', async () => {
    await ops.getByLabel('New private note').fill(NOTE);
    await ops.getByRole('button', { name: 'Add private note' }).click();
    await expect(ops.getByText(NOTE)).toBeVisible();
  });

  await test.step('ops removes the expert from the project with a reason', async () => {
    await ops
      .getByLabel(/^Reason for removal from (?!the pool)/)
      .first()
      .selectOption('availability');
    await ops.getByRole('button', { name: 'Remove from project' }).first().click();
    await ops.getByRole('button', { name: 'Confirm: remove from project' }).click();
    await expect(ops.getByText('Removal reason: Availability').first()).toBeVisible();
    await expect(ops.getByText(/; ended /).first()).toBeVisible();
  });

  await test.step('ops removes the expert from the pool, once', async () => {
    await ops.getByLabel('Reason for removal from the pool').selectOption('expert_request');
    await ops.getByLabel('Private note on removal from the pool (optional)').fill(POOL_NOTE);
    await ops.getByRole('button', { name: 'Remove from pool' }).click();
    await ops.getByRole('button', { name: 'Confirm: remove from pool' }).click();
    await expect(ops.getByText(/Removed from pool for Expert request on /)).toBeVisible();
    await ops.reload();
    await expect(ops.getByText(/Removed from pool for Expert request on /)).toBeVisible();
    await expect(ops.getByRole('button', { name: 'Remove from pool' })).toHaveCount(0);
    await expect(ops.getByText(POOL_NOTE)).toBeVisible();
  });

  const expert = await context.newPage();
  await test.step('the expert never sees the private notes', async () => {
    await signIn(expert, 'expert', JONAS);
    for (const path of ['/profile', '/projects', '/applications', '/onboarding']) {
      await expert.goto(origin('expert') + path);
      await expect(expert.getByRole('heading', { level: 1 })).toBeVisible();
      for (const secret of [NOTE, POOL_NOTE, 'Removal reason', 'Expert request']) {
        await expect(expert.getByText(secret)).toHaveCount(0);
      }
    }
  });
});
