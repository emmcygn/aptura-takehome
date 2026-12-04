import { expect, signIn, test } from './fixtures.js';

test('Theo skips his CV, finishes details, and stays on Home after reload', async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page, 'expert', { email: 'theo.marsh@example.com' });
  await expect(page).toHaveURL(/\/welcome$/);

  await page.getByRole('button', { name: 'Skip for now' }).click();
  const form = page.getByRole('form', { name: 'Your details' });
  await form.getByLabel(/^Full legal name/).fill('Theo Marsh');
  await form.getByLabel(/^Headline/).fill('Equity research analyst');
  await form.getByLabel(/^Main field/).selectOption('finance');
  await form.getByLabel(/^Country/).selectOption('GB');
  await form.getByLabel(/^Time zone/).selectOption('Europe/London');
  await form.getByLabel(/^Hours a week/).fill('15');
  await form.getByRole('button', { name: 'Save details' }).click();

  await page.getByRole('link', { name: 'Go to Home' }).click();
  await expect(page).toHaveURL(/\/home$/);
  await expect(page.getByText('Welcome, Theo')).toBeVisible();
  await page.reload();
  await expect(page).toHaveURL(/\/home$/);
  await expect(page.getByText('Welcome, Theo')).toBeVisible();
});
