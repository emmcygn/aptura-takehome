import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { origin } from './runtime.js';
import { expect, signIn, test } from './fixtures.js';

/*
 * The intake gateway from the ops Sources page: a webhook test-send is
 * accepted and merged by the dedup job; a bad one is quarantined with reasons;
 * ops fixes it and replays it. Every name and address here is made up.
 */
const tag = Array.from(randomBytes(6), (byte) => String.fromCharCode(97 + (byte % 26))).join('');
const FIRST = `Quillon${tag}`;
const EMAIL = `quillon.${tag}@example.com`;

const good = [
  {
    name: { prefix: 'Dr.', given: FIRST, family: 'Example' },
    emails: [EMAIL],
    jobs: [
      { organization: 'Riverside Oncology Institute', title: 'Medical oncologist', current: true },
    ],
    specialties: ['oncology'],
    consent: { lawfulBasis: 'legitimate_interest' },
  },
  {
    name: { full: `${FIRST} Example, MD` },
    emails: [EMAIL.toUpperCase()],
    phones: ['+1 (202) 555-0147'],
    consent: { lawfulBasis: 'legitimate_interest' },
  },
];
const bad = {
  name: { given: `Hollis${tag}`, family: 'Example' },
  emails: [`hollis.${tag}@`],
  phones: ['call me maybe'],
  favouriteColour: 'teal',
  consent: { lawfulBasis: 'legitimate_interest' },
};
const fixed = {
  name: { given: `Hollis${tag}`, family: 'Example' },
  emails: [`hollis.${tag}@example.com`],
  consent: { lawfulBasis: 'legitimate_interest' },
};

async function send(ops: Page, payload: unknown) {
  await ops.getByLabel('Payload (JSON)').fill(JSON.stringify(payload, null, 2));
  await ops.getByRole('button', { name: 'Send test' }).click();
}

/** The short IDs the last test send printed, in order. */
async function sentIds(ops: Page, count: number): Promise<string[]> {
  const items = ops.getByRole('list', { name: 'Test send results' }).locator(':scope > li');
  await expect(items).toHaveCount(count);
  const ids: string[] = [];
  for (const text of await items.allInnerTexts()) {
    const match = /Record ([0-9a-f]{8})/.exec(text);
    if (!match?.[1]) throw new Error('no record ID in the test-send result');
    ids.push(match[1]);
  }
  return ids;
}

/** Waits for the worker: refreshes until the record's row in Recent intake shows `text`. */
async function expectRecent(ops: Page, id: string, text: string) {
  await expect
    .poll(
      async () => {
        await ops.getByRole('button', { name: 'Refresh' }).click();
        return ops.getByRole('row').filter({ hasText: id }).filter({ hasText: text }).count();
      },
      // A previous intake spec can own this minute's dedup job. Its end-of-minute sweep
      // deliberately picks up later imports, which can take just over a minute.
      { timeout: 75_000, intervals: [1_000, 2_000] },
    )
    .toBe(1);
}

test.describe.configure({ retries: 0 });

test('a webhook test send is accepted and merged; a bad one is quarantined, fixed and replayed', async ({
  page: ops,
}) => {
  test.setTimeout(180_000);
  await signIn(ops, 'ops');
  await ops.goto(origin('ops') + '/sources');
  await expect(ops.getByRole('table', { name: 'Intake sources' })).toBeVisible();
  await expect(ops.getByLabel('Source', { exact: true })).toHaveValue('webhook');

  await test.step('test-send two records for one person through the webhook source', async () => {
    await send(ops, good);
    await expect(ops.getByText('Sent: 2 queued.')).toBeVisible();
    const [first, second] = await sentIds(ops, 2);
    // The worker imports both into Prospects, and the dedup job merges them on email.
    await expectRecent(ops, first!, 'Merged');
    await expectRecent(ops, second!, 'Merged');
  });

  await test.step('a bad record is quarantined with machine-readable reasons', async () => {
    await send(ops, bad);
    await expect(ops.getByText('Sent: 1 quarantined.')).toBeVisible();
    const results = ops.getByRole('list', { name: 'Test send results' });
    await expect(results.getByText('unknown_field at favouriteColour')).toBeVisible();
    await expect(results.getByText('email_invalid at emails.0')).toBeVisible();
    await expect(results.getByText('phone_invalid at phones.0')).toBeVisible();
  });

  await test.step('ops fixes it in the quarantine and replays it', async () => {
    const [id] = await sentIds(ops, 1);
    const fix = ops.getByLabel(`Fix record ${id!}`);
    await expect(fix).toContainText(`Hollis${tag}`);
    await fix.fill(JSON.stringify(fixed, null, 2));
    await ops.getByRole('button', { name: `Replay record ${id!}` }).click();
    await expect(ops.getByText(`Record ${id!} replayed and accepted.`)).toBeVisible();
    await expect(ops.getByLabel(`Fix record ${id!}`)).toHaveCount(0);
    await expectRecent(ops, id!, 'imported');
  });
});
