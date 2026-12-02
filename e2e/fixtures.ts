import { expect, test as base, type Page, type Request } from '@playwright/test';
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
  allowAbort(request: Request, error: `net::ERR_${string}`): void;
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
      const expectedAborts = new WeakMap<Request, string>();
      const permittedConsole = new Map<string, number>();
      const networkConsole: string[] = [];
      const pageIds = new WeakMap<Page, number>();
      let nextPageId = 0;
      const consoleKey = (page: Page, url: string, error: string) =>
        `${pageIds.get(page)} ${url} ${error}`;

      const watch = (page: Page) => {
        pageIds.set(page, ++nextPageId);
        page.on('pageerror', () => errors.push('Uncaught page exception'));
        page.on('console', (message) => {
          if (message.type() !== 'error') return;
          const url = message.location().url;
          const match =
            /^Failed to load resource: (?:the server responded with a status of (\d{3})\b|(net::ERR_[A-Z_]+)$)/.exec(
              message.text(),
            );
          if (match?.[1] && expectedResponses.has(`${resourceKey(url)} ${match[1]}`)) return;
          if (match?.[2]) {
            // Chromium may log the failure before Playwright emits requestfailed.
            networkConsole.push(consoleKey(page, url, match[2]));
          } else {
            errors.push('Unexpected browser console error');
          }
        });
      };
      context.on('page', watch);
      for (const page of context.pages()) watch(page);
      context.on('requestfinished', (request) => expectedAborts.delete(request));
      context.on('requestfailed', (request) => {
        const error = request.failure()?.errorText;
        const allowed = expectedAborts.get(request);
        expectedAborts.delete(request);
        if (error && error === allowed) {
          const key = consoleKey(request.frame().page(), request.url(), error);
          permittedConsole.set(key, (permittedConsole.get(key) ?? 0) + 1);
        } else {
          // Only the path: the query can hold the request's data.
          errors.push(
            `Unexpected failed ${request.resourceType()} request: ${request.method()} ${resourceKey(request.url())} ${error ?? 'unknown error'}`,
          );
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
      const assertClean = () => {
        const allowance = new Map(permittedConsole);
        const unexpected = networkConsole.filter((key) => {
          const count = allowance.get(key) ?? 0;
          allowance.set(key, count - 1);
          return count <= 0;
        });
        expect(
          [...errors, ...unexpected.map(() => 'Unexpected browser console error')],
          'Browser health',
        ).toEqual([]);
      };
      await use({
        allowResponse: (app, path, status) =>
          expectedResponses.add(`${origin(app)}${path} ${status}`),
        allowAbort: (request, error) => expectedAborts.set(request, error),
        assertClean,
      });
      assertClean();
    },
    { auto: true },
  ],
});
