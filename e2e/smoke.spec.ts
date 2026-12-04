import type { Locator, Page, Request } from '@playwright/test';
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

/** [path, page title, menu label, menu group]. A page with no group is a top-level link. */
type MenuPage = readonly [path: string, title: string, label: string, group?: string];

const apps = {
  expert: {
    product: 'Aptura Expert portal',
    pages: [
      ['/home', 'Home', 'Home'],
      ['/earnings', 'Earnings', 'Earnings'],
      ['/profile', 'Profile', 'Profile'],
      ['/opportunities', 'Opportunities', 'Opportunities', 'More'],
      ['/applications', 'My applications', 'Applications', 'More'],
      ['/onboarding', 'Onboarding', 'Onboarding', 'More'],
      ['/projects', 'Projects', 'Projects and invites', 'More'],
      ['/assessments', 'My assessments', 'Assessments', 'More'],
    ],
    // A page with sibling tabs, and the tab the walk follows.
    tab: {
      from: ['/profile', 'Profile'],
      bar: 'Profile',
      to: ['/profile/availability', 'Availability'],
    },
  },
  ops: {
    product: 'Aptura Operations',
    pages: [
      // The first page is where ops lands after sign-in.
      ['/projects', 'Projects', 'Projects'],
      ['/onboarding', 'Who is stuck', 'Who is stuck'],
      ['/search', 'Search', 'Experts'],
      ['/payouts', 'Payouts', 'Payouts'],
      ['/sourcing', 'Sourcing', 'Sourcing overview', 'More'],
      ['/sourcing?tab=duplicates', 'Sourcing', 'Duplicates', 'More'],
      ['/applicants', 'Experts in review', 'Experts in review', 'More'],
      ['/jobs', 'Jobs', 'Jobs', 'More'],
      ['/assessments', 'Assessments', 'Assessments', 'More'],
      ['/sources', 'Sources', 'Sources and keys', 'More'],
      ['/prospects', 'Prospects', 'Prospects', 'More'],
      ['/outreach', 'Outreach', 'Outreach', 'More'],
      ['/bring-back', 'Bring back', 'Bring back', 'More'],
      ['/quality', 'Quality', 'Quality reviews', 'More'],
      ['/quality/rubrics', 'Assessment rubrics', 'Quality rubrics', 'More'],
      ['/quality/eval', 'AI assessor eval suite', 'Quality eval', 'More'],
      ['/about-demo', 'About this demo', 'About this demo', 'More'],
    ],
    tab: {
      from: ['/assessments', 'Assessments'],
      bar: 'Assessments',
      to: ['/assessments/held', 'Held results'],
    },
  },
} as const satisfies Record<
  App,
  {
    product: string;
    pages: readonly MenuPage[];
    tab: { from: readonly [string, string]; bar: string; to: readonly [string, string] };
  }
>;

const sites = ['expert', 'ops'] as const;
const otherApp = (app: App) => (app === 'expert' ? 'ops' : 'expert');
const authMe = (url: URL) => url.pathname === '/api/trpc/auth.me';
const signInRequest = (url: URL) => url.pathname === '/api/trpc/auth.signIn';
const accountNames = {
  expert: [
    'Amara Okafor',
    'Benedikt Larsen',
    'Chiara Romano',
    'Dev Malhotra',
    'Elena Petrova',
    'Farid Haddad',
    'Grace Nakamura',
    'Hugo Almeida',
    'Ines Castillo',
    'Jonas Weber',
    'Keiko Tanaka',
    'Farid H. Haddad',
    'Liora Venn',
  ],
  ops: ['Olivia Park', 'Marcus Reid'],
} as const;
/*
 * Amara (expert 1) has no CV or details yet, so the guided setup at /welcome opens instead of
 * Home. The page-by-page checks sign in as Benedikt (expert 2), whose setup is finished.
 */
const primaryIndex = { expert: 1, ops: 0 } as const;
const primaryAccount = (app: App) => seededAccount(app, primaryIndex[app]);
const primaryName = {
  expert: accountNames.expert[primaryIndex.expert],
  ops: accountNames.ops[primaryIndex.ops],
} as const;
const setupUnfinished: Readonly<Record<App, readonly number[]>> = { expert: [0], ops: [] };
const WELCOME = ['/welcome', 'Welcome to Aptura'] as const;
const privateShell = (page: Page) => page.locator('[data-private-page]');

async function awaitVerification(page: Page, app: App) {
  await page.evaluate(async (site) => {
    // auth.me is read and checked inside this lock. A queued acquisition followed
    // by a render lets the completed verification update the form.
    await navigator.locks.request(`aptura:${site}:session-change`, () => undefined);
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  }, app);
}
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

const heading = (page: Page, name: string) =>
  page.getByRole('main').getByRole('heading', { name, exact: true, level: 1 });
const nav = (page: Page) => page.getByRole('navigation', { name: 'Main', exact: true });

async function expectPage(
  page: Page,
  app: App,
  [path, title]: readonly [string, string, ...unknown[]],
) {
  await expect(page).toHaveURL(origin(app) + path);
  await expect(heading(page, title)).toBeVisible();
  await expect(page).toHaveTitle(`${title} | ${apps[app].product}`);
  await expect(page.getByRole('status').filter({ hasText: /^Loading / })).toHaveCount(0);
  // A page can keep an empty alert, so screen readers announce text added to it later.
  await expect(page.getByRole('alert').filter({ hasText: /\S/ })).toHaveCount(0);
}

async function expectSeedLanding(
  page: Page,
  app: App,
  [path, title]: readonly [string, string, ...unknown[]],
) {
  await expect(page).toHaveURL(origin(app) + path);
  await expect(heading(page, title)).toBeVisible();
  await expect(page).toHaveTitle(`${title} | ${apps[app].product}`);
  await expect(page.getByRole('status').filter({ hasText: /^Loading / })).toHaveCount(0);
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
  // The hand-written accounts. The made-up experts after them share the same sign-in.
  const named = accountEmails[app].slice(0, accountNames[app].length);
  for (const [index, email] of named.entries()) {
    test(`${app} seed account ${index + 1} is accepted only in its own app`, async ({
      page,
      health,
    }) => {
      const other = otherApp(app);
      health.allowResponse(other, '/api/trpc/auth.signIn', 403);
      // The expert home's to-do list reads offers and proof; an expert with no
      // onboarding yet (Jonas) gets 403 there, which only leaves those cards out.
      if (app === 'expert') {
        for (const read of ['onboarding.myOffers', 'onboarding.myProof']) {
          health.allowResponse('expert', `/api/trpc/${read}`, 403);
        }
      }
      await openSignIn(page, other);
      const refused = page.waitForResponse((response) => signInRequest(new URL(response.url())));
      await submitSignIn(page, { email });
      expect((await refused).status()).toBe(403);
      const alert = page.getByRole('alert');
      await expect(
        alert.getByText(`This is an ${app} account. Sign in at the ${app} app.`, { exact: true }),
      ).toBeVisible();
      await expect(alert.getByRole('link', { name: `Go to the ${app} app` })).toHaveAttribute(
        'href',
        origin(app),
      );
      await expect(page).toHaveURL(origin(other) + '/sign-in');
      await expect(page.getByRole('banner')).toBeHidden();
      await signIn(page, app, { email });
      // This case proves account routing and identity. Earlier destructive journeys may have
      // intentionally changed the account's landing-page notices (for example, pool removal).
      await expectSeedLanding(
        page,
        app,
        setupUnfinished[app].includes(index) ? WELCOME : apps[app].pages[0],
      );
      const name = accountNames[app][index];
      if (name === undefined) throw new Error('Expected name for this seed account');
      const account = page.getByRole('banner').getByRole('button', { name, exact: true });
      await account.click();
      await expect(page.getByRole('menu')).toContainText(email);
      await page.keyboard.press('Escape');
      const me = await page.request.get(origin(app) + '/api/trpc/auth.me');
      expect(me.ok()).toBe(true);
      expect(await me.json()).toMatchObject({
        result: { data: { user: { email, fullName: name, role: app } } },
      });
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
        await submitSignIn(page, primaryAccount(app));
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

        // The first menu item also needs a click that changes the route.
        await page.goto(origin(app) + pages[1][0]);
        await expectPage(page, app, pages[1]);
        const tabTo = async (target: Locator) => {
          for (let i = 0; i < 60; i++) {
            if (await target.evaluate((element) => element === document.activeElement)) break;
            await page.keyboard.press('Tab');
          }
          await expect(target).toBeFocused();
        };
        for (const [path, title, label, group] of pages as readonly MenuPage[]) {
          await test.step(title, async () => {
            // A closed group hides its links. Open it the way a person would.
            const heading =
              group === undefined
                ? undefined
                : menu.getByRole('button', { name: new RegExp(`^${group}(?: \\d+)?$`) });
            if (mobile) {
              await menuButton.press('Enter');
              await expect(close).toBeFocused();
              if (heading && (await heading.getAttribute('aria-expanded')) === 'false') {
                await tabTo(heading);
                await page.keyboard.press('Enter');
                await expect(heading).toHaveAttribute('aria-expanded', 'true');
              }
              await tabTo(navLink(menu, path, label));
              await page.keyboard.press('Enter');
              await expect(dialog).toBeHidden();
            } else {
              if (heading && (await heading.getAttribute('aria-expanded')) === 'false') {
                await heading.click();
              }
              await navLink(menu, path, label).click();
            }
            await expectPage(page, app, [path, title]);
            await expectCurrent(path, label);
            if (mobile) await expectNoOverflow(page);

            await page.goto(origin(app) + path);
            await expectPage(page, app, [path, title]);
            await expectCurrent(path, label);
            if (mobile) await expectNoOverflow(page);
          });
        }

        await test.step('sibling tabs', async () => {
          const { from, bar, to } = apps[app].tab;
          await page.goto(origin(app) + from[0]);
          await expectPage(page, app, from);
          const tabs = page.getByRole('navigation', { name: bar, exact: true });
          await tabs.getByRole('link', { name: to[1], exact: true }).click();
          await expectPage(page, app, to);
          await expect(tabs.getByRole('link', { name: to[1], exact: true })).toHaveAttribute(
            'aria-current',
            'page',
          );
          // The menu still marks the item that owns the tab.
          await expectCurrent(from[0], from[1]);
          if (mobile) await expectNoOverflow(page);
        });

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
        await submitSignIn(page, primaryAccount(app));
        await expectPage(page, app, privatePage);

        const second = await context.newPage();
        await second.bringToFront();
        await second.goto(origin(app) + privatePage[0]);
        await expectPage(second, app, privatePage);
        // Keep the receiving tab ready while the writer comes to the front.
        // This makes the cross-tab notification itself responsible for covering it.
        await second.evaluate(() => {
          window.addEventListener('focus', (event) => event.stopImmediatePropagation(), true);
          document.addEventListener(
            'visibilitychange',
            (event) => event.stopImmediatePropagation(),
            true,
          );
        });
        await page.bringToFront();
        await awaitVerification(page, app);
        await expect(privateShell(second)).toBeVisible();
        await signOut(page, primaryName[app]);
        await expect(privateShell(second)).toBeHidden();
        await expect(heading(page, 'Sign in')).toBeVisible();
        await expect(heading(second, 'Sign in')).toBeVisible();
        if (width === 375) await expectNoOverflow(second);
      });
    });
  }

  test(`${app} keeps typing and focus during delayed session verification`, async ({ page }) => {
    await openSignIn(page, app);
    const email = page.getByRole('textbox', { name: /^Email\b/ });
    const { promise: started, resolve: markStarted } = Promise.withResolvers<Request>();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    await page.route(
      authMe,
      async (route) => {
        markStarted(route.request());
        await released;
        await route.continue();
      },
      { times: 1 },
    );
    await email.click();
    let response: Promise<unknown>;
    try {
      // A deterministic window-focus check while the browser stays on the real form.
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      const request = await started;
      response = page.waitForEvent('requestfinished', (finished) => finished === request);
      await page.keyboard.type(primaryAccount(app).email);
      await expect(email).toHaveValue(primaryAccount(app).email);
      await expect(email).toBeFocused();
    } finally {
      release();
    }
    const request = await started;
    await response;
    expect((await request.response())?.ok()).toBe(true);
    await awaitVerification(page, app);
    await expect(email).toHaveValue(primaryAccount(app).email);
    await expect(email).toBeFocused();
    await submitSignIn(page, primaryAccount(app));
    await expectPage(page, app, apps[app].pages[0]);
  });

  test(`${app} explains an initial connection failure and recovers on retry`, async ({
    page,
    health,
  }) => {
    const failed = page.waitForEvent('requestfailed', (request) => authMe(new URL(request.url())));
    await page.route(
      authMe,
      async (route) => {
        health.allowAbort(route.request(), 'net::ERR_INTERNET_DISCONNECTED');
        await route.abort('internetdisconnected');
      },
      { times: 1 },
    );
    const [path, title] = apps[app].pages[1];
    await page.goto(origin(app) + path);
    await expect(
      page.getByText('We could not connect. Check your connection and try again.'),
    ).toBeVisible();
    expect((await failed).failure()?.errorText).toBe('net::ERR_INTERNET_DISCONNECTED');
    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    await expect(heading(page, 'Sign in')).toBeVisible();
    await submitSignIn(page, primaryAccount(app));
    await expectPage(page, app, [path, title]);
  });

  test(`${app} covers the private shell on pagehide and a persisted pageshow`, async ({
    page,
    health,
  }) => {
    // Pagehide and a persisted pageshow cover the shell and end the document's requests on
    // purpose. Only requests running at the first pagehide, or started after it, may abort.
    const running = new Set<Request>();
    let covering = false;
    page.on('request', (request) => {
      running.add(request);
      if (covering) health.allowAbort(request, 'net::ERR_ABORTED');
    });
    page.on('requestfinished', (request) => running.delete(request));
    page.on('requestfailed', (request) => running.delete(request));
    await signIn(page, app, primaryAccount(app));
    await expectPage(page, app, apps[app].pages[0]);
    await expect(privateShell(page)).toBeVisible();

    covering = true;
    for (const request of running) health.allowAbort(request, 'net::ERR_ABORTED');
    const coveredOnHide = await page.evaluate(() => {
      const shell = document.querySelector<HTMLElement>('[data-private-page]');
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      return (
        shell?.hidden &&
        shell.inert &&
        !shell.checkVisibility() &&
        document.body.hasAttribute('data-private-covered')
      );
    });
    expect(coveredOnHide).toBe(true);

    const restore = () =>
      page.evaluate(() =>
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
      );
    await restore();
    await expect(privateShell(page)).toBeVisible();

    // Start the restore from a visible shell to exercise pageshow's own cover.
    const { promise: started, resolve: markStarted } = Promise.withResolvers<Request>();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    await page.route(
      authMe,
      async (route) => {
        markStarted(route.request());
        await released;
        await route.continue();
      },
      { times: 1 },
    );
    let finished: Promise<Request>;
    try {
      await restore();
      const request = await started;
      finished = page.waitForEvent('requestfinished', (reply) => reply === request);
      await expect(privateShell(page)).toBeHidden();
      await expect(privateShell(page)).toHaveAttribute('inert', '');
      await expect(page.locator('body')).toHaveAttribute('data-private-covered', '');
    } finally {
      release();
    }
    expect((await (await finished).response())?.ok()).toBe(true);
    await expect(privateShell(page)).toBeVisible();
  });

  test(`${app} protects the private document when going Back after sign-out`, async ({
    page,
    context,
  }, info) => {
    const [path, title] = apps[app].pages[0];
    const away = otherApp(app);

    await page.addInitScript((appOrigin) => {
      if (location.origin !== appOrigin) return;
      const observation: BackObservation = {
        documentId: crypto.randomUUID(),
        persisted: null,
        revealedAfterSignOut: false,
      };
      window.e2eBackObservation = observation;
      const check = () => {
        if (!localStorage.getItem('e2e-check-signed-out')) return;
        // Include the shell, all its descendants and portals outside the app root.
        const content = document.querySelectorAll(
          '[data-private-page], [data-private-page] *, [role="dialog"], [role="alertdialog"], [role="menu"]',
        );
        if (
          [...content].some((element) =>
            element.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
          )
        )
          observation.revealedAfterSignOut = true;
      };
      new MutationObserver(check).observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
      });
      const onFrame = () => {
        check();
        if (!observation.revealedAfterSignOut) requestAnimationFrame(onFrame);
      };
      requestAnimationFrame(onFrame);
      window.addEventListener('pagehide', () => {
        observation.persisted = null;
      });
      window.addEventListener('pageshow', (event) => {
        observation.persisted = event.persisted;
        check();
      });
    }, origin(app));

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

    await signIn(page, app, primaryAccount(app));
    await expectPage(page, app, [path, title]);
    // Start from a private document navigation so Back exercises the document lifecycle.
    await page.reload();
    await expectPage(page, app, [path, title]);
    const initial = await read();

    await openSignIn(page, away);
    const restored = await back('signed in', initial.documentId);
    await expectPage(page, app, [path, title]);

    await openSignIn(page, away);
    const otherTab = await context.newPage();
    await otherTab.bringToFront();
    await otherTab.goto(origin(app) + path);
    await expectPage(otherTab, app, [path, title]);
    await signOut(otherTab, primaryName[app]);
    await expect(heading(otherTab, 'Sign in')).toBeVisible();
    await otherTab.evaluate(() => localStorage.setItem('e2e-check-signed-out', '1'));
    await page.bringToFront();
    await awaitVerification(page, away);
    const signedOut = await back('signed out', restored.documentId);
    expect(signedOut.revealedAfterSignOut).toBe(false);
    await expect(privateShell(page)).toBeHidden();
    await expect(nav(page)).toBeHidden();
  });
}

test('expert and ops sessions coexist in one browser context', async ({ page, context }) => {
  await signIn(page, 'expert', primaryAccount('expert'));
  const ops = await context.newPage();
  await ops.bringToFront();
  await signIn(ops, 'ops');
  await expectPage(ops, 'ops', apps.ops.pages[0]);
  await page.bringToFront();
  await awaitVerification(page, 'expert');
  await page.reload();
  await expectPage(page, 'expert', apps.expert.pages[0]);
  await signOut(page, primaryName.expert);
  await expect(heading(page, 'Sign in')).toBeVisible();
  await ops.bringToFront();
  await awaitVerification(ops, 'ops');
  await ops.reload();
  await expectPage(ops, 'ops', apps.ops.pages[0]);
});
