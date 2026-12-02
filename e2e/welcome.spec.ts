import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { origin, seedPassword } from './runtime.js';

/*
 * The guided setup at /welcome: a new expert adds a CV and the details the rest of the journey
 * needs, then lands on Home with their next action. The server decides when it's finished.
 */

const CV = [
  'Made-up CV for an end-to-end check.',
  'Clinical pharmacologist working on oncology trials since 2014.',
  'Skills: clinical trials, pharmacovigilance, protocol review.',
].join('\n');

async function signUp(page: Page, name: string, email: string) {
  await page.goto(origin('expert') + '/sign-up');
  await page.getByLabel(/^Full name/).fill(name);
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(seedPassword);
  await page.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/\/welcome$/);
  await expect(page.getByRole('heading', { name: 'Add your CV' })).toBeVisible();
}

async function uploadCv(page: Page, file: string) {
  await page.locator('input[type=file]').setInputFiles({
    name: file,
    mimeType: 'text/plain',
    buffer: Buffer.from(CV),
  });
  await page.getByRole('button', { name: 'Upload CV' }).click();
  await expect(page.getByText(/^Your CV is saved\. We’re reading it now/)).toBeVisible();
  // Focus moves to the next step's button, so keyboard users don't have to look for it.
  await expect(page.getByRole('button', { name: 'Next: your details' })).toBeFocused();
}

async function fillDetails(page: Page, name: string) {
  const form = page.getByRole('form', { name: 'Your details' });
  await form.getByLabel(/^Full legal name/).fill(name);
  await form.getByLabel(/^Headline/).fill('Clinical pharmacologist, oncology trials');
  await form.getByLabel(/^Main field/).selectOption('healthcare');
  await form.getByLabel(/^Country/).selectOption('GB');
  await form.getByLabel(/^Time zone/).selectOption('UTC');
  await form.getByLabel(/^Hours a week/).fill('10');
  await form.getByLabel(/^Phone number/).fill('+44 20 7946 0101');
  await form.getByRole('radio', { name: 'At most once a week' }).check();
}

test('a new expert sets up in two steps and lands on Home with a next action', async ({ page }) => {
  test.setTimeout(120_000);
  const tag = Date.now().toString(36);
  const name = 'Wren Example';

  await test.step('sign-up opens the guided setup', async () => {
    await signUp(page, name, `wren.${tag}@example.com`);
    await expect(page.getByText('Step 1 of 2: Your CV (0 of 2 done)')).toBeVisible();
  });

  await test.step('step 1: upload a made-up CV and move on while it is read', async () => {
    await uploadCv(page, 'wren-example-cv.txt');
    await page.getByRole('button', { name: 'Next: your details' }).click();
    await expect(page.getByRole('heading', { name: 'Your details' })).toBeFocused();
    await expect(page.getByText('Step 2 of 2: Your details (1 of 2 done)')).toBeVisible();
  });

  await test.step('step 2: a missing field is announced, then the details are saved', async () => {
    await page.getByRole('button', { name: 'Save and finish' }).click();
    await expect(page.getByRole('alert').filter({ hasText: /^Check the/ })).toBeVisible();
    await fillDetails(page, name);
    await page.getByRole('button', { name: 'Save and finish' }).click();
    await expect(page.getByRole('heading', { name: 'You’re set up' })).toBeFocused();
  });

  await test.step('Home shows the next action and no setup banner', async () => {
    await page.getByRole('link', { name: 'Go to Home' }).click();
    await expect(page).not.toHaveURL(/\/welcome$/);
    const actions = page.getByTestId('pending-actions');
    await expect(
      actions.getByRole('heading', { name: 'Apply to your first project' }),
    ).toBeVisible();
    await expect(page.getByTestId('finish-setup')).toHaveCount(0);
  });

  await test.step('a reload stays on Home', async () => {
    const home = page.url();
    await page.reload();
    await expect(page.getByTestId('pending-actions')).toBeVisible();
    expect(page.url()).toBe(home);
  });
});

test('an expert who leaves half-way comes back to step 2', async ({ page, context }) => {
  test.setTimeout(120_000);
  const tag = Date.now().toString(36);
  const name = 'Ash Example';

  await test.step('add a CV, then finish later', async () => {
    await signUp(page, name, `ash.${tag}@example.com`);
    await uploadCv(page, 'ash-example-cv.txt');
    await page.getByRole('button', { name: 'I’ll finish later' }).click();
    await expect(page).not.toHaveURL(/\/welcome$/);
    await expect(
      page.getByRole('heading', { name: 'Finish setting up (1 of 2 done)' }),
    ).toBeVisible();
  });

  await test.step('the banner resumes at the details step', async () => {
    await page.getByRole('link', { name: /^Finish setting up: add your details/ }).click();
    await expect(page).toHaveURL(/\/welcome$/);
    await expect(page.getByRole('heading', { name: 'Your details' })).toBeVisible();
    await expect(page.getByText('Step 2 of 2: Your details (1 of 2 done)')).toBeVisible();
  });

  await test.step('a new visit to Home sends the expert back to step 2', async () => {
    const later = await context.newPage();
    await later.goto(origin('expert') + '/');
    await expect(later).toHaveURL(/\/welcome$/);
    await expect(later.getByRole('heading', { name: 'Your details' })).toBeVisible();
    await later.close();
  });

  await test.step('the profile page stays open while setup is unfinished', async () => {
    await page.goto(origin('expert') + '/profile');
    await expect(page).toHaveURL(/\/profile$/);
  });
});
