# syntax=docker/dockerfile:1
# Gateway image: builds the Phase 1 Web host bundle (dist-web) with Node 22 and
# serves it with Caddy. Contains no secrets, no Electron code and no desktop entries.
# Build context is the repository root.

FROM node:22-bookworm-slim AS web-build
WORKDIR /app
COPY package.json package-lock.json ./
# Desktop postinstall (sharp) is skipped; the Web build needs only Vite/React.
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY index.html ./
COPY vite.config.ts tsconfig.json ./
COPY public ./public
COPY src ./src
COPY scripts ./scripts
# Shared pure domain modules (note backup parsing/validation) are imported by the Web shell.
COPY packages/core/src ./packages/core/src
COPY packages/core/package.json ./packages/core/package.json
# Minimal desktop-only assets referenced by vite.config.ts at import time.
COPY argument-editor.html resource-workbench.html cognition.html mermaid-renderer.html ./
RUN node scripts/build-web.mjs && node scripts/check-web-bundle.mjs

FROM caddy:2-alpine AS runtime
# Run as a dedicated non-root user; cap_net_bind_service allows binding :80.
RUN apk add --no-cache libcap \
  && addgroup -S -g 10001 caddy \
  && adduser -S -D -H -u 10001 -G caddy caddy \
  && setcap cap_net_bind_service=+ep /usr/bin/caddy \
  && mkdir -p /srv/web /data /config \
  && chown -R caddy:caddy /srv/web /data /config /etc/caddy
COPY --from=web-build /app/dist-web /srv/web
COPY deploy/caddy/Caddyfile /etc/caddy/Caddyfile
USER caddy
EXPOSE 80
