import { expect, signIn, test } from './fixtures.js';

/*
 * Ops opens "Who is stuck", narrows it to people who have waited a long time, sends one
 * reminder (double-clicked on purpose), and the email lands in Mailpit exactly once.
 * Ari Sable is a seeded expert who started an application weeks ago and never submitted.
 */
const ARI = 'ari.sable@example.com';
// docker-compose.yml publishes Mailpit's web UI and API here.
const MAILPIT = 'http://localhost:8025';

async function reminders(): Promise<number> {
  const query = `to:${ARI} subject:"A reminder about"`;
  const response = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(query)}`);
  const body = (await response.json()) as { messages?: unknown[] };
  return body.messages?.length ?? 0;
}

test.describe.configure({ retries: 0 });

test('ops sees who is stuck, filters, and one reminder is emailed even on a double click', async ({
  page: ops,
}) => {
  test.setTimeout(120_000);
  const before = await reminders();

  await test.step('ops opens the board and sees a count for each stage', async () => {
    await signIn(ops, 'ops');
    await ops.getByRole('link', { name: 'Who is stuck', exact: true }).click();
    await expect(ops.getByRole('heading', { name: 'Who is stuck', level: 1 })).toBeVisible();
    for (const stage of [
      'Applied',
      'Assessment',
      'Identity',
      'Offer',
      'Contract',
      'Ready',
      'Staffed',
    ]) {
      await expect(ops.getByRole('button', { name: new RegExp(`^${stage} \\d+`) })).toBeVisible();
    }
    await expect(ops.getByText('Passed', { exact: false }).first()).toBeVisible();
  });

  await test.step('ops filters to the Applied stage and people stuck over 30 days', async () => {
    await ops.getByRole('button', { name: /^Applied \d+/ }).click();
    await ops.getByLabel('Stuck for more than (days)').fill('30');
    const row = ops.getByRole('listitem').filter({ hasText: 'Ari Sable' });
    await expect(row).toBeVisible();
    await expect(row).toContainText('not submitted');
    await expect(row).toContainText('days in stage');
    // A person who applied recently is filtered out.
    await expect(ops.getByRole('listitem').filter({ hasText: 'Amara Okafor' })).toHaveCount(0);
  });

  await test.step('ops double-clicks the reminder', async () => {
    const row = ops.getByRole('listitem').filter({ hasText: 'Ari Sable' });
    await row.getByRole('button', { name: 'Send reminder: Ari Sable' }).dblclick();
    await expect(row.getByText('Reminder emailed to Ari Sable.')).toBeVisible();
  });

  await test.step('the email lands in Mailpit once', async () => {
    await expect.poll(reminders, { timeout: 60_000 }).toBe(before + 1);
    // Give a second send time to show up if there was one.
    await ops.waitForTimeout(3_000);
    expect(await reminders()).toBe(before + 1);
  });
});
