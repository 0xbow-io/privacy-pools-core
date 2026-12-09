# Build from the repository root so the workspace lockfile is in the context:
#   docker build -f packages/relayer/Dockerfile .
# (scripts/build-image.sh and the release workflow do this.)

# ---- build: all dependencies, compile TypeScript --------------------------
FROM node:24.22.1 AS build
WORKDIR /build

# Install exactly what yarn.lock pins: this image holds the relayer's signer
# key, so a build must never pull dependency versions nobody reviewed.
COPY package.json yarn.lock ./
COPY packages/relayer/package.json packages/relayer/
COPY packages/relayer/scripts/check-lockfile.mjs packages/relayer/scripts/
RUN yarn install --frozen-lockfile --non-interactive \
 && node packages/relayer/scripts/check-lockfile.mjs

COPY packages/relayer/tsconfig.build.json packages/relayer/
COPY packages/relayer/src/ packages/relayer/src/
RUN yarn --cwd packages/relayer build

# ---- deps: production dependencies only ------------------------------------
FROM node:24.22.1 AS deps
WORKDIR /build
COPY package.json yarn.lock ./
COPY packages/relayer/package.json packages/relayer/
COPY packages/relayer/scripts/check-lockfile.mjs packages/relayer/scripts/
RUN yarn install --frozen-lockfile --production --non-interactive \
 && node packages/relayer/scripts/check-lockfile.mjs --production \
 && mkdir -p packages/relayer/node_modules \
 && yarn cache clean

# ---- runtime ----------------------------------------------------------------
# Same Debian release as the build stages, so native modules (sqlite3) match.
FROM node:24.22.1-slim
# Build provenance, served by GET /version; empty (-> null) when not passed.
ARG GIT_SHA=""
ARG BUILD_DATE=

WORKDIR /build
# Code and dependencies stay owned by root: the app can read them, not change them.
COPY --from=deps /build/node_modules ./node_modules
COPY --from=deps /build/packages/relayer/node_modules ./packages/relayer/node_modules
COPY --from=build /build/packages/relayer/dist ./packages/relayer/dist
COPY packages/relayer/package.json ./packages/relayer/

# The app may create files in /build (e.g. a relative sqlite_db_path), but the
# sticky bit stops it from replacing or deleting the root-owned files above.
RUN chown root:node /build && chmod 1775 /build

ENV NODE_ENV=production
ENV GIT_SHA=$GIT_SHA
ENV BUILD_DATE=$BUILD_DATE

USER node
EXPOSE 3000
# The working directory stays /build: relative CONFIG_PATH / sqlite paths
# resolve against it, as before.
CMD ["node", "packages/relayer/dist/index.js"]
