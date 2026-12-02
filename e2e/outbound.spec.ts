import { randomBytes } from 'node:crypto';
import { origin, seedPassword } from './runtime.js';
import { expect, signIn, test } from './fixtures.js';

/*
 * The outbound loop: ops imports a list, the dedup job merges the same person
 * found twice, ops sends first-touch outreach (to Mailpit), the person signs up
 * from the invite link, and ops sees the expert record say where they came from.
 * Every name and address here is made up.
 */
const MAILPIT = 'http://localhost:8025';
const tag = Array.from(randomBytes(6), (byte) => String.fromCharCode(97 + (byte % 26))).join('');
const FIRST = `Quorra${tag}`;
const PERSON = `Dr. ${FIRST} Vellanova`;
const SOURCE = `E2E referral list ${tag}`;
const CAMPAIGN = `E2E campaign ${tag}`;
const CSV = [
  'name,email,linkedin,employer,title,domains',
  `${PERSON},${FIRST.toLowerCase()}.vellanova@example.com,${FIRST.toLowerCase()}-vellanova,Riverside Oncology Institute,Medical oncologist,oncology`,
  `${FIRST} Vellanova MD,qv.${tag}@example.com,https://www.linkedin.com/in/${FIRST.toLowerCase()}-vellanova,Riverside Oncology Institute,Oncologist,oncology`,
].join('\n');

/** The newest Mailpit message whose text mentions `needle`. */
async function findEmail(needle: string): Promise<string> {
  let text = '';
  await expect
    .poll(
      async () => {
        const search = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(needle)}`);
        const { messages } = (await search.json()) as { messages?: { ID: string }[] };
        const id = messages?.[0]?.ID;
        if (id === undefined) return false;
        const message = await fetch(`${MAILPIT}/api/v1/message/${id}`);
        text = ((await message.json()) as { Text?: string }).Text ?? '';
        return text.includes('/sign-up?invite=');
      },
      { timeout: 30_000, intervals: [500, 1_000, 2_000] },
    )
    .toBe(true);
  return text;
}

test.describe.configure({ retries: 0 });

test('import, dedup, outreach, sign-up, and ops sees a linked expert', async ({
  context,
  page: ops,
}) => {
  test.setTimeout(150_000);

  await test.step('ops imports a CSV with the same person twice', async () => {
    await signIn(ops, 'ops');
    await ops.goto(origin('ops') + '/sourcing');
    await ops.getByLabel(/^Source name/).fill(SOURCE);
    await ops.getByLabel(/^CSV rows/).fill(CSV);
    await ops.getByRole('button', { name: 'Import rows' }).click();
    await expect(ops.getByText(/Imported 2 new rows/)).toBeVisible();
  });

  await test.step('the dedup job merges them into one person', async () => {
    await ops.goto(origin('ops') + '/prospects');
    // The search box filters on the server as you type (paged table, no Search button).
    await ops.getByLabel('Search by name').fill(FIRST);
    await expect
      .poll(
        async () => {
          await ops.getByRole('button', { name: 'Refresh' }).click();
          return ops.getByText('2 IDs merged', { exact: true }).count();
        },
        { timeout: 30_000, intervals: [1_000, 2_000] },
      )
      .toBe(1);
    await expect(ops.getByRole('row').filter({ hasText: FIRST })).toHaveCount(1);
  });

  await test.step('ops sends first-touch outreach', async () => {
    await ops.goto(origin('ops') + '/outreach');
    await ops.getByLabel('Search new prospects').fill(FIRST);
    await ops.getByRole('button', { name: 'Search', exact: true }).click();
    await ops.getByRole('checkbox', { name: new RegExp(FIRST) }).check();
    await ops.getByLabel('Campaign').fill(CAMPAIGN);
    await ops.getByRole('button', { name: 'Send to 1 person' }).click();
    await expect(ops.getByText(/Queued to send/)).toBeVisible();
  });

  const text = await test.step('the email lands in Mailpit with an invite link', () =>
    findEmail(FIRST));
  expect(text).toContain('unsubscribe?token=');
  const invite = /\/sign-up\?invite=([A-Za-z0-9_-]{43})/.exec(text)?.[1];
  expect(invite).toBeDefined();

  const expert = await context.newPage();
  await test.step('the person signs up from the link', async () => {
    await expert.goto(`${origin('expert')}/sign-up?invite=${invite}`);
    await expert.getByLabel(/^Full name/).fill(`${FIRST} Vellanova`);
    await expert.getByLabel(/^Email/).fill(`joined.${tag}@example.com`);
    await expert.getByLabel(/^Password/).fill(seedPassword);
    await expert.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
    await expert.getByRole('button', { name: 'Create account' }).click();
    await expect(expert).toHaveURL(/\/welcome$/);
    await expect(expert.getByText('Your account is set up.')).toBeVisible();
  });

  await test.step('ops sees the prospect converted and the expert record says where they came from', async () => {
    await ops.goto(origin('ops') + '/prospects');
    // The search box filters on the server as you type (paged table, no Search button).
    await ops.getByLabel('Search by name').fill(FIRST);
    await ops.getByRole('row').filter({ hasText: FIRST }).getByRole('link').first().click();
    await expect(ops.getByText('Converted', { exact: true })).toBeVisible();
    await ops.getByRole('link', { name: 'Open expert record' }).click();
    await expect(ops).toHaveURL(/\/experts\/[0-9a-f-]{36}$/);
    await expect(ops.getByRole('heading', { name: 'Sourcing', exact: true })).toBeVisible();
    await expect(ops.getByText(SOURCE)).toBeVisible();
    await expect(ops.getByText(`Outreach: ${CAMPAIGN}`)).toBeVisible();
  });
});
