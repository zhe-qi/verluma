# syntax=docker/dockerfile:1
# ==============================================================================
# Verluma API / Worker 生产镜像（前后端独立部署，前端请使用 apps/admin/Dockerfile）
# 支持启动：
# - API 服务：node apps/api/dist/server.js（APP_ROLE=all|api）
# - 独立 Worker：node apps/api/dist/worker.js（APP_ROLE=worker）
# - 发布前置迁移：node apps/api/dist/migrate.js
# ==============================================================================

FROM node:26-slim AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN npm install --global pnpm@12.30.1
WORKDIR /app

FROM base AS builder
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY libs/contract/package.json libs/contract/
COPY libs/authz/package.json libs/authz/
COPY libs/db/package.json libs/db/
COPY libs/db-comments/package.json libs/db-comments/
COPY libs/registry-plugin/package.json libs/registry-plugin/
COPY libs/runtime/package.json libs/runtime/
COPY apps/api/package.json apps/api/
COPY apps/admin/package.json apps/admin/

RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm --filter @verluma/api build \
  && pnpm --filter @verluma/api deploy --prod --legacy /prod/api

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
COPY --from=builder /app/LICENSE ./LICENSE
COPY --from=builder /app/docs/third-party-notices.md ./docs/third-party-notices.md
COPY --from=builder --chown=node:node /prod/api/package.json ./apps/api/package.json
COPY --from=builder --chown=node:node /prod/api/node_modules ./apps/api/node_modules
COPY --from=builder --chown=node:node /app/apps/api/dist ./apps/api/dist
COPY --from=builder --chown=node:node /app/apps/api/dev/state-transfer.mjs ./apps/api/dev/state-transfer.mjs
COPY --from=builder --chown=node:node /app/libs/db/migrations ./libs/db/migrations

USER node

FROM runtime AS worker
ENV APP_ROLE=worker
CMD ["node", "apps/api/dist/worker.js"]

FROM runtime AS runner
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.APP_PORT || 3000) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "apps/api/dist/server.js"]
