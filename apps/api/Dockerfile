# syntax=docker/dockerfile:1
# Build from the repository root:  docker build -f apps/api/Dockerfile .
# Keep the base image and the RDS bundle the same as in apps/worker/Dockerfile.
#
# The platform is fixed because the ECS tasks are x86_64, and argon2 is a native
# module: an image built for another CPU would fail in production.
# check=skip=FromPlatformFlagConstDisallowed

FROM --platform=linux/amd64 node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS base

FROM base AS build
WORKDIR /repo
RUN npm install --global --no-audit --no-fund pnpm@10.34.9
# The dependencies only change with these files, so this layer is usually cached.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/expert/package.json apps/expert/
COPY apps/ops/package.json apps/ops/
COPY packages/config/package.json packages/config/
COPY packages/db/package.json packages/db/
COPY packages/domain/package.json packages/domain/
COPY packages/ports/package.json packages/ports/
COPY packages/ui/package.json packages/ui/
COPY infra/package.json infra/
RUN pnpm install --frozen-lockfile --filter '@aptura/api...'
COPY tsconfig.base.json ./
COPY packages packages
COPY apps/api apps/api
RUN pnpm --filter @aptura/api run build --production

FROM base AS runtime
# Must exist first: `ADD --chmod` also applies the file's mode to folders it
# has to create, and nobody but root can enter a 644 folder.
RUN mkdir -p /etc/ssl/certs
# Amazon's root certificates for RDS. `sslmode=verify-full` trusts them through
# NODE_EXTRA_CA_CERTS, which infra sets to this path. When Amazon changes the
# file the checksum fails: check the new file, then update it here.
ADD --chmod=644 --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b \
  https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem \
  /etc/ssl/certs/rds-global-bundle.pem
WORKDIR /app
# Owned by root, so the process cannot change its own code.
COPY --from=build /repo/apps/api/dist ./
# Marks the bundles as ES modules.
COPY --from=build /repo/apps/api/package.json ./
ENV NODE_ENV=production
USER node
# Fails the build if this user cannot run Node or read the certificates.
RUN node -e "new (require('node:crypto').X509Certificate)(require('node:fs').readFileSync('/etc/ssl/certs/rds-global-bundle.pem'))"
EXPOSE 4000
# The PDF font and its licence ship together in dist.
RUN test -s /app/signed-pdf-font/DejaVuSans.ttf && test -r /app/signed-pdf-font/DejaVuSans.ttf \
  && test -s /app/signed-pdf-font/LICENSE && test -r /app/signed-pdf-font/LICENSE
# Node runs as PID 1 without a shell, so it gets SIGTERM itself.
CMD ["node", "--enable-source-maps", "main.js"]
