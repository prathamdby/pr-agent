# syntax=docker/dockerfile:1

FROM node:24.22.1-bookworm-slim AS aube
ARG TARGETARCH
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*
COPY scripts/install-aube.sh /tmp/install-aube.sh
RUN sh /tmp/install-aube.sh /usr/local/bin \
  && rm /tmp/install-aube.sh

FROM node:24.22.1-bookworm-slim AS deps
WORKDIR /app
COPY --from=aube /usr/local/bin/aube /usr/local/bin/aube
COPY package.json package-lock.json .npmrc ./
COPY scripts/prepare-backend-install.mjs scripts/prepare-backend-install.mjs
RUN node scripts/prepare-backend-install.mjs \
  && aube install --frozen-lockfile --ignore-scripts --disable-global-virtual-store

FROM node:24.22.1-bookworm-slim AS prod-deps
WORKDIR /app
COPY --from=aube /usr/local/bin/aube /usr/local/bin/aube
COPY package.json package-lock.json .npmrc ./
COPY scripts/prepare-backend-install.mjs scripts/prepare-backend-install.mjs
RUN node scripts/prepare-backend-install.mjs --prod \
  && aube install --prod --frozen-lockfile --ignore-scripts --disable-global-virtual-store

FROM deps AS build
COPY babel.config.js tsconfig.base.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:24.22.1-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=7224

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY --from=prod-deps /app/package.json ./package.json
COPY --from=prod-deps /app/node_modules ./node_modules

# Optional: copy a repo-root models.json (for example a Dokploy patch) to
# /app/models.json. The exact glob excludes models.json.example; no match is a no-op.
COPY --chown=node:node models.jso[n] /app/
COPY migrations ./migrations
COPY --from=build /app/dist ./dist

USER node

EXPOSE 7224

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "dist/index.js"]
