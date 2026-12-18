# syntax=docker/dockerfile:1

# --- Proton Mail Bridge, built from source (the official .deb is amd64 only) ----------------------
FROM golang:1.26-bookworm AS bridge
ARG BRIDGE_VERSION=v3.27.2
RUN apt-get update \
 && apt-get install -y --no-install-recommends libsecret-1-dev libfido2-dev libcbor-dev libssl-dev pkg-config \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN git clone --depth 1 --branch "${BRIDGE_VERSION}" https://github.com/ProtonMail/proton-bridge.git . \
 && make build-nogui \
 && ./bridge --version

# --- gateway ------------------------------------------------------------------------------------
FROM node:24-bookworm-slim AS base
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm exec tsc -p tsconfig.build.json

FROM base AS prod-deps
RUN pnpm install --frozen-lockfile --prod

# --- runtime ------------------------------------------------------------------------------------
FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini pass gnupg libsecret-1-0 libfido2-1 ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    HOME=/data/home \
    DATABASE_PATH=/data/proton-mcp.db \
    BRIDGE_BIN=/usr/local/bin/bridge \
    BRIDGE_PROTO_PATH=/app/proto/bridge.proto
COPY --from=bridge /src/bridge /usr/local/bin/bridge
COPY --from=bridge /src/internal/frontend/grpc/bridge.proto ./proto/bridge.proto
COPY --from=bridge /src/LICENSE /usr/share/doc/proton-bridge/LICENSE
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY drizzle ./drizzle
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
# Only the gateway listens outside the container. Bridge binds IMAP/SMTP to 127.0.0.1.
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["tini", "--", "/usr/local/bin/entrypoint.sh"]
CMD ["node", "dist/http/main.js"]
