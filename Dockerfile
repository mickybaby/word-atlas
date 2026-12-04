FROM rust:1.88-bookworm AS backend
WORKDIR /app
COPY server/Cargo.toml server/Cargo.lock server/account-policy.json ./server/
COPY server/src/ ./server/src/
COPY server/migrations/ ./server/migrations/
COPY scripts/atlas/prompts.json ./scripts/atlas/prompts.json
RUN cargo build --release --locked --manifest-path server/Cargo.toml

FROM node:22-bookworm-slim AS build
WORKDIR /app
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts ./
COPY src/ ./src/
COPY server/ ./server/
COPY scripts/atlas/prompts.json ./scripts/atlas/prompts.json
COPY public/ ./public/
ARG ATLAS_BASE=/
ENV ATLAS_BASE=${ATLAS_BASE}
RUN npm test && npm run build

FROM debian:bookworm-slim AS runtime
WORKDIR /app
ARG ATLAS_BASE=/
ENV ATLAS_BASE=${ATLAS_BASE} \
    ATLAS_HOST=0.0.0.0 \
    ATLAS_REQUIRE_STORAGE=true \
    PORT=5188
COPY --from=backend /app/server/target/release/word-atlas-server /usr/local/bin/word-atlas-server
COPY --from=build /app/dist ./dist
# The two fixture files are required for tests only.
RUN rm dist/atlas/img/desk.webp dist/atlas/audio/uk/desk.mp3
USER 10001:10001
EXPOSE 5188
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD ["word-atlas-server", "--healthcheck"]
CMD ["word-atlas-server"]
