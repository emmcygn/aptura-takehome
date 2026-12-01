import { expect, test as base, type Page } from '@playwright/test';
import { SEED_EMAILS } from '../packages/db/src/seed.js';
import { origin, seedPassword, type App } from './runtime.js';

export { expect };

export const accountEmails: Readonly<Record<App, readonly string[]>> = {
  expert: SEED_EMAILS.experts,
  ops: SEED_EMAILS.ops,
};

export type SeededAccount = { email: string; password?: string };

export function seededAccount(app: App, index = 0): SeededAccount {
  const email = accountEmails[app][index];
  if (email === undefined) throw new Error(`Seed account ${index + 1} is missing for ${app}`);
  return { email, password: seedPassword };
}

export async function openSignIn(page: Page, app: App) {
  await page.goto(origin(app) + '/sign-in');
  await expect(page.getByRole('heading', { name: 'Sign in', level: 1 })).toBeVisible();
  await expect(page.getByRole('textbox', { name: /^Email\b/ })).toBeEditable();
}

export async function submitSignIn(page: Page, account: SeededAccount) {
  await page.getByRole('textbox', { name: /^Email\b/ }).fill(account.email);
  await page.getByLabel(/^Password\b/).fill(account.password ?? seedPassword);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

export async function signIn(page: Page, app: App, account = seededAccount(app)) {
  await openSignIn(page, app);
  await submitSignIn(page, account);
  await expect(page.getByRole('banner')).toBeVisible();
}

export async function signOut(page: Page, accountName: string) {
  await page.getByRole('banner').getByRole('button', { name: accountName, exact: true }).click();
  await page.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
}

export interface BrowserHealth {
  allowResponse(app: App, path: `/${string}`, status: number): void;
  allowAbort(app: App, path: `/${string}`, error: `net::ERR_${string}`): void;
  assertClean(): void;
}

function resourceKey(value: string) {
  const url = URL.parse(value);
  return url ? url.origin + url.pathname : '';
}

export const test = base.extend<{ health: BrowserHealth }>({
  health: [
    async ({ context }, use) => {
      const errors: string[] = [];
      // Chromium can request a default favicon. Neither app declares one.
      const expectedResponses = new Set<string>(
        (['expert', 'ops'] as const).map((app) => `${origin(app)}/favicon.ico 404`),
      );
      const expectedAborts = new Set<string>([
        // Both apps cancel auth.me on visibility loss and pagehide.
        ...(['expert', 'ops'] as const).map(
          (app) => `${origin(app)}/api/trpc/auth.me net::ERR_ABORTED`,
        ),
      ]);
      const watch = (page: Page) => {
        page.on('pageerror', () => errors.push('Uncaught page exception'));
        page.on('console', (message) => {
          if (message.type() !== 'error') return;
          const resource = resourceKey(message.location().url);
          const match =
            /^Failed to load resource: (?:the server responded with a status of (\d{3})\b|(net::ERR_[A-Z_]+)$)/.exec(
              message.text(),
            );
          if (
            (match?.[1] && expectedResponses.has(`${resource} ${match[1]}`)) ||
            (match?.[2] && expectedAborts.has(`${resource} ${match[2]}`))
          )
            return;
          errors.push('Unexpected browser console error');
        });
      };
      context.on('page', watch);
      for (const page of context.pages()) watch(page);
      context.on('requestfailed', (request) => {
        const error = request.failure()?.errorText;
        if (!expectedAborts.has(`${resourceKey(request.url())} ${error}`)) {
          errors.push(`Unexpected failed ${request.resourceType()} request`);
        }
      });
      context.on('response', (response) => {
        const status = response.status();
        if (status >= 400 && !expectedResponses.has(`${resourceKey(response.url())} ${status}`)) {
          errors.push(
            `Unexpected HTTP ${status} response for ${response.request().resourceType()}`,
          );
        }
      });
      const assertClean = () => expect(errors, 'Browser health').toEqual([]);
      await use({
        allowResponse: (app, path, status) =>
          expectedResponses.add(`${origin(app)}${path} ${status}`),
        allowAbort: (app, path, error) => expectedAborts.add(`${origin(app)}${path} ${error}`),
        assertClean,
      });
      assertClean();
    },
    { auto: true },
  ],
});
