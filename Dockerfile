# Has to build without BuildKit, too (the NAS has no buildx): no
# `RUN --mount`, and no BUILDPLATFORM/TARGETARCH, which only BuildKit sets.
FROM node:24@sha256:8530f76a96d88820d288761f022e318970dda93d01536919fbc16076b7983e63 AS build

WORKDIR /opt/node_app

# pnpm is provided by corepack, at the version pinned by "packageManager" in
# package.json
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

COPY . .

# do not ignore optional dependencies:
# Error: Cannot find module @rollup/rollup-linux-x64-gnu
RUN pnpm install --frozen-lockfile --config.fetch-timeout=600000

ARG NODE_ENV=production

RUN pnpm build:app:docker

FROM node:24-alpine

WORKDIR /opt/app

COPY diagrams-server/server.mjs ./
COPY --from=build /opt/node_app/excalidraw-app/build ./build

# the diagrams are in /data: mount a volume there, or they're lost with the
# container
ENV PORT=80 STATIC_DIR=/opt/app/build DATABASE_FILE=/data/diagrams.db
VOLUME /data

# what's running, for /api/version (deploy.sh sets them)
ARG GIT_SHA=unknown
ARG BUILD_TIME=unknown
ENV GIT_SHA=${GIT_SHA} BUILD_TIME=${BUILD_TIME}

EXPOSE 80

HEALTHCHECK CMD wget -q -O /dev/null http://127.0.0.1/api/diagrams || exit 1

CMD ["node", "--disable-warning=ExperimentalWarning", "server.mjs"]
