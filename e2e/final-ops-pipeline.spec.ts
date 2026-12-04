import { expect, signIn, test } from './fixtures.js';
import { origin } from './runtime.js';

const DCF = 'DCF task batch – December';
const THEO = { email: 'theo.marsh@example.com' };

test.describe.configure({ retries: 0 });

test('ops staffs the DCF pipeline and the expert sees the scheduled call', async ({
  context,
  page: ops,
}, testInfo) => {
  test.setTimeout(240_000);
  await ops.setViewportSize({ width: 1440, height: 950 });
  await signIn(ops, 'ops');
  await expect(ops).toHaveURL(/\/projects$/);
  await ops
    .getByRole('table', { name: 'Projects' })
    .getByRole('link', { name: DCF, exact: true })
    .click();
  await expect(ops.getByRole('heading', { name: DCF })).toBeVisible();
  await expect(ops.getByText('Actual 1 of 6 decided (17%)')).toBeVisible();
  await ops.screenshot({ path: testInfo.outputPath('pipeline-1440.png'), fullPage: true });

  await ops.getByRole('button', { name: 'Load matches' }).click();
  const matched = ops.getByRole('region', { name: /^Matched,/ });
  await expect(matched.getByRole('checkbox').first()).toBeVisible();
  const matchedName = await matched.getByRole('heading', { level: 3 }).first().textContent();
  await matched.getByRole('checkbox').first().check();
  await matched.getByRole('button', { name: /Invite selected/ }).click();
  await ops.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(ops.getByText('1 invite sent', { exact: true })).toBeVisible();
  if (matchedName) {
    await expect(ops.getByRole('region', { name: /^Invited,/ })).toContainText(matchedName);
  }

  const identity = ops.getByRole('region', { name: /^ID check,/ });
  await identity.getByRole('button', { name: /Chase all/ }).click();
  await expect(ops.getByText(/^\d+ reminders? queued$/)).toBeVisible();

  await ops.getByRole('button', { name: 'Schedule call' }).click();
  await ops.getByRole('button', { name: 'Test', exact: true }).click();
  await ops.getByRole('checkbox', { name: /Theo Marsh/ }).check();
  const start = new Date(Date.now() + 2 * 86_400_000);
  start.setMinutes(0, 0, 0);
  const local = new Date(start.getTime() - start.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16);
  await ops.getByLabel(/Date and time/).fill(local);
  await ops.getByLabel('Join link').fill('https://meet.example.test/dcf-kickoff');
  await ops.getByRole('button', { name: 'Send invites' }).click();
  await expect(ops.getByText(/^Invites sent to \d+$/)).toBeVisible();
  await expect(ops.getByRole('region', { name: /^Test,/ })).toContainText('Call');

  await ops.setViewportSize({ width: 1024, height: 900 });
  await ops.screenshot({ path: testInfo.outputPath('pipeline-1024.png'), fullPage: true });

  const expert = await context.newPage();
  await signIn(expert, 'expert', THEO);
  // Another journey may already have completed Theo's profile. This one only needs Home.
  if (new URL(expert.url()).pathname === '/welcome') {
    await expert.getByRole('button', { name: 'I’ll finish later' }).click();
  }
  await expect(expert).toHaveURL(/\/home$/);
  await expert.goto(`${origin('expert')}/home#calls`);
  await expect(expert.getByRole('heading', { name: 'Upcoming calls' })).toBeVisible();
  await expect(expert.getByRole('button', { name: 'Add to calendar' })).toBeVisible();
});
