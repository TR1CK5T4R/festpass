# syntax=docker/dockerfile:1
# Build from the repo root: docker build -f apps/worker/Dockerfile -t festpass-worker .

# ---- 1. Build: install the workspace, compile the worker and the packages it imports. ----
FROM node:22-alpine AS build
# The pnpm version from package.json's packageManager field, so the lockfile is read the same way.
RUN npm install -g pnpm@12.16.1
WORKDIR /repo
COPY . .
# The store is a build cache: a rebuild after a code change doesn't download packages again.
RUN --mount=type=cache,id=pnpm-store,target=/root/.cache/pnpm \
    pnpm install --frozen-lockfile --store-dir /root/.cache/pnpm/store
RUN pnpm --filter "@festpass/worker..." build
# Copies out the worker with only its production dependencies, and the built dist/ of the workspace
# packages it uses. Install scripts are skipped: the only ones are prisma generate (its output is
# already compiled into packages/db/dist) and bcrypt's, which loads a prebuilt binary at runtime anyway.
RUN --mount=type=cache,id=pnpm-store,target=/root/.cache/pnpm \
    pnpm --filter @festpass/worker deploy --prod --ignore-scripts \
      --store-dir /root/.cache/pnpm/store /out

# ---- 2. Run: Node and the deployed files, nothing else (no compiler, no dev dependencies, no source). ----
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out ./
# Not root: a bug in a job can't modify the image's files.
USER node
# No port: the worker only talks to Redis, Postgres, Mongo, S3 and the email provider. On SIGTERM it
# lets the job in progress finish before exiting (see src/index.ts).
CMD ["node", "dist/index.js"]
