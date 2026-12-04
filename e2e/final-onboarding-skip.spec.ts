import { expect, test } from './fixtures.js';
import { origin, seedPassword } from './runtime.js';

test('a new expert skips their CV, finishes details, and stays on Home after reload', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const name = 'Tess Skip';
  await page.goto(origin('expert') + '/sign-up');
  await page.getByLabel(/^Full name/).fill(name);
  await page.getByLabel(/^Email/).fill(`tess.skip.${Date.now()}@example.com`);
  await page.getByLabel(/^Password/).fill(seedPassword);
  await page.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/\/welcome$/);

  await page.getByRole('button', { name: 'Skip for now' }).click();
  const form = page.getByRole('form', { name: 'Your details' });
  await form.getByLabel(/^Full legal name/).fill(name);
  await form.getByLabel(/^Headline/).fill('Equity research analyst');
  await form.getByLabel(/^Main field/).selectOption('finance');
  await form.getByLabel(/^Country/).selectOption('GB');
  await form.getByLabel(/^Time zone/).selectOption('Europe/London');
  await form.getByLabel(/^Hours a week/).fill('15');
  await form.getByRole('button', { name: 'Save details' }).click();

  await page.getByRole('link', { name: 'Go to Home' }).click();
  await expect(page).toHaveURL(/\/home$/);
  await expect(page.getByText('Welcome, Tess')).toBeVisible();
  await page.reload();
  await expect(page).toHaveURL(/\/home$/);
  await expect(page.getByText('Welcome, Tess')).toBeVisible();
});
