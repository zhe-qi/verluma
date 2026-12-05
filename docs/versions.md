# 依赖版本基线（`versions.md`）

> **最近核验日期**：`2026-12-02`（对照 `https://registry.npmjs.org` 实查）
> **铁律**：所有 API 签名一律以 `node_modules/` 实际导出为准，严禁凭旧记忆编写。活跃依赖版本统一锁死在 `pnpm-workspace.yaml` 的 `catalog:` 中。

## 稳定 GA 核心基线

| 依赖包                                                  | 锁定版本                      | 说明                                                                                                                                                                        |
| :------------------------------------------------------ | :---------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js                                                 | `>=26.0.0`（实测 `26.7.0`）   | 原生 `Temporal`、稳定 type-stripping（`erasableSyntaxOnly: true`）                                                                                                          |
| pnpm                                                    | `12.26.0`                     | 供应链安全策略统一写在 `pnpm-workspace.yaml`                                                                                                                                |
| `typescript`                                            | `7.0.2`                       | 原生 Go 编译器 GA（`tsc --noEmit`）                                                                                                                                         |
| `effect` / `@effect/vitest` / `@effect/sql-pg`          | `4.2.0`                       | Effect v4 GA（`Context.Service<Self, Shape>()("id")`、`Context.Reference`、`Layer.effect`、`Semaphore.make` 与 `@effect/sql-pg` 生产 PG 驱动）                              |
| `zod`                                                   | `4.6.7`                       | 全仓唯一校验库（契约、环境变量、前端表单）                                                                                                                                  |
| `ts-pattern`                                            | `5.9.2`                       | 纯函数核心（`logic.ts` / `scope-plan.ts`）与语义化 DU 的编译期穷尽模式匹配（`.exhaustive()`）                                                                               |
| `fastify`                                               | `5.12.8`                      | HTTP 入口壳（配套 `@fastify/*` 插件统一锁在 `catalog:`）                                                                                                                    |
| `better-auth` / `@better-auth/drizzle-adapter`          | `1.7.27`                      | 安全补丁版认证底座（`scrypt` + `bearer` + `relations-v2` 适配器 + `defineRelations` 启用 `joins: true` 单 SQL 查询）                                                        |
| `@better-auth/passkey`                                  | `1.7.27`                      | 管理台 WebAuthn 通行密钥注册和免密登录，版本与 Better Auth 对齐                                                                                                             |
| `@cedar-policy/cedar-wasm`                              | `4.15.0`                      | AWS Cedar WASM 鉴权求值引擎                                                                                                                                                 |
| `postgres`                                              | `4.1.1`                       | 迁移/种子 CLI 驱动（`libs/db/migrate.ts`、`libs/db/seed.ts`、`apps/api/src/migrate.ts`）；运行态 `DbService` 已切至 `@effect/sql-pg` 单连接池                               |
| `ioredis`                                               | `6.1.0`                       | 缓存、限流与鉴权版本号 Redis 客户端                                                                                                                                         |
| `@hatchet-dev/typescript-sdk`                           | `1.49.0`                      | Hatchet v1 异步任务与工作流引擎                                                                                                                                             |
| `@modelcontextprotocol/server`                          | `2.4.0`                       | MCP 官方 Server SDK（`@orpc/mcp` 的 peer，提供 `createMcpHandler` 与 Streamable HTTP transport）                                                                            |
| `oxlint` / `oxfmt`                                      | `1.95.0` / `0.80.0`           | 同源 Rust 代码检查与格式化传感器                                                                                                                                            |
| `oxlint-tsgolint`                                       | `7.0.2009`                    | Oxlint 类型感知检查后端，随 `pnpm lint` 和 `pnpm check` 运行                                                                                                                |
| `knip` / `vitest` / `tsdown`                            | `6.48.0` / `5.1.1` / `0.23.7` | 死代码清理、测试运行器、生产构建打包器                                                                                                                                      |
| `knitwork`                                              | `1.3.0`                       | 零依赖 UnJS ESM 代码序列化器（仅限 `libs/registry-plugin` 开发期生成 `domains.gen.ts` / `routers.gen.ts` / `tasks.gen.ts`）                                                 |
| `vite-plus`                                             | `1.9.0`                       | 项目本地 `vp run` 编排开发任务，管理台的 Vite CLI 与 API 热更新共享 Vite+ 内核 `8.4.0`                                                                                      |
| `fast-check` / Stryker                                  | `4.11.0` / `10.1.1`           | 纯函数 property-based 测试 + 增量变异测试（仅 `logic.ts` / contract core，见 `docs/testing.md`）                                                                            |
| `@ast-grep/cli`                                         | `0.51.3`                      | AST 结构化搜索/改写（`pnpm codemod` 安全包装；符号重命名优先本地 TS MCP）                                                                                                   |
| `react` / `react-dom`                                   | `19.3.1`                      | 管理台用 `<Activity>` 保留标签状态，用 `<ViewTransition>` 实现审计日志抽屉的共享元素过渡                                                                                    |
| React Compiler 构建链                                   | `7.29.13` / `0.3.1` / `1.0.0` | `@babel/core` / `@rolldown/plugin-babel` / `babel-plugin-react-compiler`；React 19 内置 `react/compiler-runtime`，无需 `react-compiler-runtime` 运行时包                    |
| `@inlang/paraglide-js`                                  | `3.2.2`                       | 管理台构建期翻译编译器，生成可摇树优化的消息模块和 TypeScript 声明（v3：移除 `additionalFiles`/`experimentalMiddlewareLocaleSplitting`，Vite 默认输出改 `virtual-modules`） |
| `@cap.js/server`                                        | `4.0.5`                       | Cap.js 服务端 PoW 挑战/核验（CJS 默认导出 `Cap` 类，支持自定义 `storage.challenges` / `storage.tokens`）                                                                    |
| `squawk-cli`                                            | `2.74.0`                      | 迁移 DDL 静态门禁（平台二进制经 optionalDependencies 分发，无 postinstall）；`pnpm exec squawk --version` 实测可用                                                          |
| `@effect/opentelemetry`                                 | `4.2.0`                       | Effect v4 OpenTelemetry 适配（peer `effect ^4.2.0`、OTel SDK `>=3.0.0 <4.0.0`；主入口导出 `OtelTracer` / `OtelLogger` / `OtelMetrics` / `Resource`，`NodeSdk` 走子路径）    |
| `@opentelemetry/api`                                    | `1.10.0`                      | OTel 稳定 API（日志信号已并入 API，移除 `@opentelemetry/api-logs`）；全仓单实例，无需 `overrides`                                                                           |
| `@opentelemetry/sdk-trace` / `@opentelemetry/resources` | `3.1.1`                       | SDK 3.x 已将 `sdk-trace-base` / `sdk-trace-node` / `sdk-trace-web` 合并为 `sdk-trace`；`BatchSpanProcessor` / `SimpleSpanProcessor` 改为 `{ exporter }` 选项对象            |
| `@opentelemetry/sdk-logs`                               | `3.1.1`                       | 日志 SDK 随 3.x 转正；`BatchLogRecordProcessor({ exporter })` 用法不变                                                                                                      |
| `@opentelemetry/semantic-conventions`                   | `1.45.0`                      | OTel 语义约定（Effect peer `>=1.33.0 <2.0.0`）                                                                                                                              |
| `safe-stable-stringify`                                 | `3.0.1`                       | 确定性/安全序列化（ESM 默认导出，`configure` 命名导出）                                                                                                                     |
| `content-disposition`                                   | `3.1.0`                       | ESM 版（Node >=22），自带类型；API 为 `create` / `parse` / `format`（**非**旧版可调用默认导出，故不装 `@types/content-disposition`）                                        |
| `csv-parse` / `csv-stringify`                           | `7.0.3` / `6.9.0`             | CSV 流式解析与序列化（零依赖纯 JS，分别收口于表格导入/导出适配）                                                                                                            |
| `saxes` / `string-width`                                | `6.0.0` / `9.0.0`             | XLSX 导入分块解析 XML，导出时按东亚字符宽度估算文本列宽（ESM，Node >=22）                                                                                                   |
| `qrcode.react`                                          | `4.2.0`                       | 管理台在浏览器中生成双因素认证绑定二维码                                                                                                                                    |
| `@modelcontextprotocol/ext-apps`                        | `2.0.4`                       | 公开字典通过 MCP Apps 宿主接收结果和调用工具                                                                                                                                |
| `pino`                                                  | `10.4.0`                      | `libs/runtime` 开发态 NDJSON 异步缓冲落盘（`pino.destination` / `sonic-boom`），与 Fastify 5 内置版本同源                                                                   |
| `empathic`                                              | `2.1.0`                       | API 从模块目录向上查找 pnpm 工作区，定位开发日志                                                                                                                            |
| `@atlaskit/pragmatic-drag-and-drop`                     | `4.0.0`                       | 管理台字典项拖拽排序                                                                                                                                                        |
| `recharts`                                              | `3.11.1`                      | shadcn `chart` 组件底座；3.11.x 依赖的 `reselect@5.2.0` 带 provenance 证明，可通过 `trustPolicy` 供应链门禁                                                                 |

## 显式采纳的预发布版本线

| 版本线                                                                                                   | 锁定版本        | 采纳理由与升级复查窗口                                                                                                                                                        |
| :------------------------------------------------------------------------------------------------------- | :-------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@orpc/*`（`contract`, `server`, `client`, `openapi`, `json-schema`, `zod`, `effect`, `tanstack-query`） | `2.0.0-beta.53` | 需要 `@orpc/effect`、`SmartCoercionHandlerPlugin`、`RequestLimitHandlerPlugin`、`GetMethodCsrfProtectionHandlerPlugin` 及前后端 `catalog:` 同版本锁定；待 `2.0.0` GA 复查升级 |
| `drizzle-orm` & `drizzle-kit`                                                                            | `1.0.0-rc.6`    | 显式选用 1.0 RC（严禁与 `0.45.x` 混用）；待 `1.0.0` GA 复查升级                                                                                                               |

## `0.x` 依赖清单（强制单文件 / 配置层隔离）

业务切片（`features/**`）**严禁**直接导入以下 `0.x` 包：

| 依赖包                                    | 锁定版本  | 隔离边界                                                                                                                                                 |
| :---------------------------------------- | :-------- | :------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@electric-sql/pglite`                    | `0.6.0`   | PG 18 + `uuidv7()` 测试库，仅限测试基建与 `DbService` 适配器导入                                                                                         |
| `redlock-universal`                       | `0.8.10`  | 分布式锁，仅限 `apps/api/src/infra/redis.layer.ts` 单文件封装                                                                                            |
| `oxlint-plugin-boundaries`                | `0.1.0`   | 仅限 `.oxlintrc.json` 架构边界检查配置                                                                                                                   |
| `@0xdeafcafe/tslsp-mcp`                   | `0.1.0`   | 仅限 `scripts/mcp/ts-lsp-mcp.mjs` 本地开发态 TS 7 LSP MCP 封装                                                                                           |
| `@cap.js/widget`                          | `0.1.64`  | 浏览器 `<cap-widget>` Web Component；运行时按 `@cap.js/wasm@0.0.8` 从 CDN 拉取 wasm，自托管需设置 `window.CAP_CUSTOM_WASM_URL` / `CAP_CUSTOM_HASHWX_URL` |
| `@fastify/sse`                            | `0.6.2`   | Fastify 5 SSE 插件（peer `fastify ^5.x`），仅限 `apps/api` HTTP 适配层                                                                                   |
| `@opentelemetry/exporter-trace-otlp-http` | `0.301.2` | 实验包 `0.301.x` 线，与 OTel SDK `3.1.x` 对齐；不得与 2.x sdk 混用                                                                                       |
| `@opentelemetry/exporter-logs-otlp-http`  | `0.301.2` | 实验包 `0.301.x` 线，与 `sdk-logs@3.1.1` 对齐                                                                                                            |
| `excelize-wasm`                           | `0.1.4`   | Excel OpenXML WASM 读写引擎，严格封装于 `apps/api/src/infra/spreadsheet.ts` 单文件适配器后                                                               |
| `fflate`                                  | `0.8.3`   | 零依赖流式 ZIP 解压（防御 `.xlsx` 压缩炸弹与超稀疏表 OOM），仅限 `apps/api/src/infra/spreadsheet.ts` 单文件封装                                          |
