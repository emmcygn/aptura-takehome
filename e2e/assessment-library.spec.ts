import { origin, seedPassword } from './runtime.js';
import { expect, finishSetupLater, openMenuItem, signIn, test } from './fixtures.js';

/*
 * Ops opens the assessment library, reuses the seeded quiz on a brand-new always-open
 * talent-pool job, and an expert takes that same quiz. No answers are copied: the new
 * job points at the same assessment. The seeded quiz has two questions.
 */
const JOB = 'Always open reviewers (library spec)';
const QUIZ = 'Clinical research fundamentals';
const EXPERT = { name: 'Evie Pool', email: 'evie.pool@example.com' };

test.describe.configure({ retries: 0 });

test('ops reuses a library quiz on an evergreen job and an expert takes it', async ({
  context,
  page: ops,
}) => {
  test.setTimeout(180_000);

  await test.step('ops creates an always-open job with no project', async () => {
    await signIn(ops, 'ops');
    // Ops lands on Projects; the broader job editor remains under More.
    await openMenuItem(ops, 'Jobs', 'More');
    await ops.getByRole('link', { name: 'New job' }).click();
    await ops.getByLabel(/^Title/).fill(JOB);
    await ops.getByLabel(/^Description/).fill('Always open. Get vetted once.');
    await ops
      .getByRole('combobox', { name: /^Project/ })
      .selectOption({ label: 'Always open: talent pool (no project)' });
    await ops.getByLabel(/^Skills/).fill('clinical trials');
    for (const name of ['Upload CV', 'Personal details', 'Identity check', 'Contract']) {
      await ops.getByLabel(`${name} (minutes)`).fill('5');
    }
    await ops.getByRole('button', { name: 'Create job' }).click();
    await expect(ops.getByText('Always open: talent pool').first()).toBeVisible();
  });

  await test.step('ops opens the library and reuses the quiz on that job', async () => {
    await openMenuItem(ops, 'Assessments', 'More');
    await expect(ops.getByRole('heading', { name: 'Assessments', level: 1 })).toBeVisible();
    const card = ops
      .getByRole('listitem')
      .filter({ has: ops.getByRole('heading', { name: QUIZ }) });
    await expect(card).toContainText('Pass mark');
    await expect(card).toContainText('2');
    await card
      .getByRole('combobox', { name: `Reuse ${QUIZ} on another job` })
      .selectOption({ label: `${JOB} (talent pool)` });
    await card.getByRole('button', { name: `Reuse ${QUIZ}` }).click();
    await expect(card.getByText(`Added to ${JOB}.`, { exact: false })).toBeVisible();
    await expect(card.getByRole('link', { name: `${JOB} (talent pool)` })).toBeVisible();
  });

  await test.step('ops publishes the job', async () => {
    await openMenuItem(ops, 'Jobs', 'More');
    await ops.getByRole('link', { name: JOB }).first().click();
    await ops.getByRole('button', { name: 'Publish job' }).click();
    await expect(ops.getByText('The job is published.')).toBeVisible();
  });

  const expert = await context.newPage();
  await test.step('expert applies', async () => {
    await expert.goto(origin('expert') + '/sign-up');
    await expert.getByLabel(/^Full name/).fill(EXPERT.name);
    await expert.getByLabel(/^Email/).fill(EXPERT.email);
    await expert.getByLabel(/^Password/).fill(seedPassword);
    await expert.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
    await expert.getByRole('button', { name: 'Create account' }).click();
    await finishSetupLater(expert);
    await openMenuItem(expert, 'Opportunities', 'More');
    await expert.getByRole('link', { name: `View ${JOB}` }).click();
    await expert.getByRole('button', { name: 'Start application' }).click();
    await expect(expert.getByText('Your turn: upload your CV.')).toBeVisible();
    await expert.locator('input[type=file]').setInputFiles({
      name: 'evie-pool-cv.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Evie Pool\nMade-up CV\nSkills: clinical trials\n'),
    });
    await expert.getByRole('button', { name: 'Upload CV' }).click();
    await expect(
      expert.getByText('Your CV is saved. Applications will use this CV.'),
    ).toBeVisible();
    await expert.getByLabel(/^Legal name/).fill(EXPERT.name);
    await expert.getByLabel(/^Phone number/).fill('+442079460124');
    await expert.getByLabel(/^Country code/).fill('GB');
    await expert.getByLabel(/^Time zone/).selectOption('UTC');
    await expert.getByLabel(/^Hours available each week/).fill('20');
    await expert.getByRole('button', { name: 'Save details' }).click();
    await expert.getByRole('button', { name: 'Submit application' }).click();
    await expect(expert.getByText('Your turn: take the assessment.')).toBeVisible();
  });

  await test.step('expert takes the reused quiz', async () => {
    await expert.getByRole('button', { name: 'Open assessment' }).click();
    await expect(expert.getByRole('heading', { name: QUIZ })).toBeVisible();
    await expert.getByRole('button', { name: 'Start quiz' }).click();
    await expert.getByRole('radio', { name: 'Phase II', exact: true }).check();
    await expert.getByRole('button', { name: /^Question 2\b/ }).click();
    await expert.getByRole('radio', { name: 'Good Clinical Practice', exact: true }).check();
    await expert.getByRole('button', { name: 'Review answers' }).click();
    await expert.getByRole('button', { name: /^Submit revision \d+$/ }).click();
    await expert.getByRole('button', { name: 'Hand in' }).click();
    await expect(expert.getByText(/You passed|Passed/).first()).toBeVisible({ timeout: 30_000 });
  });

  await test.step('the library now counts the attempt', async () => {
    await openMenuItem(ops, 'Assessments', 'More');
    const card = ops
      .getByRole('listitem')
      .filter({ has: ops.getByRole('heading', { name: QUIZ }) });
    await expect(async () => {
      await ops.reload();
      await expect(card).toContainText('pass');
    }).toPass({ timeout: 45_000 });
  });
});
