# syntax=docker/dockerfile:1
# ==============================================================================
# Verluma Admin 前端静态独立部署镜像（Nginx 托管 SPA，与 API 容器解耦独立扩缩容）
# 构建参数：
#   --build-arg VITE_API_BASE_URL=https://api.example.com（若通过同域 Nginx 反代 /api/* 则留空）
# ==============================================================================

FROM node:26-slim AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN npm install --global pnpm@12.31.0
WORKDIR /app

FROM base AS builder
# 与 API 共用预取层，修改 package.json 中的脚本不触发重新下载。
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch --filter '{.}...' --filter '{apps/admin}...'

COPY --parents package.json apps/admin/package.json libs/contract/package.json libs/registry-plugin/package.json ./
RUN --network=none pnpm install --offline --frozen-lockfile --filter '{.}...' --filter '{apps/admin}...'

COPY libs/contract libs/contract
COPY apps/admin apps/admin
COPY scripts/dev/api-endpoint.ts scripts/dev/api-endpoint.ts

ARG VITE_API_BASE_URL=""
ENV VITE_API_BASE_URL=$VITE_API_BASE_URL

RUN --network=none pnpm --filter @verluma/admin build

FROM nginx:1.27-alpine AS runner
COPY LICENSE /usr/share/nginx/html/LICENSE.txt
# module:excelize
COPY --chmod=a=rX libs/excelize/LICENSES.md /usr/share/nginx/html/libs/excelize/LICENSES.md
# endmodule
# module:csv
COPY --chmod=a=rX libs/csv/LICENSES.md /usr/share/nginx/html/libs/csv/LICENSES.md
# endmodule
# module:printing
COPY --chmod=a=rX libs/typst/LICENSES.md /usr/share/nginx/html/libs/typst/LICENSES.md
# endmodule
COPY --chmod=a=rX docs/third-party-notices.md /usr/share/nginx/html/third-party-notices.txt
COPY scripts/docker/nginx/admin.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/apps/admin/dist /usr/share/nginx/html

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/ || exit 1
