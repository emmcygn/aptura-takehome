# Releasing the expert portal and ops app

The web stack provisions the buckets and distributions. This checkout has no web build or upload job. Use the corresponding `ExpertBucketName` and `ExpertDistributionId` or `OpsBucketName` and `OpsDistributionId` outputs from the web stack. Run the sequence independently for each site, with one publisher per site at a time.

1. Before the first release with these cache settings, wait for the CloudFront distribution update to finish. Keep the complete build artifact for rollback. Put version-specific files, including lazy-loaded chunks, at content-hashed paths under `assets/`. Reserve the application route paths below for navigation. Check that any reused hashed key contains the same bytes and has the expected metadata.
2. Upload the content-hashed files first, then any unversioned static files such as `robots.txt`. Stop if an upload fails. The asset behavior lets CloudFront cache an object for the lifetime declared in its metadata, up to one year. Mark only content-hashed files `immutable`.
3. After all files referenced by the new shell are available at their final keys, upload `index.html` last with `Cache-Control: no-cache, max-age=0, must-revalidate`. CloudFront disables edge caching for the default behavior, and the browser receives the shell's revalidation directive for direct and rewritten requests.
4. After publishing the shell, invalidate `/*` on that site's distribution and wait for completion. This clears cached `/`, `/index.html`, and older viewer URLs for SPA pages, including those cached under the previous policy. It also clears cached asset misses from before the upload. Verify the shell headers on `/`, `/index.html`, and a deep link. Verify a current and a previous hashed URL, a missing asset, and the site's API.

For a build at `./dist`, set `site_bucket` and `distribution_id` to the matching outputs and run these commands in order. The build must contain only content-hashed files in `dist/assets/`.

```sh
set -e

aws s3 cp ./dist/assets/ "s3://${site_bucket}/assets/" --recursive \
  --cache-control 'public, max-age=31536000, immutable'
aws s3 cp ./dist/ "s3://${site_bucket}/" --recursive \
  --exclude 'assets/*' --exclude 'index.html' \
  --cache-control 'no-cache, max-age=0, must-revalidate'
aws s3 cp ./dist/index.html "s3://${site_bucket}/index.html" \
  --content-type 'text/html; charset=utf-8' \
  --cache-control 'no-cache, max-age=0, must-revalidate'

invalidation_id=$(aws cloudfront create-invalidation \
  --distribution-id "$distribution_id" --paths '/*' --query 'Invalidation.Id' --output text)
aws cloudfront wait invalidation-completed \
  --distribution-id "$distribution_id" --id "$invalidation_id"
```

For rollback, use the saved build and the same sequence. Keep hashed files directly readable at their original keys for **at least 365 days after the last release using them stops being live**. This is the supported lifetime for tabs open across a release. Releases use uploads only and never prune. Automatic deletion of current objects is off. S3 expires noncurrent versions after 30 days, which is distinct from keeping the current object at each hashed key. Cleanup would require knowing the assets referenced by the live release, retained rollback builds, and every release that stopped being live within the last 365 days. The stack has no such inventory, so leave cleanup off.

## Navigation paths

The foundation frontend packages are stubs at this revision. The edge allowlists use the planned shell navigation and the deep links referenced in the repository. Keep each allowlist in `lib/web-stack.ts` and its handler tests aligned with the corresponding router before publishing it.

| Site   | Paths                                                                                                                                                   |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expert | `/`, `/sign-in`, `/sign-up`, `/jobs`, `/applications`, `/onboarding`, `/projects`, `/profile`, `/fake/identity/:ref`, `/fake/sign/:ref`                 |
| Ops    | `/`, `/sign-in`, `/jobs`, `/applicants`, `/applicants/:id`, `/applicants/:id/review`, `/assessments`, `/onboarding`, `/projects`, `/experts`, `/search` |

The allowlist accepts an optional trailing slash. A route parameter occupies one segment and can contain dots and percent-encoded characters. The edge passes malformed escapes, encoded separators and dot segments through to the origin. Missing objects return an origin error, typically HTTP 403 from the private S3 origin. `/api/*` continues to use the uncached API origin.
