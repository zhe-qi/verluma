# syntax=docker/dockerfile:1
# ==============================================================================
# Verluma API / Worker 生产镜像（前后端独立部署，前端请使用 apps/admin/Dockerfile）
# 支持启动：
# - API 服务：node apps/api/dist/server.js（APP_ROLE=all|api）
# - 独立 Worker：node apps/api/dist/worker.js（APP_ROLE=worker）
# - 发布前置迁移：node apps/api/dist/migrate.js
# ==============================================================================

# module:context-engine
FROM rust:1.92.0-slim-bookworm AS context-builder
RUN apt-get update && apt-get install -y --no-install-recommends clang llvm \
    && rustup target add wasm32-unknown-unknown
WORKDIR /segmenter
COPY apps/api/src/infra/context-engine/ ./
RUN cargo build --release --locked --target wasm32-unknown-unknown \
    && cargo build --release --locked --manifest-path tantivy/Cargo.toml --target-dir /segmenter/target
# 保留构建实际下载的 Rust 包随附许可及声明，按包名与版本分目录。
RUN mkdir /segmenter/licenses && cd "$CARGO_HOME/registry/src" \
    && find . -mindepth 3 -maxdepth 3 -type f \
      \( -iname 'license*' -o -iname 'copying*' -o -iname 'notice*' -o -iname 'authors*' \) \
      -exec cp --parents -t /segmenter/licenses {} +
# endmodule

# module:exports
FROM golang:1.27.5-bookworm AS excelize-builder
ENV CGO_ENABLED=0 GOTOOLCHAIN=local
WORKDIR /build
COPY libs/excelize/go/go.mod libs/excelize/go/go.sum ./
RUN go mod download && go mod verify
COPY libs/excelize/go/ ./
RUN go run ./cmd/checked test ./... \
  && go run ./cmd/checked build -trimpath -buildvcs=false -o /out/verluma-excelize ./cmd/verluma-excelize

FROM rust:1.92.0-slim-bookworm AS rust-tools
RUN rustup target add wasm32-unknown-unknown
COPY libs/csv/rust/ /build/
RUN cargo fetch --locked --target wasm32-unknown-unknown --manifest-path /build/Cargo.toml

# 即使生成源码时使用了严格的 umask，运行账号仍须能从只读挂载执行检查。
FROM node:26-slim AS excelize-check
COPY --chown=node:node libs/excelize/ /check-excelize/

# endmodule
# module:printing
FROM node:26-slim AS typst-builder
WORKDIR /app
COPY libs/typst/ ./libs/typst/
ARG TYPST_OFFLINE=0
RUN if [ "$TYPST_OFFLINE" != 1 ] && [ ! -d "libs/typst/offline/linux-$(node -p process.arch)" ]; then \
      apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils; \
    fi && node libs/typst/scripts/prepare.ts \
    && mv "libs/typst/bin/linux-$(node -p process.arch)" /printing
# endmodule

FROM node:26-slim AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN npm install --global pnpm@12.31.0
WORKDIR /app

FROM base AS builder
# API 会编译管理台的公开字典 MCP 界面，先复用管理台镜像的依赖预取层。
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch --filter '{.}...' --filter '{apps/admin}...'
RUN pnpm fetch --filter '{apps/api}...'

COPY --parents package.json apps/*/package.json libs/*/package.json ./
RUN --network=none pnpm install --offline --frozen-lockfile

# 提前装配运行依赖，API 源码变动时复用 workspace 包和部署清单。
COPY --exclude=*/offline libs/ libs/
RUN pnpm --filter @verluma/api deploy --prod --legacy /prod/api

# module:exports
RUN --network=none --mount=type=bind,from=rust-tools,source=/usr/local/rustup,target=/usr/local/rustup \
    --mount=type=bind,from=rust-tools,source=/usr/local/cargo/bin,target=/opt/rust/bin \
    --mount=type=bind,from=rust-tools,source=/usr/local/cargo/registry,target=/opt/rust/registry,rw \
    CARGO_HOME=/opt/rust CARGO_NET_OFFLINE=true RUSTUP_HOME=/usr/local/rustup \
    PATH="/opt/rust/bin:$PATH" pnpm --filter @verluma/csv build
# endmodule
# module:printing
COPY --from=typst-builder /printing /printing
ENV TYPST_BIN_PATH=/printing/typst TYPST_FONT_DIR=/printing/fonts
# endmodule
COPY --parents apps/api apps/admin/src/mcp-apps tsconfig*.json ./
RUN --network=none pnpm --filter @verluma/api build

FROM node:26-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends tzdata ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV TZ=Asia/Shanghai
ENV APP_ROLE=all
ENV APP_HOST=0.0.0.0
ENV APP_PORT=3000

WORKDIR /app
COPY LICENSE ./LICENSE
# module:context-engine
ENV CONTEXT_SEGMENTER_WASM=/app/bin/context_segmenter.wasm
COPY --from=context-builder /segmenter/target/wasm32-unknown-unknown/release/context_segmenter.wasm /app/bin/context_segmenter.wasm
COPY --from=context-builder --chmod=0555 /segmenter/target/release/context-benchmark /app/bin/context-search
COPY --from=context-builder --chmod=a=rX /segmenter/licenses/ /app/share/context-engine/licenses/
# endmodule
# module:exports
ENV EXCELIZE_BIN_PATH=/app/bin/verluma-excelize
ENV VERLUMA_CSV_ASSET_DIR=/app/apps/api/dist/csv
COPY --from=excelize-builder --chmod=0555 /out/verluma-excelize /app/bin/verluma-excelize
COPY --from=builder --chmod=a=rX /app/libs/excelize/LICENSES.md ./libs/excelize/LICENSES.md
COPY --from=builder --chmod=a=rX /app/libs/csv/LICENSES.md ./libs/csv/LICENSES.md
# endmodule
# module:printing
ENV TYPST_BIN_PATH=/app/bin/typst TYPST_FONT_DIR=/app/share/printing/fonts
COPY --from=typst-builder --chmod=0555 /printing/typst /app/bin/typst
COPY --from=typst-builder --chmod=a=rX /printing/fonts/ /app/share/printing/fonts/
COPY --from=builder --chmod=a=rX /app/libs/typst/LICENSES.md ./libs/typst/LICENSES.md
# endmodule
COPY --chmod=a=rX docs/third-party-notices.md ./docs/third-party-notices.md
COPY --from=builder --chown=node:node /prod/api/package.json ./apps/api/package.json
COPY --from=builder --chown=node:node \
# module:exports
    --exclude=**/@verluma/csv --exclude=**/@verluma/excelize \
    --exclude=.pnpm/@verluma+csv@* --exclude=.pnpm/@verluma+excelize@* \
# endmodule
# module:printing
    --exclude=**/@verluma/typst --exclude=.pnpm/@verluma+typst@* \
# endmodule
    /prod/api/node_modules ./apps/api/node_modules
COPY --from=builder --chown=node:node /app/apps/api/dist ./apps/api/dist
COPY --from=builder --chown=node:node /app/apps/api/dev/state-transfer.mjs ./apps/api/dev/state-transfer.mjs
COPY --from=builder --chown=node:node /app/libs/db/migrations ./libs/db/migrations

USER node
# module:context-engine
RUN --network=none index=$(mktemp -d) \
    && /app/bin/context-search --index-v3 "$index" </dev/null \
    && test -s "$index/meta.json" \
    && /app/bin/context-search --index-v3 "$index" </dev/null \
    && rm -r "$index"
# endmodule
# module:exports
RUN --mount=type=bind,from=excelize-check,source=/check-excelize,target=/check-excelize \
    test -x "$EXCELIZE_BIN_PATH" && test -w /tmp \
    && test -r libs/excelize/LICENSES.md && test -r libs/csv/LICENSES.md \
    && test ! -e apps/api/node_modules/@verluma/csv && test ! -e apps/api/node_modules/@verluma/excelize \
    && test -s "$VERLUMA_CSV_ASSET_DIR/csv-worker.mjs" && test -s "$VERLUMA_CSV_ASSET_DIR/csv.wasm" \
    && cd /tmp && node /check-excelize/scripts/check.mjs
# endmodule

# module:printing
RUN --network=none test -r libs/typst/LICENSES.md && test ! -e apps/api/node_modules/@verluma/typst \
    && cd /tmp && node /app/apps/api/dist/printing-check.js
# endmodule

FROM runtime AS worker
ENV APP_ROLE=worker
CMD ["node", "apps/api/dist/worker.js"]

FROM runtime AS runner
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.APP_PORT || 3000) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "apps/api/dist/server.js"]
