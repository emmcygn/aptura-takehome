# Testing against real AWS

`pnpm test:aws` runs the existing blob and queue contract suites
(`packages/ports/src/blob.contract.test.ts`, `queue.contract.test.ts`) against
real S3 and SQS instead of MinIO and ElasticMQ. It is opt-in: `pnpm test` and CI
never run it.

## What it proves

MinIO and ElasticMQ are forgiving. Real AWS is not. This run checks that:

- A presigned PUT sent with the returned headers succeeds (an earlier bug put
  checksum params in the URL that real S3 rejects).
- The same URL with a different `Content-Type` gets 403, and a body of a
  different length is rejected.
- The presigned GET returns the stored bytes.
- SQS redelivers after a handler throws, and moves the job to the dead-letter
  queue after 5 receives.
- The adapters work with no static keys and no custom endpoint (default
  credential chain, virtual-hosted S3 URLs).

## What exists in the account (eu-west-2)

- Your own S3 test bucket (`<your-test-bucket>` below): private, objects expire after 1
  day, CORS for `localhost:5173` and `localhost:5174`. Set
  `APTURA_AWS_TEST_BUCKET` to its name. There's no default.
- IAM user `aptura-test`: `s3:GetObject/PutObject/DeleteObject/ListBucket` on
  that bucket, and `sqs:*` on `arn:aws:sqs:eu-west-2:<account-id>:aptura-test-*`.
  Every queue the tests create is therefore named `aptura-test-...`.

## Add the profile

Put the `aptura-test` user's keys in the shared AWS files (never in the repo):

```ini
# ~/.aws/credentials
[aptura-test]
aws_access_key_id = ...
aws_secret_access_key = ...

# ~/.aws/config
[profile aptura-test]
region = eu-west-2
```

Then run `APTURA_AWS_TEST_BUCKET=<your-test-bucket> pnpm test:aws`. The command forces `AWS_PROFILE=aptura-test` and
ignores `AWS_ACCESS_KEY_ID` and `AWS_ENDPOINT_URL*` from your shell. If the
profile is missing it stops straight away with one message saying so.

Expect about 2 minutes (the dead-letter tests wait for real redeliveries).

## Cost

A few hundred S3 and SQS requests per run: effectively zero (well inside the
free tier, and pennies at list price). No other AWS service is used.

## Clean up

Tests delete what they create: every object under a unique `cv/test-<uuid>/`
prefix and every queue, in `afterAll`, even on failure. If a run is killed
mid-way, some may be left behind.

Queues are named `aptura-test-jobs-<id>` and `aptura-test-dlq-<id>`. The test
user cannot list queues (`sqs:ListQueues` is not allowed), so find leftovers
with an admin identity and delete them with
`aws sqs delete-queue --queue-url <url>`. Idle queues cost nothing.

Stray objects expire after 1 day, or remove them now:

```sh
aws --profile aptura-test s3 rm "s3://$APTURA_AWS_TEST_BUCKET/cv/" --recursive
```
