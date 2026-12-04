import { origin } from './runtime.js';
import { expect, openMenuItem, signIn, test } from './fixtures.js';

/*
 * One-click apply: a seeded expert who already has a CV, complete details and an
 * approved identity check applies to a new job with one button. The quiz still applies.
 */
const JOB = 'Derivatives model reviewer (one-click run)';
const PROJECT = 'Financial model evaluation';
// Staffed in the seed, so her CV, details and identity check are all saved. She has
// never taken the clinical quiz, so it can't be carried over and must still be taken.
const KEIKO = { email: 'keiko.tanaka@example.com' };

test.describe.configure({ retries: 0 });

test('an expert with a saved profile applies in one click', async ({ context, page: ops }) => {
  test.setTimeout(180_000);

  await test.step('ops creates and publishes a job with a quiz', async () => {
    await signIn(ops, 'ops');
    // Ops lands on Projects; the broader job editor remains under More.
    await openMenuItem(ops, 'Jobs', 'More');
    await ops.getByRole('link', { name: 'New job' }).click();
    await ops.getByLabel(/^Title/).fill(JOB);
    await ops.getByLabel(/^Description/).fill('Review made-up derivatives models.');
    await ops
      .getByRole('combobox', { name: /^Project/ })
      .selectOption({ label: `${PROJECT} (active)` });
    await ops.getByLabel(/^Skills/).fill('derivatives');
    for (const name of ['Upload CV', 'Personal details', 'Identity check', 'Contract']) {
      await ops.getByLabel(`${name} (minutes)`).fill('5');
    }
    await ops.getByLabel(/^Add a quiz/).selectOption({ index: 1 });
    await ops.getByRole('button', { name: 'Add quiz' }).click();
    await ops.getByRole('button', { name: 'Create job' }).click();
    await ops.getByRole('button', { name: 'Publish job' }).click();
    await expect(ops.getByText('The job is published.')).toBeVisible();
  });

  const expert = await context.newPage();
  await test.step('the expert applies with the saved profile', async () => {
    await signIn(expert, 'expert', KEIKO);
    await expert.goto(origin('expert') + '/home');
    const job = expert
      .getByRole('listitem')
      .filter({ has: expert.getByRole('heading', { name: JOB }) });
    await job.getByRole('link', { name: 'View', exact: true }).click();
    const oneClick = expert.getByRole('button', { name: 'Apply with saved profile' });
    await expect(oneClick).toBeVisible();
    await expect(expert.getByRole('button', { name: 'Start application' })).toHaveCount(0);
    await oneClick.click();
  });

  await test.step('the application skips the form and the quiz is next', async () => {
    await expect(expert).toHaveURL(/\/applications\/[0-9a-f-]{36}$/);
    await expect(expert.getByText('Your turn: take the assessment.')).toBeVisible();
    await expect(expert.getByRole('button', { name: 'Upload CV' })).toHaveCount(0);
    await expect(expert.getByRole('button', { name: 'Submit application' })).toHaveCount(0);
  });

  await test.step('the job then shows the expert has applied', async () => {
    await expert.goto(origin('expert') + '/home');
    await expect(
      expert.getByRole('listitem').filter({ has: expert.getByRole('heading', { name: JOB }) }),
    ).toHaveCount(0);
  });
});
