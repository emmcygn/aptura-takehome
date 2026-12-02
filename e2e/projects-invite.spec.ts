import { origin } from './runtime.js';
import { expect, signIn, test } from './fixtures.js';

/*
 * Ops creates a project and a job, invites an expert, the email lands in Mailpit, and the
 * expert opens the link, accepts and applies. The expert is a seeded one with a saved
 * profile, so applying takes one click.
 */
const NAME = `Derivatives desk review ${Date.now()}`;
const JOB = `Derivatives reviewer ${Date.now()}`;
const KEIKO = { email: 'keiko.tanaka@example.com' };
// docker-compose.yml publishes Mailpit's web UI and API here.
const MAILPIT = 'http://localhost:8025';

type Found = { ID: string; Subject: string };

async function findEmail(to: string, subject: string): Promise<Found | undefined> {
  const query = `to:${to} subject:"${subject}"`;
  const response = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(query)}`);
  const body = (await response.json()) as { messages?: Found[] };
  return body.messages?.[0];
}

test.describe.configure({ retries: 0 });

test('ops invites an expert to a new project and the expert accepts and applies', async ({
  context,
  page: ops,
}) => {
  test.setTimeout(240_000);
  let projectUrl = '';

  await test.step('ops creates an active project', async () => {
    await signIn(ops, 'ops');
    await ops.getByRole('link', { name: 'Projects', exact: true }).click();
    await ops.getByRole('link', { name: 'New project' }).first().click();
    await ops.getByLabel(/^Project name/).fill(NAME);
    await ops.getByLabel(/^Client/).fill('Brightwater Medical');
    await ops.getByLabel(/^Skills needed/).fill('derivatives');
    await ops.getByLabel(/^Skills needed/).press('Enter');
    await expect(ops.getByRole('button', { name: 'Remove derivatives' })).toBeVisible();
    await ops.getByLabel(/^Fields/).fill('finance');
    await ops.getByLabel(/^Fields/).press('Enter');
    await ops.getByLabel(/^Start as/).selectOption({ label: 'Active' });
    await ops.getByRole('button', { name: 'Create project' }).click();
    await expect(ops.getByRole('heading', { name: NAME, level: 2 })).toBeVisible();
    projectUrl = ops.url();
  });

  await test.step('ops adds a job under it and publishes it', async () => {
    await ops.getByRole('link', { name: 'Add a job' }).click();
    await ops.getByLabel(/^Title/).fill(JOB);
    await ops.getByLabel(/^Description/).fill('Review made-up derivatives models.');
    await ops.getByLabel(/^Skills/).fill('derivatives');
    for (const name of ['Upload CV', 'Personal details', 'Identity check', 'Contract']) {
      await ops.getByLabel(`${name} (minutes)`).fill('5');
    }
    await ops.getByRole('button', { name: 'Create job' }).click();
    await ops.getByRole('button', { name: 'Publish job' }).click();
    await expect(ops.getByText('The job is published.')).toBeVisible();
  });

  await test.step('ops invites Keiko from the pool', async () => {
    await ops.goto(projectUrl);
    await ops.getByRole('button', { name: 'Search the pool' }).click();
    await ops.getByLabel(/^Skill/).selectOption({ label: 'derivatives' });
    await ops.getByRole('button', { name: 'Search', exact: true }).click();
    await ops.getByRole('checkbox', { name: 'Keiko Tanaka' }).check();
    // The job lists no pay, so the invite's rate starts empty.
    await ops.getByLabel('Rate', { exact: true }).fill('90');
    await ops.getByRole('button', { name: 'Send 1 invite' }).click();
    await expect(ops.getByText('Keiko Tanaka: Invited')).toBeVisible();
    await expect(ops.getByRole('table', { name: 'Invitations' })).toContainText('Keiko Tanaka');
  });

  let link = '';
  await test.step('the email lands in Mailpit with a link to the expert app', async () => {
    const subject = `You're invited to ${NAME}`;
    await expect
      .poll(async () => (await findEmail(KEIKO.email, subject))?.ID, { timeout: 60_000 })
      .toBeTruthy();
    const found = await findEmail(KEIKO.email, subject);
    const message = (await (await fetch(`${MAILPIT}/api/v1/message/${found?.ID}`)).json()) as {
      Text: string;
    };
    const match = /http:\/\/localhost:5173\/projects\?invitation=[0-9a-f-]{36}/.exec(message.Text);
    expect(match?.[0]).toBeTruthy();
    link = match?.[0] ?? '';
  });

  const expert = await context.newPage();
  await test.step('the expert opens the link, accepts and applies in one click', async () => {
    await signIn(expert, 'expert', KEIKO);
    await expert.goto(link);
    const card = expert.getByTestId('invitation').filter({ hasText: NAME });
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Accept' }).click();
    await expect(expert).toHaveURL(new RegExp(`${origin('expert')}/opportunities/`));
    await expert.getByRole('button', { name: 'Apply with saved profile' }).click();
    await expect(expert).toHaveURL(/\/applications\/[0-9a-f-]{36}$/);
  });

  await test.step('ops sees the answer and that the link was opened', async () => {
    await ops.goto(projectUrl);
    const table = ops.getByRole('table', { name: 'Invitations' });
    await expect(table).toContainText('accepted');
    await expect(table).toContainText('Yes');
  });
});
