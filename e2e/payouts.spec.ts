import { origin, seedPassword } from './runtime.js';
import { expect, signIn, test } from './fixtures.js';

/*
 * The payouts loop: the "while you wait" card, the practice payout page, ops
 * marking work complete, and the expert seeing the invoice paid. Jonas is
 * staffed and has no payout details in the seed. No real bank details exist.
 */
const JONAS = { name: 'Jonas Weber', email: 'jonas.weber@example.com' };

test.describe.configure({ retries: 0 });

test('expert sets up payouts while waiting, then gets paid automatically', async ({
  browser,
  page: expert,
}) => {
  test.setTimeout(120_000);

  await test.step('the expert sees the while-you-wait card and adds practice details', async () => {
    await signIn(expert, 'expert', { email: JONAS.email, password: seedPassword });
    await expert.goto(origin('expert') + '/home');
    const showAll = expert.getByRole('button', { name: /^Show all \(/ });
    if ((await showAll.count()) > 0) await showAll.click();
    const bank = expert
      .getByTestId('setup-steps-grid')
      .getByRole('article')
      .filter({ has: expert.getByRole('heading', { name: 'Bank details' }) });
    await bank.getByRole('link', { name: 'Add details' }).click();
    const card = expert.getByTestId('payout-card');
    await expect(
      card.getByText('While you wait, add your bank details so nothing holds up your pay.'),
    ).toBeVisible();
    await card.getByRole('button', { name: 'Add bank details' }).click();

    await expect(expert).toHaveURL(/\/fake\/payouts\/fake-rcp-[0-9a-f-]{36}\?return=/);
    await expect(expert.getByText(/Practice payout setup, no real bank details/)).toBeVisible();
    await expect(expert.getByLabel('Account number')).toHaveValue(/^•••• •••• \d{2}$/);
    await expert.getByRole('button', { name: 'Save practice details' }).click();

    await expect(expert).toHaveURL(/\/payments$/);
    await expect(expert.getByTestId('payout-card').getByText('Payout ready ✓')).toBeVisible();
  });

  const opsContext = await browser.newContext();
  const ops = await opsContext.newPage();
  try {
    await test.step('ops marks the work complete, which invoices and pays', async () => {
      await signIn(ops, 'ops');
      await ops.goto(origin('ops') + '/payouts');
      const assignment = ops
        .getByTestId('payout-assignment')
        .filter({ has: ops.getByRole('heading', { name: JONAS.name }) })
        .first();
      await expect(assignment.getByText('Payout ready')).toBeVisible();
      await assignment.getByLabel(/^What was delivered/).fill('Made-up deliverable 1, this month');
      await assignment.getByLabel(/^(Hours|Quantity)/).fill('2');
      await assignment.getByRole('button', { name: 'Mark deliverable 1 complete and pay' }).click();
      await expect(assignment.getByText(/^APT-SB-\d{4}-\d{4}$/)).toBeVisible();
      // The practice bank settles after about five seconds; the page polls.
      await expect(assignment.getByText('Paid', { exact: true })).toBeVisible({ timeout: 45_000 });
    });
  } finally {
    await opsContext.close();
  }

  await test.step('the expert sees the paid practice invoice', async () => {
    await expert.goto(origin('expert') + '/payments');
    const row = expert
      .getByRole('row')
      .filter({ hasText: /APT-SB-\d{4}-\d{4}/ })
      .first();
    await expect(row.getByText('Paid', { exact: true })).toBeVisible({ timeout: 30_000 });
    await row.getByRole('link').first().click();
    await expect(expert.getByText('PRACTICE INVOICE')).toBeVisible();
    await expect(expert.getByText(/Practice: not a tax document/)).toBeVisible();
    await expect(expert.getByText('Paid', { exact: true })).toBeVisible();
  });
});
