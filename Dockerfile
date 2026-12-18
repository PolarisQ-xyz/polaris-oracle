# syntax=docker/dockerfile:1

# ── builder stage ────────────────────────────────────────────────────────────
# Full toolchain (native addons, Stellar CLI) lives only here; nothing leaks
# into the runtime image.
FROM node:22-bookworm-slim AS builder

# better-sqlite3 needs a native build toolchain; the Stellar CLI (used only by
# StellarService.deployMarket, a rare admin-only path) needs libdbus — without
# it the CLI segfaults on startup with no useful error, a real trap documented
# in the contracts repo. curl+tar to fetch the CLI binary itself.
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ curl ca-certificates tar libdbus-1-3 \
    && rm -rf /var/lib/apt/lists/*

ARG STELLAR_CLI_VERSION=27.1.0
# Pinned SHA-256 checksums for the stellar-cli release tarballs, per arch.
ARG STELLAR_CLI_SHA256_AMD64=REPLACE_WITH_AMD64_SHA256
ARG STELLAR_CLI_SHA256_ARM64=REPLACE_WITH_ARM64_SHA256
RUN ARCH=$(dpkg --print-architecture) && \
    case "$ARCH" in \
      amd64) TARGET=x86_64-unknown-linux-gnu; SHA="$STELLAR_CLI_SHA256_AMD64" ;; \
      arm64) TARGET=aarch64-unknown-linux-gnu; SHA="$STELLAR_CLI_SHA256_ARM64" ;; \
      *) echo "unsupported architecture: $ARCH" >&2; exit 1 ;; \
    esac && \
    curl -fsSL "https://github.com/stellar/stellar-cli/releases/download/v${STELLAR_CLI_VERSION}/stellar-cli-${STELLAR_CLI_VERSION}-${TARGET}.tar.gz" \
      -o /tmp/stellar-cli.tar.gz && \
    echo "${SHA}  /tmp/stellar-cli.tar.gz" | sha256sum -c - && \
    tar -xzf /tmp/stellar-cli.tar.gz -C /usr/local/bin stellar && \
    rm /tmp/stellar-cli.tar.gz && \
    stellar --version

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci

COPY . .
RUN npm run build

# Production-only node_modules (no dev deps in the final image).
RUN npm ci --omit=dev

# ── runtime stage ─────────────────────────────────────────────────────────────
# Only the compiled app, production modules, wasm/, and the Stellar CLI binary.
# No build toolchain, no curl, no make, no g++.
FROM node:22-bookworm-slim AS runtime

# libdbus-1-3 is the only runtime dep the Stellar CLI needs. gosu lets the
# entrypoint fix ownership of the mounted volume and then drop to `node`.
RUN apt-get update && apt-get install -y --no-install-recommends \
    libdbus-1-3 gosu \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=builder /usr/local/bin/stellar /usr/local/bin/stellar
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/wasm ./wasm

# Market deployment reads wasm/*.wasm and initializes with ORACLE_SECRET_KEY
# directly as --source (see stellar.service.ts) — no separate CLI identity
# to provision at container start, unlike an earlier design.

# Without this, cookieOptions() (email-auth.controller.ts, via
# configuration.ts's cookieSecure/cookieSameSite) takes the dev branch:
# no Secure flag, and SameSite=Lax silently drops the session cookie on
# cross-site fetches from the frontend.
ENV NODE_ENV=production

EXPOSE 3001
VOLUME ["/app/data"]

# Fly volumes are mounted root-owned (and existing volumes keep the ownership
# from when the image ran as root), so SQLite's WAL/SHM files would fail with
# EACCES under uid 1000. Start as root, hand /app/data to `node`, then drop
# privileges via gosu so the app itself still runs as the non-root node user.
RUN printf '%s\n' \
    '#!/bin/sh' \
    'set -e' \
    'mkdir -p /app/data' \
    'chown -R node:node /app/data' \
    'exec gosu node "$@"' \
    > /usr/local/bin/docker-entrypoint.sh \
    && chmod +x /usr/local/bin/docker-entrypoint.sh

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]

# Run as the non-root node user that node:22-bookworm-slim already ships.
USER node

CMD ["node", "dist/main"]
