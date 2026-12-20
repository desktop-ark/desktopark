# Copyright (C) 2026 RDD Software Inc.
# SPDX-License-Identifier: AGPL-3.0-only
#
# DesktopArk control plane (web/) — production image.
#
# Build (context = web/):
#   docker build -t desktopark-web web/
# The in-browser WASM decoder is NOT in git. Build it first
# (rdp-bridge/wasm-decoder/build.sh writes web/public/wasm-rdp2/), or the image
# ships without in-browser WASM sessions. The release workflow does this for you.
#
# Run: every setting comes from the environment at START, never from the build,
# so one image serves every install (web/.env.example, docs/self-hosting.md):
#   docker run -d -p 3000:3000 --env-file web.env desktopark-web
# Put it behind an HTTPS reverse proxy that overwrites X-Forwarded-For.

ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build
# License texts travel with the image. CI copies the repo's LICENSE + NOTICE
# into the context; a local build without them still succeeds.
RUN mkdir -p /licenses && for f in LICENSE NOTICE; do [ -f "$f" ] && cp "$f" /licenses/; done; true

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0

# AGPL-3.0 §13: where users get THIS version's source (served at /source).
# Release images bake in the exact tag URL. A modified build must point it at
# its own source — left empty, the server refuses to start.
ARG DESKTOPARK_SOURCE_URL=""
ENV DESKTOPARK_SOURCE_URL=${DESKTOPARK_SOURCE_URL}

RUN groupadd --system --gid 1001 app && useradd --system --uid 1001 --gid app app

# Code stays root-owned (read-only to the app); only Next's cache is writable.
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
COPY --from=build /licenses /licenses
RUN mkdir -p .next/cache && chown -R app:app .next/cache

USER app
EXPOSE 3000
CMD ["node", "server.js"]
