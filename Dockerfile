# syntax=docker/dockerfile:1

FROM node:24.22.1-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN --mount=type=cache,id=npm,target=/root/.npm \
  npm ci --workspaces=false

FROM node:24.22.1-bookworm-slim AS prod-deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN --mount=type=cache,id=npm,target=/root/.npm \
  npm ci --omit=dev --workspaces=false

FROM deps AS build
COPY tsconfig.base.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:24.22.1-bookworm-slim AS landlock-build
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends gcc libc6-dev linux-libc-dev \
  && rm -rf /var/lib/apt/lists/*
COPY sandbox/landlock.c ./sandbox/landlock.c
RUN gcc -O2 -Wall -Wextra -o /app/sandbox/pr-agent-landlock ./sandbox/landlock.c

FROM node:24.22.1-bookworm-slim AS runtime
LABEL org.opencontainers.image.title="PR Agent" \
  org.opencontainers.image.description="Self-hosted GitHub App for AI pull request reviews" \
  org.opencontainers.image.source="https://github.com/prathamdby/pr-agent" \
  org.opencontainers.image.url="https://github.com/prathamdby/pr-agent" \
  org.opencontainers.image.documentation="https://github.com/prathamdby/pr-agent#installation" \
  org.opencontainers.image.licenses="MIT"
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
COPY --chown=root:root --chmod=0444 models.jso[n] /app/
COPY --from=landlock-build --chown=root:root --chmod=0755 /app/sandbox/pr-agent-landlock /app/sandbox/pr-agent-landlock
COPY migrations ./migrations
COPY --from=build /app/dist ./dist

USER node

EXPOSE 7224

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "dist/index.js"]
