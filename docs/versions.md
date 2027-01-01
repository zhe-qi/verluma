# 依赖版本约束与 API 差异

遇到示例代码编译不过、同事能运行而本机报错的情况，先在仓库根目录运行 `pnpm context --toolchain --json`。对照下面的版本看本机工具、锁文件摘要和信任例外，再检查导入路径和 API 用法。

主工作区在 `pnpm-workspace.yaml` 的 `catalog:` 中声明版本或范围，`pnpm-lock.yaml` 固定实际安装版本。下表列出完整模板的依赖，派生工程只保留所选模块需要的包。文档站独立安装，使用自己的锁文件。

## 关键版本与 API 差异

### 开发环境、构建和测试

| 依赖 / 运行时                                          | 版本线                           | 在本项目中的用法                                                                                                                |
| :----------------------------------------------------- | :------------------------------- | :------------------------------------------------------------------------------------------------------------------------------ |
| Node.js / pnpm                                         | `>=26`（Active LTS） / `12.31.0` | 直接使用内置 `Temporal`。Node.js 运行 TypeScript 时移除类型标注，脚本须满足 `erasableSyntaxOnly: true`                          |
| `typescript`                                           | `7.1.2`                          | 用 Go 编写的原生编译器执行 `tsc --noEmit`，注册表和 lint 使用 `typescript/ast` 及 `typescript/async`、`typescript/sync`         |
| `dependency-cruiser`                                   | `18.9.1`                         | `pnpm arch` 检查运行时传递依赖、同步循环和无法解析的导入                                                                        |
| `vite-plus`                                            | `1.12.0`                         | 用 `vp run`、`vp lint`、`vp fmt` 和 `vp test`。内置 Oxlint `1.99`、Oxfmt `0.84`、tsrs `7.1.0`、tsdown `0.23.11` 和 Vite `8.4.5` |
| `vitest` / `@vitest/browser-playwright` / `@vitest/ui` | `5.1.2`                          | 根单测和管理台 Browser Mode 分开运行                                                                                            |
| `playwright` / `@playwright/test`                      | `1.66.1`                         | 浏览器与测试包保持版本匹配，见[测试指南](testing.md#browser-mode-视觉回归)                                                      |

### 契约、认证和后端服务

| 依赖 / 运行时                                        | 版本线                           | 在本项目中的用法                                                                                         |
| :--------------------------------------------------- | :------------------------------- | :------------------------------------------------------------------------------------------------------- |
| `effect` / `@effect/vitest` / `@effect/sql-pg`       | `4.2.3`                          | 用 v4 的 `Context.Service<Self, Shape>()("id")`、`Context.Reference`、`Layer.effect` 和 `Semaphore.make` |
| `zod`                                                | `4.6.7`                          | 契约、配置与任务载荷的运行时校验                                                                         |
| `better-auth` / `@better-auth/drizzle-adapter`       | `1.7.32`                         | 使用 `relations-v2` 和 `defineRelations` 启用 `joins: true`。`@better-auth/passkey` 保持同版本           |
| `postgres`                                           | `4.4.0`                          | 用于迁移、种子数据和只读数据库诊断。运行时 `DbService` 使用 `@effect/sql-pg`                             |
| `@hatchet-dev/typescript-sdk`                        | `1.53.2`                         | 使用 `/v1` 入口，任务由 API 和 Worker 共享声明                                                           |
| `@cap.js/server`                                     | `4.0.5`                          | CJS 默认导出 `Cap` 类                                                                                    |
| `ai` / `@ai-sdk/openai-compatible` / `@ai-sdk/react` | `7.1.23` / `3.0.112` / `4.0.219` | 模型实现 `LanguageModelV4`。仅 `apps/api/src/infra/ai/ai.layer.ts` 可导入 `@ai-sdk/openai-compatible`    |

<!-- module:external -->

外部助手使用 `@better-auth/mcp` 和 `@better-auth/oauth-provider`，两者与 Better Auth 保持同版本。升级时复测授权码与原同意记录的关联、缩权和撤销后重授，核对 SDK 模型与迁移。

<!-- endmodule -->

### 管理台

| 依赖 / 运行时            | 版本线               | 在本项目中的用法                                                                                                     |
| :----------------------- | :------------------- | :------------------------------------------------------------------------------------------------------------------- |
| `react` / React Compiler | `19.3.1` / `0.164.0` | 通过 `oxc-transform-react` 编译，支持 `<Activity>` 和 `<ViewTransition>`。使用 React 内置的 `react/compiler-runtime` |
| `@inlang/paraglide-js`   | `3.5.1`              | v3 移除 `additionalFiles` / `experimentalMiddlewareLocaleSplitting`，Vite 默认 `virtual-modules`                     |
| `@xyflow/react`          | `13.1.0`             | 用于审批流程设计器，移除审批模块时一起移除                                                                           |

### 日志、追踪和工具库

| 依赖 / 运行时                                   | 版本线             | 在本项目中的用法                                                                                                        |
| :---------------------------------------------- | :----------------- | :---------------------------------------------------------------------------------------------------------------------- |
| `@effect/opentelemetry`                         | `4.2.3`            | 从主入口导入 `OtelTracer`、`OtelLogger`、`OtelMetrics` 和 `Resource`，从子路径导入 `NodeSdk`                            |
| `@opentelemetry/api` / `sdk-trace` / `sdk-logs` | `1.10.0` / `3.2.0` | 日志已并入 `@opentelemetry/api`，无需 `api-logs`。追踪包已合并到 `sdk-trace`。构造 Processor 时传入 `{ exporter }` 对象 |
| `safe-stable-stringify`                         | `3.0.1`            | ESM 默认导出，`configure` 命名导出                                                                                      |
| `content-disposition`                           | `3.1.0`            | 按名称导入 `create`、`parse` 或 `format`，不能直接调用默认导出。包内自带类型，无需另装 `@types/*`                       |
| `knitwork`                                      | `1.3.0`            | 仅限 `libs/registry-plugin`                                                                                             |

## 预发布版本线

以下两套依赖在社区与本项目的完整回归基建中已验证稳定，且在生产场景被广泛采用；仓库经 `catalog:` 统一锁定版本，升级前先跑全量回归。

| 依赖                                                                                                    | 版本            | 约束                             |
| :------------------------------------------------------------------------------------------------------ | :-------------- | :------------------------------- |
| `@orpc/*`（`contract`/`server`/`client`/`openapi`/`json-schema`/`zod`/`effect`/`tanstack-query`/`mcp`） | `2.0.0-beta.55` | 前后端经 `catalog:` 锁定同一版本 |
| `drizzle-orm` / `drizzle-kit`                                                                           | `1.0.0-rc.6`    | 严禁与 `0.45.x` 混用             |

## `0.x` 依赖单文件隔离边界

业务切片（`features/**`）禁止直接导入下表中的包。需要修改数据库适配、分布式锁或表格处理时，先找右栏的适配器或组件，在那里处理第三方 API 的变化。

| 依赖包                                | 允许引用的位置                                                                             |
| :------------------------------------ | :----------------------------------------------------------------------------------------- |
| `@electric-sql/pglite`                | 仅测试基建、`apps/api/dev/` 轻量开发入口与 `DbService` 适配器                              |
| `redlock-universal`                   | 仅 `apps/api/src/infra/redis.layer.ts`                                                     |
| `oxlint-plugin-boundaries`            | 仅 `.oxlintrc.json`                                                                        |
| `@0xdeafcafe/tslsp-mcp`               | 仅 `scripts/mcp/ts-lsp-mcp.mjs`                                                            |
| `@cap.js/widget`                      | 仅浏览器 `<cap-widget>`（自托管配 `window.CAP_CUSTOM_WASM_URL` / `CAP_CUSTOM_HASHWX_URL`） |
| `@fastify/sse`                        | 仅 `apps/api/src/http/` 适配层                                                             |
| `@opentelemetry/exporter-*-otlp-http` | `0.303.x` 线，仅 `apps/api/src/infra/otel.layer.ts`，须与 OTel SDK `3.2.x` 对齐            |
| `@shadcn/react`                       | 仅管理台 AI 抽屉 Message Scroller 组件                                                     |

<!-- module:excelize -->

### Excelize 工作簿

`@verluma/excelize` 使用 Go 1.27.5 和 Excelize v2.11.1，仅 API 的 `infra/spreadsheet.ts` 可导入。

<!-- endmodule -->

<!-- module:csv -->

### CSV 记录

`@verluma/csv` 的 Rust WASM 与 Worker 由 `infra/csv.ts` 管理。该包只允许从根入口调用，必须传入安全预算与中断信号。
`fflate` 仅用于测试构造与检查小型 ZIP 样本。部署时须按实测配置 `VERLUMA_TRANSFER_BUDGET`。
<!-- endmodule -->

<!-- module:printing -->

### PDF 打印

`@verluma/typst` 使用 Typst CLI 0.15.1 和 Noto Sans CJK SC Regular。平台、版本及文件摘要见 [assets.ts](../libs/typst/src/assets.ts)。运行 `pnpm build:printing` 准备资源，模板与字体变更后按[打印样例](../apps/api/src/features/printing/examples/README.md)验收。

<!-- endmodule -->
