import { origin } from './runtime.js';
import { expect, signIn, test } from './fixtures.js';

/*
 * The ops expert record: everything about a seeded expert on one page, a private
 * note, and removal from a project and from the pool, each with a recorded reason.
 * Separate fixtures keep the later payout journey intact. The expert never sees the notes.
 */
const PROJECT_EXPERT = { name: 'Keiko Tanaka', email: 'keiko.tanaka@example.com' };
const POOL_EXPERT = { name: 'Liora Venn', email: 'liora.venn@example.com' };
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
      .filter({ hasText: PROJECT_EXPERT.name })
      .getByRole('link', { name: 'Review application' })
      .first()
      .click();
    await ops.getByRole('link', { name: 'Open expert record' }).click();
    await expect(ops).toHaveURL(/\/experts\/[0-9a-f-]{36}$/);
    await expect(ops.getByRole('heading', { name: PROJECT_EXPERT.name })).toBeVisible();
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
    await expect(ops.getByText(/financial modelling/).first()).toBeVisible();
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

  await test.step('ops opens a separate fixture and adds a private note', async () => {
    await ops.goto(origin('ops') + '/search');
    await ops.getByRole('button', { name: 'Search', exact: true }).click();
    const profile = ops.getByRole('link', { name: POOL_EXPERT.name, exact: true });
    const href = await profile.getAttribute('href');
    const expertId = /\/profiles\/experts\/([0-9a-f-]{36})$/.exec(href ?? '')?.[1];
    if (expertId === undefined) throw new Error('Expected Liora expert record link');
    await ops.goto(`${origin('ops')}/experts/${expertId}`);
    await expect(ops.getByRole('heading', { name: POOL_EXPERT.name })).toBeVisible();
    await ops.getByLabel('New private note').fill(NOTE);
    await ops.getByRole('button', { name: 'Add private note' }).click();
    await expect(ops.getByText(NOTE)).toBeVisible();
  });

  await test.step('ops removes that fixture from the pool, once', async () => {
    await ops.getByLabel('Reason for removal from the pool').selectOption('expert_request');
    await ops.getByLabel(/^Private note on removal from the pool/).fill(POOL_NOTE);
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
    await signIn(expert, 'expert', POOL_EXPERT);
    for (const path of ['/profile', '/projects', '/applications', '/onboarding']) {
      await expert.goto(origin('expert') + path);
      await expect(expert.getByRole('heading', { level: 1 })).toBeVisible();
      for (const secret of [NOTE, POOL_NOTE, 'Removal reason', 'Expert request']) {
        await expect(expert.getByText(secret)).toHaveCount(0);
      }
    }
  });
});
