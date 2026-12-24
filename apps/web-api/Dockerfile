# syntax=docker/dockerfile:1
# LogiNote web API / migrate / backup / worker-base image.
# Build context is the repository root (see deploy/compose.yaml).
# Production dependencies only: no Python, no models, no desktop dependencies.
# pg_dump/pg_restore come from the PostgreSQL 18 client package (PGDG) so the
# backup/restore CLI matches the PG 18 server version.

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY apps/web-api/package.json apps/web-api/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY apps/web-api/tsconfig.json apps/web-api/tsconfig.build.json ./
COPY apps/web-api/src ./src
COPY apps/web-api/migrations ./migrations
COPY apps/web-api/scripts/copy-migrations.mjs ./scripts/copy-migrations.mjs
RUN npm run build

FROM node:22-bookworm-slim AS prod-deps
WORKDIR /app
COPY apps/web-api/package.json apps/web-api/package-lock.json ./
# API image omits optional ONNX deps (worker-only); no native inference code ships here.
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
  && install -d /usr/share/postgresql-common/pgdg \
  && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
  && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends postgresql-client-18 tini \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*
COPY --from=build /app/package.json ./package.json
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN mkdir -p /data/files /backups && chown -R node:node /data /backups /app
USER node
EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/src/main.js"]
