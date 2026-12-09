# Build from the repository root so the workspace lockfile is in the context:
#   docker build -f packages/relayer/Dockerfile .
# (scripts/build-image.sh and the release workflow do this.)
FROM node:24.22.1
# Build provenance, served by GET /version; empty (-> null) when not passed.
ARG GIT_SHA=""
ARG BUILD_DATE=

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

ENV GIT_SHA=$GIT_SHA
ENV BUILD_DATE=$BUILD_DATE

EXPOSE 3000
# The working directory stays /build: relative CONFIG_PATH / sqlite paths
# resolve against it, as before.
CMD ["node", "packages/relayer/dist/index.js"]
