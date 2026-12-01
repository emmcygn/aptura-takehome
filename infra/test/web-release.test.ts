import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const runbook = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const release = runbook.split('```sh\n')[1]?.split('\n```')[0];
if (!release) throw new Error('Expected the release commands in the infra runbook');

function runRelease(site: 'expert' | 'ops', keepRootFile?: 'robots.txt' | 'favicon.ico') {
  const cwd = mkdtempSync(join(tmpdir(), 'aptura-web-release-'));
  try {
    mkdirSync(join(cwd, 'dist', 'assets'), { recursive: true });
    writeFileSync(join(cwd, 'dist', 'index.html'), '');
    if (keepRootFile) writeFileSync(join(cwd, 'dist', keepRootFile), '');
    const mock = `
site_bucket=${site}-test-bucket
distribution_id=${site}-test-distribution
rollback=${keepRootFile ? 'yes' : 'no'}
aws() {
  printf '%s\\n' "$*" >> aws-calls
  case "$1 $2" in
    'cloudfront create-invalidation') printf '%s\\n' "$6-invalidation" ;;
  esac
}
`;
    execFileSync('/bin/sh', ['-s'], { cwd, input: mock + release, timeout: 5000 });
    return readFileSync(join(cwd, 'aws-calls'), 'utf8').trim().split('\n');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

it.each(['expert', 'ops'] as const)(
  'publishes the %s shell only after asset invalidation completes',
  (site) => {
    const bucket = `s3://${site}-test-bucket`;
    const distribution = `--distribution-id ${site}-test-distribution`;
    expect(runRelease(site)).toEqual([
      `s3 cp ./dist/assets/ ${bucket}/assets/ --recursive --cache-control public, max-age=31536000, immutable`,
      `s3 cp ./dist/ ${bucket}/ --recursive --exclude * --include favicon.ico --include robots.txt --cache-control no-cache, max-age=0, must-revalidate`,
      `cloudfront create-invalidation ${distribution} --paths /assets/* --query Invalidation.Id --output text`,
      `cloudfront wait invalidation-completed ${distribution} --id /assets/*-invalidation`,
      `s3 cp ./dist/index.html ${bucket}/index.html --content-type text/html; charset=utf-8 --cache-control no-cache, max-age=0, must-revalidate`,
      `cloudfront create-invalidation ${distribution} --paths /* --query Invalidation.Id --output text`,
      `cloudfront wait invalidation-completed ${distribution} --id /*-invalidation`,
    ]);
  },
);

it.each([
  ['expert', 'favicon.ico', 'robots.txt'],
  ['ops', 'robots.txt', 'favicon.ico'],
] as const)(
  'removes only the absent %s root file after publishing the rollback shell',
  (site, keep, remove) => {
    const calls = runRelease(site, keep);
    const deletion = `s3 rm s3://${site}-test-bucket/${remove}`;
    expect(calls.filter((call) => call.startsWith('s3 rm '))).toEqual([deletion]);
    const shell = calls.findIndex((call) => call.startsWith('s3 cp ./dist/index.html '));
    expect(shell).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf(deletion)).toBeGreaterThan(shell);
    expect(calls.at(-2)).toContain('--paths /* ');
    expect(calls.at(-1)).toContain('--id /*-invalidation');
    expect(calls.indexOf(deletion)).toBeLessThan(calls.length - 2);
  },
);
