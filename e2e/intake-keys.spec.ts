import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { origin } from './runtime.js';
import { expect, signIn, test } from './fixtures.js';

/*
 * Partner keys end to end: ops makes a webhook key on the Sources page and
 * copies the shown-once secret; a partner runs `pnpm intake:push` with it
 * against the local API; the records arrive and the dedup job merges them;
 * ops revokes the key, and the next push is refused with a 401. Every name
 * and address here is made up.
 */

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const tag = Array.from(randomBytes(6), (byte) => String.fromCharCode(97 + (byte % 26))).join('');
const EMAIL = `wilhelmina.${tag}@example.com`;

const records = (suffix: string) => ({
  schemaVersion: 1,
  records: [
    {
      sourceRecordId: `partner-${tag}-${suffix}-1`,
      payload: {
        name: { prefix: 'Dr.', given: `Wilhelmina${tag}`, family: 'Example' },
        emails: [EMAIL],
        specialties: ['oncology'],
        consent: { lawfulBasis: 'legitimate_interest' },
      },
    },
    {
      sourceRecordId: `partner-${tag}-${suffix}-2`,
      payload: {
        name: { full: `Wilhelmina${tag} Example, MD` },
        emails: [EMAIL.toUpperCase()],
        consent: { lawfulBasis: 'legitimate_interest' },
      },
    },
  ],
});

interface PushResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The test helper: runs the real CLI as a partner would, with the key in its environment. */
async function push(key: { keyId: string; secret: string }, file: string): Promise<PushResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [
        '--import',
        'tsx',
        'apps/api/src/modules/outreach/intake/cli/main.ts',
        '--source',
        'webhook',
        '--file',
        file,
        '--url',
        origin('api'),
        '--wait',
        '45',
      ],
      {
        cwd: repoRoot,
        env: {
          // Only what the CLI needs: no app env reaches it, just the key.
          // eslint-disable-next-line no-restricted-properties
          PATH: process.env.PATH ?? '',
          APTURA_INTAKE_KEY_ID: key.keyId,
          APTURA_INTAKE_KEY_SECRET: key.secret,
        },
        timeout: 90_000,
      },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 99;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

/** Merged webhook rows in Recent intake, after a refresh. */
async function mergedWebhookRows(ops: Page) {
  await ops.getByRole('button', { name: 'Refresh', exact: true }).click();
  return ops
    .getByRole('table', { name: 'Recent intake' })
    .getByRole('row')
    .filter({ hasText: 'webhook' })
    .filter({ hasText: 'Merged' })
    .count();
}

test.describe.configure({ retries: 0 });

test('ops makes a partner key, the CLI pushes with it, records merge, and a revoked key gets a 401', async ({
  page: ops,
}) => {
  test.setTimeout(240_000);
  const dir = await mkdtemp(join(tmpdir(), 'aptura-intake-keys-'));
  try {
    await signIn(ops, 'ops');
    await ops.goto(origin('ops') + '/sources');
    // An empty DataTable is a labelled group; with rows it is a labelled table.
    const keysTable = ops.getByLabel('Keys for Webhook (signed JSON)', { exact: true });
    await expect(keysTable).toBeVisible();

    const name = `Example partner ${tag}`;
    let key: { keyId: string; secret: string };
    await test.step('ops creates a webhook key and sees the secret once', async () => {
      await ops.getByRole('button', { name: 'Create key for Webhook (signed JSON)' }).click();
      const create = ops.getByRole('dialog', { name: /New key for Webhook/ });
      await create.getByLabel('Key name').fill(name);
      await create.getByRole('button', { name: 'Create key' }).click();
      const shown = ops.getByRole('dialog', { name: 'Copy the secret now' });
      await expect(shown).toBeVisible();
      key = {
        keyId: await shown.getByLabel('Key ID').inputValue(),
        secret: await shown.getByLabel('Secret').inputValue(),
      };
      expect(key.keyId).toMatch(/^ik_[0-9a-f]{24}$/);
      expect(key.secret).toMatch(/^iks_[A-Za-z0-9_-]{43}$/);
      await shown.getByRole('button', { name: 'I have saved the secret' }).click();
      await expect(shown).toHaveCount(0);
      // Gone for good: the table shows the key ID and a hint, never the secret.
      const row = keysTable.getByRole('row').filter({ hasText: name });
      await expect(row).toContainText(key.keyId);
      await expect(row).toContainText('active');
      await expect(ops.getByText(key.secret)).toHaveCount(0);
    });

    await test.step('the CLI pushes with the key; the records arrive and merge', async () => {
      const before = await mergedWebhookRows(ops);
      const file = join(dir, 'first.json');
      await writeFile(file, JSON.stringify(records('a')));
      const result = await push(key!, file);
      expect(result.stderr).toBe('');
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('accepted     2');
      expect(result.stdout).toContain('merged       2');
      expect(result.stdout + result.stderr).not.toContain(key!.secret);
      // The page shows both records in Recent intake, merged into one person.
      await expect
        .poll(() => mergedWebhookRows(ops), { timeout: 60_000, intervals: [1_000, 2_000] })
        .toBeGreaterThanOrEqual(before + 2);
      // The key's row shows it was used.
      await ops.reload();
      const row = keysTable.getByRole('row').filter({ hasText: name });
      // Expires is "Never"; Last used now has a time.
      await expect(row).toContainText(' UTC');
    });

    await test.step('ops revokes the key; the next push gets a 401', async () => {
      await ops.getByRole('button', { name: `Revoke ${name}` }).click();
      await ops.getByRole('alertdialog').getByRole('button', { name: 'Revoke key' }).click();
      await expect(ops.getByText(`Revoked ${name}.`)).toBeVisible();
      await expect(keysTable.getByRole('row').filter({ hasText: name })).toContainText('revoked');

      const file = join(dir, 'second.json');
      await writeFile(file, JSON.stringify(records('b')));
      const result = await push(key!, file);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('401 key_invalid');
      expect(result.stdout + result.stderr).not.toContain(key!.secret);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
