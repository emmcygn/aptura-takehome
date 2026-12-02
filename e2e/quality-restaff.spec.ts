import { origin } from './runtime.js';
import { expect, signIn, test } from './fixtures.js';

/*
 * Quality and re-staffing: ops reviews the seeded expert whose work hasn't
 * been scored yet, the tier moves from Provisional to a verdict, she shows up
 * in the re-staff list for another project, and ops invites her once. The
 * expert never sees a tier.
 */
const MIRELA = { name: 'Mirela Stone', email: 'mirela.stone@example.com' };
const TARGET = 'Oncology trial protocol review';

test.describe.configure({ retries: 0 });

test('ops reviews work, the tier changes, and the expert is re-staffed', async ({
  context,
  page: ops,
}) => {
  test.setTimeout(120_000);

  await test.step('the roster shows all five tiers', async () => {
    await signIn(ops, 'ops');
    await ops.goto(origin('ops') + '/quality');
    const counts = ops.getByLabel('Tier counts');
    for (const tier of [
      'Re-staff priority',
      'Eligible',
      'Needs review',
      'Provisional',
      'Do not re-staff',
    ]) {
      await expect(counts.getByText(tier, { exact: true })).toBeVisible();
    }
  });

  await test.step('ops scores the unreviewed work and the tier changes', async () => {
    await ops.getByRole('link', { name: MIRELA.name }).click();
    await expect(ops).toHaveURL(/\/quality\/reviews\/[0-9a-f-]{36}$/);
    await expect(ops.getByRole('heading', { name: MIRELA.name })).toBeVisible();
    await expect(ops.getByText('Provisional', { exact: true }).first()).toBeVisible();
    const scores = ops.getByLabel(/^Your score for protocol_/);
    const count = await scores.count();
    expect(count).toBeGreaterThan(5);
    for (let index = 0; index < count; index += 1) {
      await scores.nth(index).selectOption('5');
    }
    await ops.getByRole('button', { name: 'Save review' }).click();
    await expect(
      ops.getByText(/^Review saved\. Tier: (Re-staff priority|Eligible)$/).first(),
    ).toBeVisible();
    await expect(ops.getByLabel(/^Your score for protocol_/)).toHaveCount(0);
  });

  await test.step('she appears in the re-staff list, and ops invites her once', async () => {
    await ops.goto(origin('ops') + '/quality/restaff');
    await ops.getByLabel('Project to staff').selectOption({ label: TARGET });
    await expect(
      ops.getByRole('heading', { name: `Experts to re-staff for ${TARGET}` }),
    ).toBeVisible();
    const card = ops.getByRole('listitem').filter({ hasText: MIRELA.name });
    await expect(card).toContainText(/on Clinical evidence review \(Nov\)/);
    await card.getByRole('button', { name: `Invite to ${TARGET}` }).click();
    await expect(ops.getByText(`Invite sent to ${MIRELA.name}`).first()).toBeVisible();
    await expect(card.getByText('Invited', { exact: true })).toBeVisible();
  });

  await test.step('the AI assessor eval suite says when the judge can be trusted', async () => {
    await ops.goto(origin('ops') + '/quality/eval');
    // The seeded suite has fewer than 200 labels, so the judge is provisional, not trusted (C9).
    await expect(ops.getByText(/^Provisional \(\d+ of 200 labels\)$/)).toBeVisible();
  });

  const expert = await context.newPage();
  await test.step('the expert never sees a tier or a score', async () => {
    await signIn(expert, 'expert', MIRELA);
    for (const path of ['/profile', '/projects', '/applications']) {
      await expert.goto(origin('expert') + path);
      await expect(expert.getByRole('banner')).toBeVisible();
      await expect(expert.locator('body')).not.toContainText(/Re-staff|Provisional|Quality review/);
    }
  });
});
