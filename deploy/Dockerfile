# syntax=docker/dockerfile:1
#
# Novi in one image: the server, which also serves the built web app.
# Build from the repository root:
#
#   docker build -f deploy/Dockerfile -t novi .
#
# Debian, not Alpine: DuckDB publishes its binaries for glibc.
ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS base
COPY --from=ghcr.io/pnpm/pnpm:12 /opt/pnpm /opt/pnpm
RUN for bin in pnpm pnpx; do ln -s "/opt/pnpm/$bin" "/usr/local/bin/$bin"; done
WORKDIR /app

# Every dependency, to build the web app.
FROM base AS web
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
# The lockfile names the Herceg tarballs in vendor/.
COPY vendor vendor
RUN pnpm fetch
COPY . .
# Not --offline: pnpm asks the registry how old each version of the lockfile is.
RUN pnpm install --prefer-offline --frozen-lockfile && pnpm build

# The server and the workspace packages it imports, with production
# dependencies only. Node runs their TypeScript as it is, which it does only
# for files outside node_modules: the workspace layout is kept, not flattened.
FROM base AS server
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
COPY vendor vendor
RUN pnpm fetch --prod
COPY . .
RUN pnpm install --prefer-offline --frozen-lockfile --prod --filter "@novi/server..."

FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    NOVI_HOST=0.0.0.0 \
    NOVI_PORT=3000 \
    NOVI_DATA_DIR=/data
WORKDIR /app
COPY --from=server /app/package.json ./
COPY --from=server /app/node_modules node_modules
COPY --from=server /app/packages packages
COPY --from=server /app/apps/server apps/server
COPY --from=web /app/apps/web/dist apps/web/dist

# The data directory holds the embedded database, the secret key file, and
# the files folder. In PostgreSQL mode only the files folder is used.
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.NOVI_PORT || 3000) + '/api/v1/health/ready').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# Commands: serve (the default), migrate, recovery-link <email>.
ENTRYPOINT ["node", "apps/server/src/main.ts"]
CMD ["serve"]
