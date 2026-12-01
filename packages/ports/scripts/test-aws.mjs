// `pnpm test:aws`: run the blob and queue contract suites against real AWS.
// Fails fast with one message if the `aptura-test` profile is missing.
import { spawnSync } from 'node:child_process';
import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';

const PROFILE = 'aptura-test';
const REGION = 'eu-west-2';
const BUCKET = process.env.APTURA_AWS_TEST_BUCKET;

const env = { ...process.env };
// Make sure only the aptura-test profile is used, never keys or endpoints left in the shell.
for (const name of [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_ENDPOINT_URL',
  'AWS_ENDPOINT_URL_S3',
  'AWS_ENDPOINT_URL_SQS',
]) {
  delete env[name];
}
Object.assign(env, {
  AWS_PROFILE: PROFILE,
  AWS_REGION: REGION,
  AWS_DEFAULT_REGION: REGION,
  APTURA_AWS_TEST: '1',
  APTURA_AWS_TEST_BUCKET: BUCKET,
});

function fail(message) {
  console.error(`\ntest:aws: ${message}\n`);
  process.exit(1);
}

// No default: bucket names are shared by everyone on AWS, so a guessed one could be someone else's.
if (!BUCKET) {
  fail(
    'set APTURA_AWS_TEST_BUCKET to the name of your own test bucket. See docs/testing-against-aws.md.',
  );
}

const missingProfile =
  `AWS credentials for profile "${PROFILE}" were not found. Add a [${PROFILE}] profile ` +
  `to ~/.aws/credentials (aws_access_key_id, aws_secret_access_key) and ~/.aws/config ` +
  `(region = ${REGION}). See docs/testing-against-aws.md.`;

Object.assign(process.env, env);
for (const name of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']) {
  delete process.env[name];
}

const client = new S3Client({ region: REGION });
try {
  await client.config.credentials();
} catch {
  fail(missingProfile);
}
try {
  await client.send(new HeadBucketCommand({ Bucket: BUCKET }));
} catch (error) {
  const status = error?.$metadata?.httpStatusCode;
  if (status === 403 || status === 401 || error?.name === 'CredentialsProviderError') {
    fail(
      `Profile "${PROFILE}" resolved but AWS refused it for bucket ${BUCKET} (HTTP ${status ?? 'n/a'}). ` +
        `Check the keys in the profile belong to the aptura-test IAM user. See docs/testing-against-aws.md.`,
    );
  }
  fail(`Could not reach bucket ${BUCKET}: ${error?.name ?? 'error'} (HTTP ${status ?? 'n/a'}).`);
}

const result = spawnSync('pnpm', ['exec', 'vitest', 'run', '-c', 'vitest.aws.config.ts'], {
  stdio: 'inherit',
  env,
});
process.exit(result.status ?? 1);
