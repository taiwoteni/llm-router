# syntax=docker/dockerfile:1

# Shared base: Node 26 (LTS) and pnpm. Node 26 no longer ships Corepack, so pnpm comes from npm.
FROM node:26.15.1-alpine3.25 AS base
RUN npm install --global pnpm@12.29.0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# Compile TypeScript with the full dependency set.
FROM base AS build
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

# Runtime dependencies only.
FROM base AS deps
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile --prod

# The image that runs: no pnpm, no compiler, no dev dependencies, not root. It is the CLI: arguments
# after the image name go to `llm-router`. Its defaults (examples/router.json, pricing.json and the
# trace store at work/traces.db) resolve inside /app; mount a folder at /app/work to keep traces.
FROM node:26.15.1-alpine3.25
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json pricing.json ./
COPY examples ./examples
RUN mkdir work && chown node:node work
USER node
ENTRYPOINT ["node", "/app/dist/cli/main.js"]
CMD ["--help"]
