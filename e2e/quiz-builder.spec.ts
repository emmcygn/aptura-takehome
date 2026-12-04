import { origin, seedPassword } from './runtime.js';
import { expect, finishSetupLater, openMenuItem, signIn, test } from './fixtures.js';

const JOB = 'Custom quiz claims reviewer';
const QUIZ = 'Claims accuracy check';
const PROJECT = 'Oncology trial protocol review';
const EXPERT = { name: 'Quinn Builder', email: 'quinn.builder@example.com' };

test.describe.configure({ retries: 0 });

test('ops publishes a job quiz and an expert passes it', async ({ context, page: ops }) => {
  test.setTimeout(180_000);
  let jobId = '';

  await test.step('ops creates the job', async () => {
    await signIn(ops, 'ops');
    // Ops lands on Projects, so open Jobs from More.
    await openMenuItem(ops, 'Jobs', 'More');
    await ops.getByRole('link', { name: 'New job' }).click();
    await ops.getByLabel(/^Title/).fill(JOB);
    await ops.getByLabel(/^Description/).fill('Review made-up insurance claims.');
    await ops
      .getByRole('combobox', { name: /^Project/ })
      .selectOption({ label: `${PROJECT} (active)` });
    await ops.getByLabel(/^Skills/).fill('claims review');
    for (const name of ['Upload CV', 'Personal details', 'Identity check', 'Contract']) {
      await ops.getByLabel(`${name} (minutes)`).fill('5');
    }
    // No library quiz: the job gets the one ops builds next.
    await ops.getByRole('button', { name: 'Create job' }).click();
    await expect(ops).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
    jobId = /\/jobs\/([0-9a-f-]{36})$/.exec(new URL(ops.url()).pathname)?.[1] ?? '';
    expect(jobId).toMatch(/^[0-9a-f-]{36}$/);
  });

  await test.step('ops builds and publishes the custom quiz', async () => {
    await ops.getByRole('link', { name: 'Build quiz' }).click();
    // Labels carry a required marker, so match the fields by accessible name.
    const field = (scope: typeof ops | ReturnType<typeof ops.getByRole>, name: string) =>
      scope.getByRole('textbox', { name, exact: true });
    await field(ops, 'Title').fill(QUIZ);
    await field(ops, 'Pass mark (%)').fill('70');
    for (let question = 1; question <= 3; question += 1) {
      const card = ops.getByRole('region', { name: `Question ${question}`, exact: true });
      await field(card, 'Question').fill(`Check number ${question}?`);
      await field(card, 'Option 1').fill(`Correct ${question}`);
      await field(card, 'Option 2').fill(`Wrong ${question}`);
    }
    await ops.getByRole('button', { name: 'Save draft' }).click();
    await expect(ops.getByText('Draft saved.')).toBeVisible();
    await ops.getByRole('button', { name: 'Publish quiz' }).click();
    await expect(ops.getByText('Quiz published.')).toBeVisible();
    await ops.getByRole('link', { name: 'Back to job' }).click();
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
    await expert.goto(`${origin('expert')}/opportunities/${jobId}`);
    await expect(expert.getByRole('heading', { name: JOB })).toBeVisible();
    await expert.getByRole('button', { name: 'Start application' }).click();
    await expect(expert.getByText('Your turn: upload your CV.')).toBeVisible();
    await expert.locator('input[type=file]').setInputFiles({
      name: 'quinn-builder-cv.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Quinn Builder\nMade-up CV\nSkills: claims review\n'),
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

  await test.step('expert takes and passes the custom quiz', async () => {
    await expert.getByRole('button', { name: 'Open assessment' }).click();
    await expect(expert.getByRole('heading', { name: QUIZ })).toBeVisible();
    await expert.getByRole('button', { name: 'Start quiz' }).click();
    for (let question = 1; question <= 3; question += 1) {
      await expert.getByRole('radio', { name: `Correct ${question}`, exact: true }).check();
      if (question < 3) {
        await expert
          .getByRole('button', { name: new RegExp(`^Question ${question + 1}\\b`) })
          .click();
      }
    }
    await expert.getByRole('button', { name: 'Review answers' }).click();
    await expert.getByRole('button', { name: /^Submit revision \d+$/ }).click();
    await expert.getByRole('button', { name: 'Hand in' }).click();
    await expect(expert.getByText(/You passed|Passed/).first()).toBeVisible({ timeout: 30_000 });
  });

  await test.step('ops sees the named result', async () => {
    await openMenuItem(ops, 'Experts in review', 'More');
    await ops
      .getByRole('row')
      .filter({ hasText: EXPERT.name })
      .or(ops.getByRole('listitem').filter({ hasText: EXPERT.name }))
      .getByRole('link', { name: /Review application/ })
      .first()
      .click();
    await expect(async () => {
      if (!(await ops.getByText(QUIZ, { exact: true }).isVisible())) await ops.reload();
      await expect(ops.getByText(QUIZ, { exact: true })).toBeVisible();
      await expect(ops.getByText('Score 100 / 100')).toBeVisible();
    }).toPass({ timeout: 45_000 });
  });
});
