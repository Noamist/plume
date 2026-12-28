# syntax=docker/dockerfile:1

# --- 1. Client : TypeScript + CodeMirror, construit par Vite -----------------
FROM node:22-bookworm-slim AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

# --- 2. Serveur : Rust (axum + yrs) ------------------------------------------
FROM rust:1-bookworm AS server
WORKDIR /server
COPY server/Cargo.toml server/Cargo.lock ./
COPY server/src ./src
RUN cargo build --release --locked

# --- 3. Image finale ---------------------------------------------------------
FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libgcc-s1 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=server /server/target/release/plume-server /app/plume-server
COPY --from=web /web/dist /app/web/dist
ENV PORT=8080 \
    DATA_DIR=/data \
    WEB_DIR=/app/web/dist
VOLUME ["/data"]
EXPOSE 8080
CMD ["/app/plume-server"]
