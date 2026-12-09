# Google Cloud Run, or any container host. Build from the repo root:
#   docker build -f packages/migration-relayer/Dockerfile -t migration-relayer .
FROM node:24.22.1-alpine AS build
WORKDIR /app
COPY . .
RUN yarn install --frozen-lockfile --ignore-scripts && yarn --cwd packages/migration-relayer bundle

# The bundle is self-contained: no node_modules in the runtime image.
FROM node:24.22.1-alpine
WORKDIR /app
COPY --from=build /app/packages/migration-relayer/bundle/node.mjs ./node.mjs
USER node
ENV PORT=8080
EXPOSE 8080
CMD ["node", "node.mjs"]
