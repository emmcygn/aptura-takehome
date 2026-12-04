import { mkdir } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { expect, signOut, submitSignIn, test } from './fixtures.js';
import { origin, seedPassword } from './runtime.js';

const INES = { email: 'ines.castillo@example.com' };
const shots = 'test-results/final-expert-home';

async function capture(page: Page, name: string) {
  await mkdir(shots, { recursive: true });
  for (const viewport of [
    { label: 'desktop-1440', width: 1440, height: 900 },
    { label: 'mobile-375', width: 375, height: 812 },
  ]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        ),
      )
      .toBe(true);
    await expect
      .poll(() =>
        page.evaluate(() =>
          [
            ...(document
              .getElementById('setup-steps-heading')
              ?.closest('section')
              ?.querySelectorAll<HTMLElement>('*') ?? []),
          ]
            .filter(
              (element) =>
                element.getClientRects().length > 0 &&
                element.scrollWidth > element.clientWidth + 1,
            )
            .map((element) => element.dataset.testid ?? element.tagName.toLowerCase()),
        ),
      )
      .toEqual([]);
    await expect(page.getByRole('button', { name: /(?:Earlier|Later) setup steps/ })).toHaveCount(
      0,
    );
    await page.screenshot({ path: `${shots}/${name}-${viewport.label}.png`, fullPage: true });
  }
}

async function finishTheoWelcome(page: Page) {
  await expect(page).toHaveURL(/\/welcome$/);
  await page.locator('input[type=file]').setInputFiles({
    name: 'theo-marsh-cv.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from(
      'Theo Marsh\nEquity research analyst\nDCF modelling and financial analysis',
    ),
  });
  await page.getByRole('button', { name: 'Upload CV' }).click();
  await page.getByRole('button', { name: 'Next: your details' }).click();
  const form = page.getByRole('form', { name: 'Your details' });
  await form.getByLabel(/^Full legal name/).fill('Theo Marsh');
  await form.getByLabel(/^Headline/).fill('Equity research analyst');
  await form.getByLabel(/^Main field/).selectOption('finance');
  await form.getByLabel(/^Country/).selectOption('GB');
  await form.getByLabel(/^Time zone/).selectOption('Europe/London');
  await form.getByLabel(/^Hours a week/).fill('15');
  await form.getByLabel(/^Phone number/).fill('+44 20 7946 0198');
  await form.getByRole('radio', { name: 'At most once a week' }).check();
  await form.getByRole('button', { name: 'Save and finish' }).click();
  await page.getByRole('link', { name: 'Go to Home' }).click();
}

async function signUpTheo(page: Page) {
  await page.goto(origin('expert') + '/sign-up');
  await page.getByLabel(/^Full name/).fill('Theo Marsh');
  await page.getByLabel(/^Email/).fill(`theo.home.${Date.now()}@example.com`);
  await page.getByLabel(/^Password/).fill(seedPassword);
  await page.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  await page.getByRole('button', { name: 'Create account' }).click();
}

test('Theo and Ines see the get-ready home and earnings story', async ({ page }) => {
  test.setTimeout(180_000);

  // A fresh Theo-shaped account keeps this journey independent of the seeded demo account.
  await signUpTheo(page);
  await finishTheoWelcome(page);
  await expect(page.getByText('Welcome, Theo')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'ID check' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Bank details' })).toBeVisible();
  await expect(page.getByRole('banner').getByRole('link', { name: /£0.*up to/ })).toBeVisible();
  await capture(page, 'theo-home');
  await page
    .getByRole('banner')
    .getByRole('link', { name: /£0.*up to/ })
    .click();
  await expect(page.getByRole('heading', { name: 'Earnings', level: 1 })).toBeVisible();
  await capture(page, 'theo-earnings');

  await page.setViewportSize({ width: 1280, height: 900 });
  await signOut(page, 'Theo Marsh');
  await expect(page.getByRole('textbox', { name: /^Email\b/ })).toBeEditable({ timeout: 15_000 });
  await submitSignIn(page, INES);
  await expect(page.getByRole('banner')).toBeVisible();
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await expect(page).toHaveURL(/\/home$/);
  await expect(page.getByText('Welcome back, Ines')).toBeVisible();
  await expect(page.getByText('Needs refreshing')).toHaveCount(2);
  await expect(page.getByRole('heading', { name: 'Financial model evaluation' })).toBeVisible();
  await expect(page.getByText('£1,240 paid')).toBeVisible();
  await expect(
    page.getByRole('banner').getByRole('link', { name: /£1,240.*up to £2,610/ }),
  ).toBeVisible();
  await capture(page, 'ines-home');
  await page.goto(new URL('/earnings', page.url()).href);
  await expect(page.getByRole('heading', { name: 'Earnings', level: 1 })).toBeVisible();
  await expect(page.getByText('£1,240', { exact: true }).first()).toBeVisible();
  await capture(page, 'ines-earnings');
});
