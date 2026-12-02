import { randomBytes } from 'node:crypto';
import { origin, seedPassword } from './runtime.js';
import { expect, signIn, test } from './fixtures.js';

/*
 * Outreach sequences (OUTREACH_SEQUENCES=on in the browser-test env only): ops builds
 * a template, makes a 2-step sequence, enrolls two people and advances the clock; the
 * first emails land in Mailpit; one person signs up from the link, which stops them.
 * Every name and address here is made up.
 */
const MAILPIT = 'http://localhost:8025';
const tag = Array.from(randomBytes(6), (byte) => String.fromCharCode(97 + (byte % 26))).join('');
const PEOPLE = [`Ysolde${tag}`, `Bramwell${tag}`] as const;
const TEMPLATE = `E2E template ${tag}`;
const SEQUENCE = `E2E sequence ${tag}`;
const CSV = [
  'name,email,employer,title,domains',
  `Dr. ${PEOPLE[0]} Quarrington,${PEOPLE[0].toLowerCase()}@example.com,Harbourside Clinic,Cardiologist,cardiology`,
  `Dr. ${PEOPLE[1]} Fenwhistle,${PEOPLE[1].toLowerCase()}@example.com,Lakeview Institute,Neurologist,neurology`,
].join('\n');

/** The invite link in the newest Mailpit message that mentions `needle`. */
async function inviteFor(needle: string): Promise<string> {
  let link = '';
  await expect
    .poll(
      async () => {
        const search = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(needle)}`);
        const { messages } = (await search.json()) as { messages?: { ID: string }[] };
        const id = messages?.[0]?.ID;
        if (id === undefined) return false;
        const message = await fetch(`${MAILPIT}/api/v1/message/${id}`);
        const text = ((await message.json()) as { Text?: string }).Text ?? '';
        link = /https?:\/\/\S+\/api\/outreach\/open\/[A-Za-z0-9_-]{43}/.exec(text)?.[0] ?? '';
        return link !== '' && text.includes('unsubscribe?token=');
      },
      { timeout: 45_000, intervals: [500, 1_000, 2_000] },
    )
    .toBe(true);
  return link;
}

test.describe.configure({ retries: 0 });

test('build a template, run a 2-step sequence, and a sign-up stops one person', async ({
  context,
  page: ops,
}) => {
  test.setTimeout(180_000);

  await test.step('ops imports two made-up people', async () => {
    await signIn(ops, 'ops');
    await ops.goto(origin('ops') + '/sourcing');
    await ops.getByLabel(/^Source name/).fill(`E2E sequence list ${tag}`);
    await ops.getByLabel(/^CSV rows/).fill(CSV);
    await ops.getByRole('button', { name: 'Import rows' }).click();
    await expect(ops.getByText(/Imported 2 new rows/)).toBeVisible();
  });

  await test.step('ops builds a template from blocks and sees the preview', async () => {
    await ops.goto(origin('ops') + '/outreach');
    await ops.getByRole('link', { name: 'Email templates' }).click();
    await expect(ops).toHaveURL(/\/outreach\/templates$/);
    await ops.getByLabel('Template name').fill(TEMPLATE);
    await ops.getByLabel('Subject').fill('{{firstName}}, short paid reviews');
    await ops.getByLabel('Block 1 text').fill('Hi {{firstName}},\n\nYour work stood out to us.');
    await expect(ops.getByLabel('Plain-text version')).toContainText('Hi Lena,');
    // Read the frame's source, not its document: the frame is sandboxed with no scripts,
    // so Playwright can't (and shouldn't) inject into it.
    for (const title of ['Desktop preview', 'Mobile preview']) {
      await expect(ops.locator(`iframe[title="${title}"]`)).toHaveAttribute('srcdoc', /Hi Lena,/);
    }
    await ops.getByRole('button', { name: 'Save new version' }).click();
    await expect(ops.getByText('Saved version 1.')).toBeVisible();
  });

  await test.step('ops creates a 2-step sequence', async () => {
    await ops.goto(origin('ops') + '/outreach/sequences');
    await ops.getByLabel('Sequence name').fill(SEQUENCE);
    await ops.getByLabel('Step 1 template').selectOption({ label: `${TEMPLATE} (v1)` });
    await ops.getByRole('button', { name: 'Add step' }).click();
    await ops.getByLabel('Step 2 template').selectOption({ label: `${TEMPLATE} (v1)` });
    await ops.getByLabel('Step 2 delay in days').fill('2');
    await ops.getByRole('button', { name: 'Create sequence' }).click();
    await expect(ops.getByText(`Created ${SEQUENCE}.`)).toBeVisible();
    await ops.getByRole('row').filter({ hasText: SEQUENCE }).getByRole('link').first().click();
    await expect(ops).toHaveURL(/\/outreach\/sequences\/[0-9a-f-]{36}$/);
  });

  await test.step('ops enrolls both people', async () => {
    await ops.getByLabel('Search prospects').fill(tag);
    await ops.getByRole('button', { name: 'Search', exact: true }).click();
    for (const person of PEOPLE) {
      await ops.getByRole('checkbox', { name: new RegExp(person) }).check();
    }
    await ops.getByRole('button', { name: 'Enroll 2 people' }).click();
    await expect(ops.getByRole('status', { name: 'Enrolment results' })).toContainText(
      /Enrolled[\s\S]*Enrolled/,
    );
  });

  await test.step('time moves forward and the first emails go out', async () => {
    await ops.getByRole('button', { name: 'Advance 1 day (demo)' }).click();
    await expect(ops.getByText(/one day forward/)).toBeVisible();
  });
  const [first] = await test.step('both first emails land in Mailpit', async () =>
    Promise.all(PEOPLE.map((person) => inviteFor(person))));

  const expert = await context.newPage();
  await test.step(`${PEOPLE[0]} opens the link and signs up`, async () => {
    await expert.goto(first ?? '');
    await expect(expert).toHaveURL(/\/sign-up\?invite=[A-Za-z0-9_-]{43}$/);
    await expert.getByLabel(/^Full name/).fill(`${PEOPLE[0]} Quarrington`);
    await expert.getByLabel(/^Email/).fill(`joined.${tag}@example.com`);
    await expert.getByLabel(/^Password/).fill(seedPassword);
    await expert.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
    await expert.getByRole('button', { name: 'Create account' }).click();
    await expect(expert).toHaveURL(/\/welcome$/);
    await expect(expert.getByText('Your account is set up.')).toBeVisible();
  });

  await test.step('the funnel shows two sent, one opened, one signed up and stopped', async () => {
    await expect
      .poll(
        async () => {
          await ops.getByRole('button', { name: 'Refresh' }).click();
          return ops.getByRole('row').filter({ hasText: PEOPLE[0] }).innerText();
        },
        { timeout: 30_000, intervals: [1_000, 2_000] },
      )
      .toContain('Stopped: Signed up');
    const funnel = ops.getByLabel('Funnel');
    await expect(funnel).toContainText(/Enrolled\s*2/);
    await expect(funnel).toContainText(/Sent step 1\s*2/);
    await expect(funnel).toContainText(/Opened link\s*1/);
    await expect(funnel).toContainText(/Signed up\s*1/);
    await expect(ops.getByRole('row').filter({ hasText: PEOPLE[1] })).toContainText('Step 2 due');
  });
});
