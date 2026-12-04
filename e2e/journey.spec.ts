import { origin, seedPassword } from './runtime.js';
import { expect, finishSetupLater, openMenuItem, signIn, test } from './fixtures.js';

/*
 * The main demo: a new job and a new expert, with both apps open in one browser.
 * It only uses the pages, so nothing about this person is set up in advance.
 */
const JOB = 'Trial safety reviewer (demo run)';
const PROJECT = 'Oncology trial protocol review';
const EXPERT = { name: 'Riley Demo', email: 'riley.demo@example.com' };

test.describe.configure({ retries: 0 });

test('an expert goes from a new job to an assigned project', async ({ context, page: ops }) => {
  test.setTimeout(240_000);

  await test.step('ops creates and publishes a job', async () => {
    await signIn(ops, 'ops');
    // Ops lands on Projects; the broader job editor remains under More.
    await openMenuItem(ops, 'Jobs', 'More');
    await ops.getByRole('link', { name: 'New job' }).click();
    await ops.getByLabel(/^Title/).fill(JOB);
    await ops.getByLabel(/^Description/).fill('Review made-up oncology trial protocols.');
    await ops
      .getByRole('combobox', { name: /^Project/ })
      .selectOption({ label: `${PROJECT} (active)` });
    // A job needs at least one requirement or skill before it can be published.
    await ops.getByLabel(/^Skills/).fill('clinical trials');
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
  await test.step('a new expert signs up and starts the application', async () => {
    await expert.goto(origin('expert') + '/sign-up');
    await expert.getByLabel(/^Full name/).fill(EXPERT.name);
    await expert.getByLabel(/^Email/).fill(EXPERT.email);
    await expert.getByLabel(/^Password/).fill(seedPassword);
    await expert.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
    await expert.getByRole('button', { name: 'Create account' }).click();
    await finishSetupLater(expert);
    await expert.goto(origin('expert') + '/opportunities');
    await expert.getByRole('link', { name: `View ${JOB}` }).click();
    await expert.getByRole('button', { name: 'Start application' }).click();
    await expect(expert.getByText('Your turn: upload your CV.')).toBeVisible();
  });

  await test.step('the expert saves a CV and details, then submits', async () => {
    await expert.locator('input[type=file]').setInputFiles({
      name: 'riley-demo-cv.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Riley Demo\nMade-up CV\nSkills: clinical trials\n'),
    });
    await expert.getByRole('button', { name: 'Upload CV' }).click();
    await expect(
      expert.getByText('Your CV is saved. Applications will use this CV.'),
    ).toBeVisible();
    await expert.getByLabel(/^Legal name/).fill(EXPERT.name);
    await expert.getByLabel(/^Phone number/).fill('+442079460123');
    await expert.getByLabel(/^Country code/).fill('GB');
    await expert.getByLabel(/^Time zone/).selectOption('UTC');
    await expert.getByLabel(/^Hours available each week/).fill('20');
    await expert.getByRole('button', { name: 'Save details' }).click();
    await expert.getByRole('button', { name: 'Submit application' }).click();
    await expect(expert.getByText('Your turn: take the assessment.')).toBeVisible();
  });

  await test.step('the expert takes and passes the quiz', async () => {
    await expert.getByRole('button', { name: 'Open assessment' }).click();
    await expert.getByRole('button', { name: 'Start quiz' }).click();
    await expert.getByRole('radio', { name: 'Phase II', exact: true }).check();
    await expert.getByRole('button', { name: /^Question 2\b/ }).click();
    await expert.getByRole('radio', { name: 'Good Clinical Practice', exact: true }).check();
    await expert.getByRole('button', { name: 'Review answers' }).click();
    await expert.getByRole('button', { name: /^Submit revision \d+$/ }).click();
    await expert.getByRole('button', { name: 'Hand in' }).click();
    await expect(expert.getByText(/You passed|Passed/).first()).toBeVisible({ timeout: 30_000 });
  });

  await test.step('ops passes the application', async () => {
    await openMenuItem(ops, 'Experts in review', 'More');
    await ops
      .getByRole('row')
      .filter({ hasText: EXPERT.name })
      .or(ops.getByRole('listitem').filter({ hasText: EXPERT.name }))
      .getByRole('link', { name: /Review application/ })
      .first()
      .click();
    const pass = ops.getByRole('button', { name: 'Pass', exact: true });
    // Marking runs in the worker, so the first read can still say the result is updating.
    await expect(async () => {
      if (!(await pass.isVisible())) await ops.reload();
      await expect(pass).toBeVisible({ timeout: 3_000 });
    }).toPass({ timeout: 45_000 });
    await pass.click();
    await expect(ops.getByText(/send an offer/i)).toBeVisible();
  });
});
