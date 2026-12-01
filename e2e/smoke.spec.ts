import type { Locator, Page } from '@playwright/test';
import {
  accountEmails,
  expect,
  openSignIn,
  seededAccount,
  signIn,
  signOut,
  submitSignIn,
  test,
} from './fixtures.js';
import { origin, type App } from './runtime.js';

const apps = {
  expert: {
    product: 'Aptura Expert portal',
    pages: [
      ['/opportunities', 'Opportunities'],
      ['/applications', 'My applications'],
      ['/onboarding', 'Onboarding'],
      ['/projects', 'Projects'],
      ['/profile', 'Profile'],
      ['/assessments', 'My assessments'],
    ],
  },
  ops: {
    product: 'Aptura Operations',
    pages: [
      ['/jobs', 'Jobs'],
      ['/applicants', 'Applicants'],
      ['/assessments', 'Assessments'],
      ['/onboarding', 'Onboarding'],
      ['/projects', 'Projects'],
      ['/experts', 'Experts'],
      ['/search', 'Search'],
    ],
  },
} as const satisfies Record<
  App,
  { product: string; pages: readonly (readonly [string, string])[] }
>;

const sites = ['expert', 'ops'] as const;
const otherApp = (app: App) => (app === 'expert' ? 'ops' : 'expert');
const authMe = (url: URL) => url.pathname === '/api/trpc/auth.me';
const signInRequest = (url: URL) => url.pathname === '/api/trpc/auth.signIn';
const primaryName = { expert: 'Amara Okafor', ops: 'Olivia Park' } as const;
interface BackObservation {
  documentId: string;
  persisted: boolean | null;
  revealedAfterSignOut: boolean;
}

declare global {
  interface Window {
    e2eBackObservation?: BackObservation;
  }
}

const denied = 'The email or password is incorrect.';

const heading = (page: Page, name: string) =>
  page.getByRole('main').getByRole('heading', { name, exact: true, level: 1 });
const nav = (page: Page) => page.getByRole('navigation', { name: 'Main', exact: true });

async function expectPage(page: Page, app: App, [path, title]: readonly [string, string]) {
  await expect(page).toHaveURL(origin(app) + path);
  await expect(heading(page, title)).toBeVisible();
  await expect(page).toHaveTitle(`${title} | ${apps[app].product}`);
  await expect(page.getByRole('status').filter({ hasText: /^Loading / })).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
}

async function expectNoOverflow(page: Page) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(375);
}

function navLink(menu: Locator, path: string, title: string) {
  return menu
    .getByRole('link', { name: new RegExp(`^${title}(?: \\d+)?$`) })
    .and(menu.locator(`a[href="${path}"]`));
}

for (const app of sites) {
  for (const [index, email] of accountEmails[app].entries()) {
    test(`${app} seed account ${index + 1} is accepted only in its own app`, async ({
      page,
      health,
    }) => {
      const other = otherApp(app);
      health.allowResponse(other, '/api/trpc/auth.signIn', 401);
      await openSignIn(page, other);
      const refused = page.waitForResponse((response) => signInRequest(new URL(response.url())));
      await submitSignIn(page, { email });
      expect((await refused).status()).toBe(401);
      await expect(page.getByRole('alert').getByText(denied, { exact: true })).toBeVisible();
      await expect(page).toHaveURL(origin(other) + '/sign-in');
      await expect(page.getByRole('banner')).toBeHidden();
      await signIn(page, app, { email });
      await expectPage(page, app, apps[app].pages[0]);
    });
  }

  for (const width of [1440, 375]) {
    test.describe(`${app} at ${width}px`, () => {
      test.use({ viewport: { width, height: 900 } });

      test('opens every menu page and direct link, and renders a not-found page', async ({
        page,
      }) => {
        const { pages, product } = apps[app];
        const mobile = width === 375;
        const menuButton = page.getByRole('button', { name: 'Open menu', exact: true });
        const close = page.getByRole('button', { name: 'Close menu', exact: true });
        const dialog = page.getByRole('dialog', { name: product });
        const menu = nav(page);
        await openSignIn(page, app);
        if (mobile) await expectNoOverflow(page);
        await submitSignIn(page, seededAccount(app));
        await expectPage(page, app, pages[0]);

        const expectCurrent = async (path: string, title: string) => {
          if (mobile) await menuButton.press('Enter');
          await expect(navLink(menu, path, title)).toHaveAttribute('aria-current', 'page');
          await expect(
            menu.getByRole('link').and(menu.locator('[aria-current="page"]')),
          ).toHaveCount(1);
          if (mobile) {
            await page.keyboard.press('Escape');
            await expect(dialog).toBeHidden();
            await expect(menuButton).toBeFocused();
          }
        };

        for (const [index, [path, title]] of pages.entries()) {
          await test.step(title, async () => {
            if (mobile) {
              await menuButton.press('Enter');
              await expect(close).toBeFocused();
              for (let i = 0; i <= index; i++) await page.keyboard.press('Tab');
              const destination = navLink(menu, path, title);
              await expect(destination).toBeFocused();
              await page.keyboard.press('Enter');
              await expect(dialog).toBeHidden();
            } else {
              await navLink(menu, path, title).click();
            }
            await expectPage(page, app, [path, title]);
            await expectCurrent(path, title);
            if (mobile) await expectNoOverflow(page);

            await page.goto(origin(app) + path);
            await expectPage(page, app, [path, title]);
            await expectCurrent(path, title);
            if (mobile) await expectNoOverflow(page);
          });
        }

        await page.goto(origin(app) + '/missing-smoke-page');
        await expectPage(page, app, ['/missing-smoke-page', 'Page not found']);
        await expect(page.getByText('We could not find that page.')).toBeVisible();
        if (mobile) await expectNoOverflow(page);
      });

      test('returns to a private link and signs out across two tabs', async ({ page, context }) => {
        const privatePage = apps[app].pages[1];
        await page.goto(origin(app) + privatePage[0]);
        await expect(heading(page, 'Sign in')).toBeVisible();
        await expect
          .poll(() => new URL(page.url()).searchParams.get('returnTo'))
          .toBe(privatePage[0]);
        await submitSignIn(page, seededAccount(app));
        await expectPage(page, app, privatePage);

        const second = await context.newPage();
        await second.goto(origin(app) + privatePage[0]);
        await expectPage(second, app, privatePage);
        await signOut(second, primaryName[app]);
        await expect(heading(second, 'Sign in')).toBeVisible();
        await page.bringToFront();
        await expect(heading(page, 'Sign in')).toBeVisible();
        await expect(heading(page, privatePage[1])).toBeHidden();
        if (width === 375) await expectNoOverflow(page);
      });
    });
  }

  test(`${app} keeps typing and focus during delayed session verification`, async ({ page }) => {
    await openSignIn(page, app);
    const email = page.getByRole('textbox', { name: /^Email\b/ });
    const { promise: started, resolve: markStarted } = Promise.withResolvers<void>();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    await page.route(authMe, async (route) => {
      markStarted();
      await released;
      await route.continue();
    });
    await email.click();
    const response = page.waitForResponse((reply) => authMe(new URL(reply.url())));
    try {
      // A deterministic window-focus check while the browser stays on the real form.
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await started;
      await page.keyboard.type(seededAccount(app).email);
      await expect(email).toHaveValue(seededAccount(app).email);
      await expect(email).toBeFocused();
    } finally {
      release();
    }
    expect((await response).ok()).toBe(true);
    await expect(email).toHaveValue(seededAccount(app).email);
    await expect(email).toBeFocused();
    await submitSignIn(page, seededAccount(app));
    await expectPage(page, app, apps[app].pages[0]);
  });

  test(`${app} explains an initial connection failure and recovers on retry`, async ({
    page,
    health,
  }) => {
    health.allowAbort(app, '/api/trpc/auth.me', 'net::ERR_INTERNET_DISCONNECTED');
    const api = (url: URL) => url.pathname.startsWith('/api/');
    await page.route(api, (route) => route.abort('internetdisconnected'));
    const [path, title] = apps[app].pages[1];
    await page.goto(origin(app) + path);
    await expect(
      page.getByText('We could not connect. Check your connection and try again.'),
    ).toBeVisible();
    await page.unroute(api);
    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    await expect(heading(page, 'Sign in')).toBeVisible();
    await submitSignIn(page, seededAccount(app));
    await expectPage(page, app, [path, title]);
  });

  test(`${app} protects the private document when going Back after sign-out`, async ({
    page,
    context,
  }, info) => {
    const [path, title] = apps[app].pages[0];
    const away = origin(otherApp(app)) + '/sign-in';

    await page.addInitScript(
      ({ appOrigin, privatePath, privateTitle }) => {
        if (location.origin !== appOrigin) return;
        const observation: BackObservation = {
          documentId: crypto.randomUUID(),
          persisted: null,
          revealedAfterSignOut: false,
        };
        window.e2eBackObservation = observation;
        const check = () => {
          if (location.pathname !== privatePath || !localStorage.getItem('e2e-check-signed-out'))
            return;
          const privateHeading = [...document.querySelectorAll('main h1')].find(
            (element) => element.textContent === privateTitle,
          );
          if (privateHeading?.checkVisibility({ visibilityProperty: true })) {
            observation.revealedAfterSignOut = true;
          }
        };
        new MutationObserver(check).observe(document, {
          subtree: true,
          childList: true,
          attributes: true,
        });
        window.addEventListener('pagehide', () => {
          observation.persisted = null;
        });
        window.addEventListener('pageshow', (event) => {
          observation.persisted = event.persisted;
          check();
        });
      },
      { appOrigin: origin(app), privatePath: path, privateTitle: title },
    );

    const read = async () => {
      await page.waitForFunction(() => {
        const observation = window.e2eBackObservation;
        return observation !== undefined && observation.persisted !== null;
      });
      const observation = await page.evaluate(() => window.e2eBackObservation);
      if (!observation) throw new Error('Back navigation observation was lost');
      return observation;
    };

    const back = async (phase: 'signed in' | 'signed out', previous: string) => {
      await page.goBack({ waitUntil: 'commit' });
      // pageshow follows the navigation commit. Wait for a visible app state before
      // classifying the result, including when the router replaces the signed-out URL.
      await expect(heading(page, phase === 'signed in' ? title : 'Sign in')).toBeVisible();
      const result = await read();
      expect(result.persisted).toBe(result.documentId === previous);
      const outcome = result.persisted ? 'restored from BFCache' : 'loaded a new document';
      info.annotations.push({ type: 'Back navigation', description: `${phase}: ${outcome}` });
      console.log(`${app} Back navigation (${phase}): ${outcome}`);
      return result;
    };

    await signIn(page, app);
    await expectPage(page, app, [path, title]);
    // Start from a private document navigation so Back exercises the document lifecycle.
    await page.reload();
    await expectPage(page, app, [path, title]);
    const initial = await read();

    await page.goto(away);
    await expect(heading(page, 'Sign in')).toBeVisible();
    const restored = await back('signed in', initial.documentId);
    await expectPage(page, app, [path, title]);

    await page.goto(away);
    const otherTab = await context.newPage();
    await otherTab.goto(origin(app) + path);
    await expectPage(otherTab, app, [path, title]);
    await signOut(otherTab, primaryName[app]);
    await expect(heading(otherTab, 'Sign in')).toBeVisible();
    await otherTab.evaluate(() => localStorage.setItem('e2e-check-signed-out', '1'));
    await page.bringToFront();
    const signedOut = await back('signed out', restored.documentId);
    expect(signedOut.revealedAfterSignOut).toBe(false);
    await expect(heading(page, title)).toBeHidden();
    await expect(nav(page)).toBeHidden();
  });
}

test('expert and ops sessions coexist in one browser context', async ({ page, context }) => {
  await signIn(page, 'expert');
  const ops = await context.newPage();
  await signIn(ops, 'ops');
  await expectPage(ops, 'ops', apps.ops.pages[0]);
  await page.bringToFront();
  await page.reload();
  await expectPage(page, 'expert', apps.expert.pages[0]);
  await signOut(page, primaryName.expert);
  await expect(heading(page, 'Sign in')).toBeVisible();
  await ops.bringToFront();
  await ops.reload();
  await expectPage(ops, 'ops', apps.ops.pages[0]);
});
