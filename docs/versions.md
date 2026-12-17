# 依赖版本约束与 API 差异

> 精确锁定版本以 `pnpm-workspace.yaml` 的 `catalog:` 与 `node_modules/` 实际导出为准；本表仅记录影响编码的 API 差异、预发布线与 `0.x` 隔离边界。

## 关键版本与 API 差异

| 依赖 / 运行时                                        | 版本线                           | 编码约束与非显而易见差异                                                                                                             |
| :--------------------------------------------------- | :------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------- |
| Node.js / pnpm                                       | `>=26` / `12.29.0`               | 原生 `Temporal` + type-stripping（`erasableSyntaxOnly: true`）                                                                       |
| `typescript`                                         | `7.0.2`                          | 原生 Go 编译器（`tsc --noEmit`）；无 `parseConfigFileTextToJson`                                                                     |
| `effect` / `@effect/vitest` / `@effect/sql-pg`       | `4.2.1`                          | v4：`Context.Service<Self, Shape>()("id")`、`Context.Reference`、`Layer.effect`、`Semaphore.make`；运行态 PG 走 sql-pg               |
| `zod`                                                | `4.6.7`                          | 全仓唯一校验库                                                                                                                       |
| `better-auth` / `@better-auth/drizzle-adapter`       | `1.7.30`                         | `relations-v2` + `defineRelations` 启用 `joins: true`；`@better-auth/passkey` 同版本                                                 |
| `postgres`                                           | `4.3.0`                          | 仅迁移/种子 CLI 使用；运行态 `DbService` 走 `@effect/sql-pg`                                                                         |
| `vite-plus`                                          | `1.11.0`                         | 内置 Oxlint `1.98` / Oxfmt `0.83` / tsrs `7.1.0-rc.5` / tsdown `0.23.10` / Vite `8.4`；命令 `vp run`、`vp lint`、`vp fmt`、`vp test` |
| `react` / React Compiler                             | `19.3.1` / `1.0.0`               | 内置 `react/compiler-runtime`，不装 `react-compiler-runtime`；支持 `<Activity>` / `<ViewTransition>`                                 |
| `@inlang/paraglide-js`                               | `3.5.1`                          | v3 移除 `additionalFiles` / `experimentalMiddlewareLocaleSplitting`，Vite 默认 `virtual-modules`                                     |
| `@cap.js/server`                                     | `4.0.5`                          | CJS 默认导出 `Cap` 类                                                                                                                |
| `ai` / `@ai-sdk/openai-compatible` / `@ai-sdk/react` | `7.1.10` / `3.0.107` / `4.0.206` | `LanguageModelV4`；`@ai-sdk/openai-compatible` 仅限 `apps/api/src/infra/ai.layer.ts`                                                 |
| `@effect/opentelemetry`                              | `4.2.1`                          | 主入口 `OtelTracer`/`OtelLogger`/`OtelMetrics`/`Resource`，`NodeSdk` 走子路径                                                        |
| `@opentelemetry/api` / `sdk-trace` / `sdk-logs`      | `1.10.0` / `3.2.0`               | 日志并入 `@opentelemetry/api`（无 `api-logs`）；`sdk-trace` 已合并；Processor 构造传 `{ exporter }` 对象                             |
| `safe-stable-stringify`                              | `3.0.1`                          | ESM 默认导出，`configure` 命名导出                                                                                                   |
| `content-disposition`                                | `3.1.0`                          | 命名导出 `create`/`parse`/`format`（非默认可调用），自带类型不装 `@types/*`                                                          |
| `knitwork`                                           | `1.3.0`                          | 仅限 `libs/registry-plugin`                                                                                                          |

## 预发布版本线

| 包线                                                                                                    | 版本            | 约束                             |
| :------------------------------------------------------------------------------------------------------ | :-------------- | :------------------------------- |
| `@orpc/*`（`contract`/`server`/`client`/`openapi`/`json-schema`/`zod`/`effect`/`tanstack-query`/`mcp`） | `2.0.0-beta.55` | 前后端经 `catalog:` 锁定同一版本 |
| `drizzle-orm` / `drizzle-kit`                                                                           | `1.0.0-rc.6`    | 严禁与 `0.45.x` 混用             |

## `0.x` 依赖单文件隔离边界

业务切片（`features/**`）严禁直接导入：

| 依赖包                                | 允许导入边界                                                                               |
| :------------------------------------ | :----------------------------------------------------------------------------------------- |
| `@electric-sql/pglite`                | 仅测试基建、`apps/api/dev/` 轻量开发入口与 `DbService` 适配器                              |
| `redlock-universal`                   | 仅 `apps/api/src/infra/redis.layer.ts`                                                     |
| `oxlint-plugin-boundaries`            | 仅 `.oxlintrc.json`                                                                        |
| `@0xdeafcafe/tslsp-mcp`               | 仅 `scripts/mcp/ts-lsp-mcp.mjs`                                                            |
| `@cap.js/widget`                      | 仅浏览器 `<cap-widget>`（自托管配 `window.CAP_CUSTOM_WASM_URL` / `CAP_CUSTOM_HASHWX_URL`） |
| `@fastify/sse`                        | 仅 `apps/api/src/http/` 适配层                                                             |
| `@opentelemetry/exporter-*-otlp-http` | `0.303.x` 线，仅 `apps/api/src/infra/otel.layer.ts`，须与 OTel SDK `3.2.x` 对齐            |
| `excelize-wasm` / `fflate`            | 仅 `apps/api/src/infra/spreadsheet.ts`                                                     |
| `@shadcn/react`                       | 仅管理台 AI 抽屉 Message Scroller 组件                                                     |
