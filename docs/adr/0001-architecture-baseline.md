# ADR 0001：核心架构选型基线

- **状态**：已采纳
- **日期**：2026-11-25

## 背景

Verluma 是一套面向 AI 时代的开源 Node.js 全栈 Monorepo 模板，核心围绕确定性契约、低爆炸半径基础设施层与极速机械反馈传感器构建，力求让人类与 AI Coding Agent 都能稳定产出高可靠、高审美的代码。

## 核心决策

1. **运行时与构建**：严格锁定 **Node.js 26 LTS+**（`>=26`），原生使用 `Temporal` 与稳定 type-stripping（`erasableSyntaxOnly: true`）。源码相对导入统一显式带 `.ts` 后缀，禁用 `tsconfig` `paths` 别名；workspace 内部包通过 `package.json` `exports`（开发指 `./src/*.ts`、构建指 `./dist/*.js`）与 `#subpath` 解析。生产构建统一经 `tsdown` 打包输出 `dist/{server,worker,migrate}.js`。
2. **垂直切片 + 纯函数核心 / Effect 边界壳**：摒弃多层级 DDD，每个业务域独立为自包含垂直切片（`errors.ts`、按需 `logic.ts`、`repo.ts`、`service.ts`、`handler.ts`、`index.ts`、`*.test.ts`）。后端编排内核采用 **Effect v4**（`Effect.gen`、`Context.Service<Self, Shape>()("id")`、`Context.Reference`、`Layer.effect`、`Data.TaggedError`），绝不向前端泄漏 Effect 心智。
3. **契约先行**：`@verluma/contract` 作为唯一契约真理源，全仓统一 **Zod v4**（严格纯 JSON 兼容，严禁 `.transform()` 为 `Temporal` 实例）+ **oRPC `2.0.0-beta.x`**，同源自动输出 `/api/rpc/{admin,client,public}/*`、OpenAPI 3.1 REST `/api/v1/{client,public}/*`（禁导出 `/api/v1/admin/*`）以及按需 `@orpc/mcp` 工具。
4. **HTTP 入口壳**：**Fastify 5** 隔离 4 个独立封装作用域（`health` / `auth` / `orpc` / `webhook`）。业务切片（非测试）与 `infra/` 严禁导入 `fastify`。
5. **认证 / 鉴权 / 数据底座**：**Better Auth**（`scrypt` + `bearer` + `joins: true`）负责 AuthN；**AWS Cedar**（`@cedar-policy/cedar-wasm`）配合 `actions.ts` 真理源负责 AuthZ；**PostgreSQL 18 + Drizzle 1.0 RC**（`uuidv7()` + `pgInstant()`）为主库；**Redis（`ioredis` + `redlock-universal`）**负责热缓存与限流；**Hatchet v1** 统一承担异步队列与工作流；**`satnaing/shadcn-admin`** 为配套集成管理后台。
6. **反黑箱可观测**：基于 Effect v4 原生 `Context.Reference` 实现 **Wide Events**（关闭 Fastify 默认请求日志），本地开发渲染彩色结构化终端摘要 + `.logs/dev.ndjson`，生产环境输出纯净 OTLP JSON。
7. **全中文协作约定**：代码标识符、错误码 Key、路由路径、环境变量名与 Conventional Commits 前缀保持英文；代码 `Why` 注释 / JSDoc、文档、错误文案、数据库注释与后台界面统一采用简体中文。
