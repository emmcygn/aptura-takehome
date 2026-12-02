import type { Page } from '@playwright/test';
import { origin } from './runtime.js';
import { expect, signIn, test } from './fixtures.js';

/*
 * Experts are a long-term relationship: they tell us when they can't work, and ops
 * stops asking. A seeded past expert is on the Bring back list, says "Not available
 * right now" on their profile, and drops off the list. Someone else stays on it.
 */
const TAMSIN = { name: 'Tamsin Vale', email: 'tamsin.vale@example.com' };
// Niko Arlen is "Do not re-staff" in the quality seed, so he is never on Bring back.
const STAYS = 'Liora Venn';

test.describe.configure({ retries: 0 });

async function openBringBack(ops: Page) {
  const dormant = (response: { url(): string }) =>
    new URL(response.url()).pathname === '/api/trpc/projects.dormant';
  // Let the first list load before changing the filter, so its request is not cancelled.
  const first = ops.waitForResponse(dormant);
  await ops.goto(origin('ops') + '/bring-back');
  await first;
  // The seeded past project ended 20 days ago.
  const filtered = ops.waitForResponse(dormant);
  await ops.getByLabel('Away for at least (days)').fill('7');
  await filtered;
  await expect(ops.getByRole('checkbox', { name: `Choose ${STAYS}` })).toBeVisible();
}

test('an expert who is not available drops out of Bring back', async ({ context, page: ops }) => {
  test.setTimeout(120_000);

  await test.step('ops sees the expert on Bring back', async () => {
    await signIn(ops, 'ops');
    await openBringBack(ops);
    await expect(ops.getByRole('checkbox', { name: `Choose ${TAMSIN.name}` })).toBeVisible();
  });

  const expert = await context.newPage();
  await test.step('the expert says they are not available right now', async () => {
    await signIn(expert, 'expert', TAMSIN);
    await expert.goto(origin('expert') + '/profile/availability');
    const card = expert.getByRole('form', { name: 'Availability' });
    await card.getByRole('checkbox', { name: /Not available right now/ }).check();
    await card.getByLabel(/Back on/).fill('2027-03-01');
    await card.getByRole('button', { name: 'Save availability' }).click();
    await expect(card.getByText('Availability saved.')).toBeVisible();
  });

  await test.step('ops no longer sees them on Bring back', async () => {
    await openBringBack(ops);
    await expect(ops.getByRole('checkbox', { name: `Choose ${TAMSIN.name}` })).toHaveCount(0);
  });
});
