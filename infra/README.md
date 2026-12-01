# Releasing the expert portal and ops app

The web stack provisions the buckets and distributions. This checkout has no web build or upload job. Use the corresponding `ExpertBucketName` and `ExpertDistributionId` or `OpsBucketName` and `OpsDistributionId` outputs from the web stack. Run the sequence independently for each site, with one publisher per site at a time.

1. Before the first release with these cache settings, wait for the CloudFront distribution update to finish. Keep the complete build artifact for rollback. Put version-specific files, including lazy-loaded chunks, at content-hashed paths under `assets/`. Verify the artifact uses the file layout below. Check that any reused hashed key contains the same bytes and has the expected metadata.
2. Upload the content-hashed files first, then any unversioned static files such as `robots.txt`. Stop if an upload fails. The asset behavior lets CloudFront cache an object for the lifetime declared in its metadata, up to one year. Mark only content-hashed files `immutable`.
3. Invalidate `/assets/*` on that site's distribution and wait for completion before uploading the shell. This covers every new asset path, including a path for which CloudFront cached an S3 403 just before the upload. CloudFront's custom error caching settings are distribution-wide, and S3 origins have a one-second error caching floor even with a custom error TTL of zero.
4. Upload `index.html` last with `Cache-Control: no-cache, max-age=0, must-revalidate`. CloudFront disables edge caching for the default behavior, and the browser receives the shell's revalidation directive for direct and rewritten requests.
5. After publishing the shell, invalidate `/*` on that site's distribution and wait for completion. This clears cached `/`, `/index.html`, and older viewer URLs for SPA pages, including those cached under the previous policy. Verify the shell headers on `/`, `/index.html`, and a deep link. Open an unknown page and verify the app's not-found view. Verify a current and a previous hashed URL, a missing asset, an allowed root file with no object, and the site's API.

From the repository root, run `pnpm --filter @aptura/expert run build` for Expert or
`pnpm --filter @aptura/ops run build` for Ops. After the corresponding package build
succeeds, run the upload commands from that app directory. Set `site_bucket` and `distribution_id` to the matching outputs and run these commands in order. All files in `dist/assets/` must be content-hashed. Set `rollback=no` for a normal release or `rollback=yes` for a verified, complete saved rollback build.

```sh
set -e

aws s3 cp ./dist/assets/ "s3://${site_bucket}/assets/" --recursive \
  --cache-control 'public, max-age=31536000, immutable'
aws s3 cp ./dist/ "s3://${site_bucket}/" --recursive \
  --exclude '*' --include 'favicon.ico' --include 'robots.txt' \
  --cache-control 'no-cache, max-age=0, must-revalidate'

asset_invalidation_id=$(aws cloudfront create-invalidation \
  --distribution-id "$distribution_id" --paths '/assets/*' --query 'Invalidation.Id' --output text)
aws cloudfront wait invalidation-completed \
  --distribution-id "$distribution_id" --id "$asset_invalidation_id"

aws s3 cp ./dist/index.html "s3://${site_bucket}/index.html" \
  --content-type 'text/html; charset=utf-8' \
  --cache-control 'no-cache, max-age=0, must-revalidate'

if [ "${rollback:-no}" = yes ]; then
  for root_file in favicon.ico robots.txt; do
    if [ ! -f "./dist/$root_file" ]; then
      aws s3 rm "s3://${site_bucket}/$root_file"
    fi
  done
fi

invalidation_id=$(aws cloudfront create-invalidation \
  --distribution-id "$distribution_id" --paths '/*' --query 'Invalidation.Id' --output text)
aws cloudfront wait invalidation-completed \
  --distribution-id "$distribution_id" --id "$invalidation_id"
```

For rollback, use the complete saved build and the same sequence. Once the older `index.html` is published, remove only the exact optional root keys absent from that build, then complete the final invalidation. This removes a file introduced by a newer release, such as `robots.txt`, without deleting any hashed assets. The delete in the versioned bucket creates a delete marker. A subsequent upload restores the root key. If a deletion or the final invalidation fails after publishing the shell, resolve the failure and rerun the sequence with the same saved build.

Keep hashed files directly readable at their original keys for **at least 365 days after the last release using them stops being live**. This is the supported lifetime for tabs open across a release. Never delete hashed assets during release or rollback. Automatic deletion of current objects is off. S3 expires noncurrent versions after 30 days, which is distinct from keeping the current object at each hashed key. Cleanup would require knowing the assets referenced by the live release, retained rollback builds, and every release that stopped being live within the last 365 days. The stack has no such inventory, so leave cleanup off.

## File layout and navigation

Both sites serve `/assets/*` and the exact root files `/index.html`, `/favicon.ico`, and `/robots.txt` from S3. Both app builds currently ship the HTML entry and bundled files under `assets/`. The favicon and robots files are optional. Missing objects return an origin error, typically HTTP 403 from the private S3 origin. `/api/*` uses the uncached API origin.

After Vite finishes, the package build audits files on disk for allowed paths, secrets,
server code and source maps. It checks bundle membership and also permits optional
`favicon.ico` and `robots.txt` copied from `public/`. Publish the audited package
build output. Direct Vite builds skip this final audit.

For other valid `GET` and `HEAD` paths, CloudFront serves `/index.html` and the app router handles the URL, including unknown pages. New pages need no edge configuration. Dots, valid percent-encoded characters including `%25`, and a trailing slash are accepted. The exact paths `/api` and `/assets` fall under this navigation rule. Paths with malformed initial escapes, encoded separators, control characters, dot segments, repeated slashes, or escapes requiring more than eight additional decoding passes pass through when they reach the rewrite function.
