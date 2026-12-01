# Releasing the expert portal and ops app

The web stack provisions the buckets and distributions. This checkout has no web build or upload job. Use the corresponding `ExpertBucketName` and `ExpertDistributionId` or `OpsBucketName` and `OpsDistributionId` outputs from the web stack. Run the sequence independently for each site, with one publisher per site at a time.

1. Before the first release with these cache settings, wait for the CloudFront distribution update to finish. Keep the complete build artifact for rollback. Put version-specific files, including lazy-loaded chunks, at content-hashed paths under `assets/`. Verify the artifact uses the file layout below. Check that any reused hashed key contains the same bytes and has the expected metadata.
2. Upload the content-hashed files first, then any unversioned static files such as `robots.txt`. Stop if an upload fails. The asset behavior lets CloudFront cache an object for the lifetime declared in its metadata, up to one year. Mark only content-hashed files `immutable`.
3. After all files referenced by the new shell are available at their final keys, upload `index.html` last with `Cache-Control: no-cache, max-age=0, must-revalidate`. CloudFront disables edge caching for the default behavior, and the browser receives the shell's revalidation directive for direct and rewritten requests.
4. After publishing the shell, invalidate `/*` on that site's distribution and wait for completion. This clears cached `/`, `/index.html`, and older viewer URLs for SPA pages, including those cached under the previous policy. It also clears cached asset misses from before the upload. Verify the shell headers on `/`, `/index.html`, and a deep link. Open an unknown page and verify the app's not-found view. Verify a current and a previous hashed URL, a missing asset, an allowed root file with no object, and the site's API.

For a build at `./dist`, set `site_bucket` and `distribution_id` to the matching outputs and run these commands in order. All files in `dist/assets/` must be content-hashed.

```sh
set -e

aws s3 cp ./dist/assets/ "s3://${site_bucket}/assets/" --recursive \
  --cache-control 'public, max-age=31536000, immutable'
aws s3 cp ./dist/ "s3://${site_bucket}/" --recursive \
  --exclude '*' --include 'favicon.ico' --include 'robots.txt' \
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

## File layout and navigation

Both sites serve `/assets/*` and the exact root files `/index.html`, `/favicon.ico`, and `/robots.txt` from S3. Both app builds currently ship the HTML entry and bundled files under `assets/`. The favicon and robots files are optional. Missing objects return an origin error, typically HTTP 403 from the private S3 origin. `/api/*` uses the uncached API origin.

The app release checks validate the written files against Vite's bundle. Before publishing, check the output locations too. In both `apps/expert/release-check.ts` and `apps/ops/release-check.ts`, add a path check in the recursive `writeBundle` file validation. Accept files whose relative path starts with `assets/` or equals `index.html`, `favicon.ico`, or `robots.txt`. Reject every other path, including files emitted by Vite or a plugin. Keep the existing checks for bundle membership and file contents.

For other valid `GET` and `HEAD` paths, CloudFront serves `/index.html` and the app router handles the URL, including unknown pages. New pages need no edge configuration. Dots, valid percent-encoded characters, and a trailing slash are accepted. The exact paths `/api` and `/assets` fall under this navigation rule. Paths with malformed escapes, encoded separators, control characters, dot segments, or repeated slashes pass through when they reach the rewrite function.
