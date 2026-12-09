FROM node:24.22.1
# Build provenance, served by GET /version; empty (-> null) when not passed.
ARG GIT_SHA=""
ARG BUILD_DATE=

WORKDIR /build
RUN yarn global add typescript

# Copy package files
COPY package.json tsconfig.build.json ./
RUN yarn install

COPY src/ ./src/
RUN yarn build
ENV GIT_SHA=$GIT_SHA
ENV BUILD_DATE=$BUILD_DATE

EXPOSE 3000
CMD ["node", "dist/index.js"]
