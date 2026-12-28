# syntax=docker/dockerfile:1
#
# Novi in one image: the server, which also serves the built web app.
# Build from the repository root:
#
#   docker build -f deploy/Dockerfile -t novi .
#
# Debian, not Alpine: DuckDB publishes its binaries for glibc.
ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS build
COPY --from=ghcr.io/pnpm/pnpm:12 /opt/pnpm /opt/pnpm
RUN for bin in pnpm pnpx; do ln -s "/opt/pnpm/$bin" "/usr/local/bin/$bin"; done
WORKDIR /app
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
# The lockfile names the Herceg tarballs in vendor/.
COPY vendor vendor
RUN pnpm fetch
COPY . .
# Not --offline: pnpm asks the registry how old each version of the lockfile is.
RUN pnpm install --prefer-offline --frozen-lockfile && pnpm build && pnpm build:server

# What scripts/build-server.mjs makes, which needs nothing but Node.
FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    NOVI_HOST=0.0.0.0 \
    NOVI_PORT=3000 \
    NOVI_DATA_DIR=/data
WORKDIR /app
# What changes least first: a new version is pulled without it.
COPY --from=build /app/dist/node_modules node_modules
COPY --from=build /app/dist/files files
COPY --from=build /app/dist/server server
# Read by a user who did not build the image, whatever the checkout's own permissions.
COPY --chmod=0644 deploy/start.sh ./
COPY --from=build /app/dist/package.json /app/dist/LICENSE /app/dist/NOTICE /app/dist/THIRD-PARTY-LICENSES.txt ./

# The data directory holds the embedded database, the secret key file, and
# the files folder. In PostgreSQL mode only the files folder is used.
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3000

# Asked by the shell: a Node of its own twice a minute is much for a small machine.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/${NOVI_PORT:-3000} && printf 'GET /api/v1/health/ready HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nConnection: close\\r\\n\\r\\n' >&3 && read -r status <&3 && [[ $status == 'HTTP/1.1 200 '* ]]"]

# Commands: serve (the default), migrate, recovery-link <email>.
ENTRYPOINT ["sh", "start.sh"]
CMD ["serve"]
