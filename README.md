# Verluma — 为 AI 辅助开发而设计的 TypeScript 全栈模板

[English](./README.en.md) | 简体中文

[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D26-green.svg)](https://nodejs.org)
[![typescript](https://img.shields.io/badge/typescript-7.0%2B-blue.svg)](https://www.typescriptlang.org)
[![Fastify 5](https://img.shields.io/badge/Fastify-5-202020.svg)](https://fastify.dev/)
[![Effect 4](https://img.shields.io/badge/Effect-4-6741D9.svg)](https://effect.website/)

---

Verluma 在同一个 TypeScript 仓库中提供 Fastify 后端和 React 管理台。后端和管理台共用一份 Zod 契约，接口文档和前端调用的请求、响应类型都由它生成。

<p align="center">
  <img src="./docs/assets/verluma-banner.jpg" alt="Verluma — Developer Platform" />
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#为什么选择-verluma">为什么选择</a> ·
  <a href="#架构全景">架构全景</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#生产部署">生产部署</a>
</p>

## 快速开始

### 前置要求

- **Node.js** `>= 26.0.0`
- **pnpm** `12.26.0`（通过 `npm install --global pnpm@12.26.0` 安装）
- **Docker**（用于本地 PostgreSQL 18、Valkey 8.1（兼容 Redis）、S3 兼容对象存储与 Hatchet Lite 工作流引擎）

<!-- template:start -->

### 从模板生成新项目

在克隆到本地的 Verluma 仓库中生成完整项目，然后进入新目录。

```sh
pnpm template create --out ../my-app
cd ../my-app
```

精简版可在生成命令中加上 `--preset without-import-export`，省去业务导入导出模块。加上 `--dry-run` 可预览所选预设和输出路径。输出目录须位于模板仓库之外，且为新目录或空目录。若只想在本地体验 Verluma，可以直接在克隆的仓库中执行下面的启动步骤。

<details>
<summary>两个预设有什么区别？</summary>

两个预设都保留账号、权限、文件上传下载、审计和 Webhook。精简版移除业务导入导出的契约、任务、页面、依赖和演示数据，沿用已有数据库迁移，禁止为历史导出文件重新签名。

生成器根据 Git 文件清单复制工作树内容，也会收录源码目录中新建的 TypeScript 文件。新增配置、迁移或资源文件后，请先将其纳入版本管理。真实环境配置、编辑器设置、依赖目录、日志和模板工具保留在源仓库。维护模板时，可运行 `pnpm template:check` 验证两个预设；精简版的共享文件差异记录在 `scripts/template/without-import-export.patch`。

</details>

<!-- template:end -->

### 4 步启动本地环境

```bash
# 1. 安装依赖
pnpm install --frozen-lockfile

# 2. 一键初始化（生成 .env → 拉起 Docker 基础服务 → 执行迁移与演示种子 → 创建 S3 桶与 CORS）
pnpm run setup --workflows

# 3. 环境与非特权数据库角色体检
pnpm doctor

# 4. 在开发菜单中选择启动后端 API 与管理控制台
pnpm dev
```

打开[管理台](http://localhost:5173)，用登录页的「快速填入测试账号」登录。开发 API 从 `APP_PORT`（默认 `3000`）开始尝试，端口被占用时自动递增。管理台代理会跟随实际端口，接口文档地址见 API 启动输出的 `docs` 行。

开发菜单默认启动两个应用。项目本地的 Vite+ 按应用标记日志，按 `Ctrl+C` 停止服务。无交互终端时，`pnpm dev` 直接启动 API。

`setup --workflows` 会启用本地 Hatchet。Webhook 默认关闭，此时定时巡检会跳过补投递，手动巡检和重放会提示先配置业务处理器。需要接收第三方回调时，见[接入 Webhook](#接入-webhook)。

<details>
<summary>本地开发与迭代表结构</summary>

> 自建数据库与 Redis 可加 `--no-docker` 跳过本地容器。`--workflows` 会启动 Hatchet Lite（控制台 `http://localhost:8888`）并写入连接配置；轻量场景可用 `HATCHET_PROVIDER=stub` 仅记录任务派发。

### 本地迭代表结构

完成 `pnpm run setup` 后，在根目录 `.env` 中设置 `DATABASE_PUSH_URL`，指向个人可重建库的拥有者连接。修改 Drizzle schema 后运行 `pnpm --filter @verluma/db db:push`，可以反复试字段，不产生迁移文件。

功能定稿后运行 `pnpm --filter @verluma/db db:generate`，审查 SQL，按需补充数据回填，再运行 `pnpm --filter @verluma/db db:check-ddl`。将 `DATABASE_MIGRATE_URL` 指向另一份处于上一版的数据库，用 `pnpm --filter @verluma/db db:migrate` 验证升级。已经 `push` 的库没有这次迁移的执行记录，直接重放可能遇到表或列已存在。

</details>

## 为什么选择 Verluma

Verluma 的设计源于 [clhoria-template](https://github.com/zhe-qi/clhoria-template) 一年多的生产实践。

在高频迭代与 AI 辅助编码并行的项目里，代码库最容易在四个地方悄然腐化：**契约漂移**（后端、文档与前端类型脱节）、**层级泄漏**（Service 混写 SQL、跨模块直连表、副作用侵入纯逻辑）、**静默缺陷**（Effect/异步误用、非原子状态流转、弱测试只验证自己写出的 Bug）以及**高危变更**（破坏性 DDL、越权或权限漏判）。

- **契约即唯一真理源（Contract-First）**：`@verluma/contract` 基于 Zod v4 统一定义各分域接口与权限点，一份定义同步驱动 oRPC RPC、OpenAPI 3.1 + Scalar 文档、MCP 工具（`/api/mcp`）、前端强类型调用与 `<Can />` 权限组件。
- **架构检查（Harness-Engineered）**：在 `service.ts` 中直接导入 `drizzle-orm`，或在一个切片中导入另一个切片的 `repo.ts`，都会触发 lint 错误。CI 还会检查破坏性 DDL 和 Cedar 权限策略，纯逻辑则通过属性测试与增量变异测试验证。
- **开箱即用的生产底座（Production-Ready）**：内置 17 大系统业务域（含 AI 助手治理域与 Rust WASM 盲水印溯源）、双角色数据库隔离、Wide Events 可观测性与安全日志外发/归档、Hatchet v1 异步工作流、S3 预签名直传、实时 SSE 站内信以及独立可部署的管理控制台。

## 架构全景

### FCIS + 六边形架构分层定责

业务切片扁平放置在 `apps/api/src/features/<切片>/`，契约放置在 `libs/contract/src/domains/<域>/`。`@verluma/registry-plugin` 按目录约定自动生成 `domains.gen.ts`、`routers.gen.ts`、`tasks.gen.ts` 与 `ai-capabilities.gen.ts`（`pnpm gen` / `pnpm gen:check`），消除手写胶水 `index.ts`；`apps/api/src/composition/layers.ts` 统一装配基础设施与服务依赖。新增切片时，`pnpm slice <名称> --group <分组> --label "<中文名>" --wire` 会自动生成骨架并接入契约、权限与注册表。

每个后端业务域保持自包含的 4 文件结构，依赖方向由 `oxlint` 自定义规则机械守卫，禁止越界导入：

| 文件                     | 架构角色                          | 允许依赖                                                              | 机械禁止                                                |
| :----------------------- | :-------------------------------- | :-------------------------------------------------------------------- | :------------------------------------------------------ |
| `logic.ts`               | 纯函数核心（Functional Core）     | `@verluma/contract`、`ts-pattern`、纯工具与类型                       | `effect`、`#infra/*`、`@verluma/db*`、`node:*`          |
| `service.ts`             | Effect 命令壳（Imperative Shell） | `effect`、`#shared/*`、`#infra/*.layer`、`logic.ts`、`repo.ts`        | `drizzle-orm`、`@verluma/db/schema`、直接拼装 SQL       |
| `repo.ts`                | 出站适配器（Driven Adapter）      | `drizzle-orm`、`@verluma/db/schema`、`#shared/scope-sql`、`DbService` | 跨切片导入其他 `repo.ts`、除 `DbService` 外的副作用端口 |
| `router.ts` / `tasks.ts` | 入站适配器（Driving Adapter）     | `@orpc/*`、`@verluma/contract`、本切片 `service.ts`                   | 绕过 Service 访问 `repo.ts`、编排领域规则               |

## 核心能力

### 1. 契约先行与分域安全边界

- **多协议同源派生**：契约按域组织（默认 `admin` / `client` / `public`），各域独立配置协议暴露：`admin` 仅走 `/api/rpc/admin/*`，`client` 与 `public` 同时提供 `/api/rpc/*` 与 OpenAPI 3.1 `/api/v1/*`，声明 `mcp: true` 的过程自动挂载到 `/api/mcp`。
- **认证与防穿透隔离**：Better Auth（`scrypt` + `bearer` + `username` + TOTP 两步验证 + Passkey + DBSC 设备绑定会话 + 单 SQL 会话查询）；浏览器 Cookie 域强制 `Origin` / `Sec-Fetch-Site` 与 GET CSRF 防护，Bearer REST 域剥离 `Cookie` 头避免穿透。
- **AWS Cedar 鉴权与数据权限**：`ACTIONS` 作为唯一权限点真理源，同时约束后端 `authorize()` 与前端 `<Can />`。主干为单租户 + 部门树行级数据权限（`ALL` / `DEPT_AND_CHILDREN` / `DEPT_ONLY` / `CUSTOM` / `SELF_ONLY`），并提供 Opt-in PostgreSQL 多租户 RLS 原语（`tenantColumns` / `withTenant` / `CurrentTenant` 与隔离单测）。

### 2. PostgreSQL 18 数据底座与迁移护栏

- **现代 PG 18 原语**：原生 `DEFAULT uuidv7()` 主键、自定义 `pgInstant` 映射原生 `Temporal.Instant`，所有状态跃迁与资金/库存更新采用条件原子 SQL（`UPDATE ... WHERE id = $1 AND status = $2 RETURNING *`），消除先查后改竞态。
- **双账号权限隔离**：迁移使用拥有者账号（`DATABASE_MIGRATE_URL`），应用运行态使用受限角色 `verluma_app`（`NOSUPERUSER`、`NOBYPASSRLS`、无 DDL 权限），降低运行期误操作与注入爆炸半径。
- **数据库迁移**：个人开发库支持 Drizzle `push`。共享环境使用 Drizzle 生成的 SQL，由 Squawk（`db:check-ddl`）检查，再在会话锁和超时约束下通过 Drizzle 官方迁移器执行。`@verluma/db-comments` 增量同步 PostgreSQL 中文注释。

### 3. 内置 17 大系统模块（前后端完整闭环）

系统切片覆盖账号安全、组织权限、数据治理、AI 助手治理、盲水印溯源、消息通知与运维排障。

<details>
<summary>查看模块清单</summary>

| 模块            | 说明                                                                                                                           |
| :-------------- | :----------------------------------------------------------------------------------------------------------------------------- |
| `auth`          | 会话快照（`auth.me`）、资料与头像预签名直传、受审计改密、TOTP 两步验证（2FA）、Passkey 与 DBSC 设备绑定会话                    |
| `users`         | 用户全生命周期（启停/软删/批量操作）、重置密码、部门归属、角色分配与部门数据范围过滤                                           |
| `roles`         | 角色配置、权限点集合、5 级数据范围策略、内置角色保护及按角色查询/批量维护成员                                                  |
| `departments`   | 树形组织架构、`ancestors` 路径维护、部门负责人配置与子节点/成员删除保护                                                        |
| `dicts`         | 字典类型与字典项管理，支持公开字典与管理端字典分域查询                                                                         |
| `params`        | 系统参数配置，同时示范 Offset 分页与 Cursor 游标分页（`(sortByVal, id)`）                                                      |
| `resources`     | S3 / MinIO 私有桶预签名直传、上传确认（`confirmUpload`）与签名下载                                                             |
| `exports`       | 基于 Hatchet v1 的异步 CSV / XLSX 导出任务、状态追踪、完成消息通知与结果预签名下载                                             |
| `imports`       | 基于 Hatchet v1 的异步批量导入任务、模板下载、预签名上传与错误行报告下载                                                       |
| `notices`       | 系统公告管理（草稿/发布/撤回原子状态机）、富文本编辑、置顶、按全员/部门/角色定向可见与已读回执统计                             |
| `notifications` | 个人统一收件箱（站内信 + 可见公告）、未读数汇总、单条/全部已读与 SSE 实时推送                                                  |
| `sessions`      | 在线会话查看与强制吊销（`session:revoke`）                                                                                     |
| `audit-logs`    | 关键管理操作审计日志（前后快照 + `traceId`）与独立登录日志（成功/失败溯源），支持 5W 安全日志实时外发与 `.jsonl.gz` 归档清理   |
| `dashboard`     | 真实数据驱动的概览看板聚合（`7d/30d/90d` 趋势、KPI 环比、模块排行、健康雷达与近期动态）                                        |
| `ops`           | 运维工作台：Runtime/健康探针监控、Redis `SCAN` 缓存治理与权限缓存刷新、Webhook 回调查询与手工重放                              |
| `ai`            | 管理台内置 AI 助手与治理域：对话流、页面上下文深拉、待审批写操作提案、授权闸门不可变快照回放、AI 审计页与 `ai:eval` 评估       |
| `watermarks`    | 服务端盲水印签发、防篡改上报与截图溯源查询，底层由 Rust [`watermark-wasm`](./libs/watermark-wasm/README.md) 提供渲染与离线解码 |

</details>

### 4. 管理控制台（`apps/admin`）

- **现代前端架构**：React 19（全局启用 React Compiler）+ Vite 8 + TanStack Router / Query / Table / Form + Tailwind CSS v4 + Base UI（`@base-ui/react`）+ Recharts + Paraglide 多语言 + OKLCH 双态与毛玻璃主题色板。
- **零数据库菜单耦合**：摒弃传统 `sys_menu` 后端路由表，前端静态声明路由与导航并直接消费 `@verluma/contract/permissions` 的 `Permission` 类型；写操作统一使用 `<Can />` 声明式裁切。
- **完整中后台体验与错误映射**：内置 `ListPageShell`、`DetailDrawerShell`、`DashboardShell` 三套页面骨架，支持多风格标签页（TabBar）、全局命令菜单与热键、富文本公告、Header 实时 SSE 消息铃铛、AI 助手抽屉与 AI 审计回放页；`applyServerError()` 自动将后端 `400/422` 校验错误精准回填至 `TanStack Form` 表单字段，并在 Toast 中提供一键复制 `traceId`；配套 Vitest Browser Mode 视觉回归与 Playwright Smoke E2E。

<p align="center">
  <img src="./docs/assets/admin-dashboard.png" alt="Verluma 管理控制台 — 概览看板" width="49%" />
  <img src="./docs/assets/admin-users.png" alt="Verluma 管理控制台 — 用户管理" width="49%" />
</p>

### 5. 反黑箱可观测性与生产运行态

- **Wide Events 单一日志出口与安全日志独立通道**：关闭 Fastify 默认请求日志，由 Effect `WideEventCollector` 为每个请求/任务输出一条结构化宽事件（自动脱敏凭证），开发态同时输出终端彩色摘要与 `.logs/dev.ndjson`（内置 `suspected N+1` 与慢事务告警），生产态对接 OTLP（含 AI `ai.generate` → `ai.step` → `ai.tool` 三层链路追踪，本地 Docker 已预配 Aspire Dashboard）。管理审计与登录日志独立落库，支持提交后实时外发（`LogDrainService`）与对象存储 `.jsonl.gz` 归档清理（`LogArchiveService`）。
- **稳健运行态基础设施**：`/healthz`（零外部依赖存活探针）与 `/readyz`（感知停机状态 `draining -> 503`）、Effect `bootstrap(Layer)` 拓扑逆序平滑停机、通用 HMAC Webhook 验签落库与 `SKIP LOCKED` 兜底消费、SSE 实时通知以及 Cap.js PoW 人机验证集成。

## 常用命令

<details>
<summary>按用途查看命令</summary>

| 分类            | 命令                                                  | 说明                                                                                  |
| :-------------- | :---------------------------------------------------- | :------------------------------------------------------------------------------------ |
| **开发**        | `pnpm run setup` / `pnpm doctor`                      | 一键初始化环境 / 依赖与非特权角色体检                                                 |
|                 | `pnpm dev`                                            | 交互选择启动 API、管理台或两者                                                        |
|                 | `pnpm dev:api` / `pnpm dev:admin`                     | 跳过菜单，单独启动 API 或管理台                                                       |
|                 | `pnpm dev:all`                                        | 跳过菜单，同时启动 API 和管理台                                                       |
|                 | `pnpm --filter @verluma/api dev:worker`               | 启动独立 Hatchet 异步任务 Worker                                                      |
| **检查与测试**  | `pnpm gen` / `pnpm gen:check`                         | 生成或校验契约、路由、任务与 AI 能力注册表                                            |
|                 | `pnpm check`                                          | 本地全量检查（`gen:check` + `typecheck` + `lint` + `format:check` + `test` + `knip`） |
|                 | `pnpm check:ci`                                       | CI 等价全量检查（含 `db:check-ddl`、`authz:validate` 与 `template:check`）            |
|                 | `pnpm mutation` / `pnpm mutation:all`                 | 增量变异相对 `HEAD` 变更的纯函数 / 全量变异测试                                       |
|                 | `pnpm --filter @verluma/admin test:browser`           | 运行管理台 Vitest Browser Mode 组件与视觉回归测试                                     |
|                 | `pnpm --filter @verluma/admin test:e2e`               | 运行管理后台 Playwright Smoke E2E                                                     |
| **脚手架与 AI** | `pnpm slice <name> --group <g> --label "<名>" --wire` | 生成纯规则 FCIS 垂直切片并自动接线（支持 `--dry-run`）                                |
|                 | `pnpm ai:eval --dry-run`                              | 运行 AI 助手真模型评估与基线回归（支持 `--baseline` / `--judge`）                     |
|                 | `pnpm logs -- --warnings`                             | 检索 `.logs/dev.ndjson` 宽事件（支持 `--trace` / `--errors` / `--job`）               |
|                 | `pnpm codemod -- --pattern ...`                       | `ast-grep` 结构化 AST 搜索与改写（默认预览，`--apply` 写盘）                          |
|                 | `pnpm mcp:ts`                                         | 启动本地 TypeScript 7 符号 MCP 服务                                                   |
| **模板定制**    | `pnpm rename <name>`                                  | 一键去品牌换名（支持 `--dry-run` 预览）                                               |

</details>

## 生产部署

生产环境请独立生成至少 32 字符的随机 `BETTER_AUTH_SECRET`。开发初始化命令 `pnpm run setup` 会写入演示数据，仅在开发或测试库运行。

- **后端镜像（[Dockerfile](./Dockerfile)）**：通过 `vp pack` 构建独立产物 `dist/{server,worker,migrate}.js`，同一镜像可按角色拆分部署：
  - 发布前置迁移：`node apps/api/dist/migrate.js`（严禁在 API 进程启动时自动执行迁移）
  - API 服务：`APP_ROLE=api node apps/api/dist/server.js`（或单实例 `APP_ROLE=all`）
  - 异步 Worker：`docker build --target worker -t verluma-worker .`，该镜像默认运行 Worker，仅 API 镜像使用 HTTP 健康探针
- **管理台镜像（[apps/admin/Dockerfile](./apps/admin/Dockerfile)）**：Nginx 静态托管 SPA，可通过 `--build-arg VITE_API_BASE_URL=...` 指定独立 API 域名，或同域反代 `/api/*`。

### 接入 Webhook

1. 实现幂等的 `WebhookEventProcessor`。在 [API 启动入口](./apps/api/src/composition/server.ts)和 [Worker 启动入口](./apps/api/src/worker.ts)调用 `acquireCoreAppRuntime(env, { health, webhookProcessor })` 时传入同一个业务处理器。
2. 使用内置 HMAC 适配器时，为两个进程设置 `WEBHOOK_PROVIDER_NAME`（默认 `generic`）和独立的 `WEBHOOK_HMAC_SECRET`。配置密钥后，启动时会检查是否已装配处理器。启动真实 Hatchet Worker，可用 `APP_ROLE=all` 或分别运行 API 和 Worker。
3. 向 API 发送 `POST /webhooks/<provider>`。内置适配器要求 JSON 报文包含事件 ID（例如 `{"id":"evt-001"}`），并携带秒级 Unix 时间戳 `x-webhook-timestamp`（允许偏差 5 分钟）。`x-webhook-signature` 为对「时间戳 + 换行 + 原始请求体」计算的 HMAC-SHA256 十六进制签名。使用自有验签协议的渠道需实现对应的 `WebhookProviderAdapter`，参见[适配器接口](./apps/api/src/infra/webhook-adapters.ts)。
4. 有效请求返回 `204` 表示事件已接收。进入管理台 Webhook 页面，按事件 ID 查看 Worker 是否处理成功。

## 常见问题（Q&A）

> 以下内容包含较强的个人主观看法与工程取舍，源自作者在真实生产环境中的实践与判断，不代表唯一标准答案。如果你的团队或业务场景有不同诉求，按需取舍即可。

<details>
<summary>展开查看完整 Q&A（共 21 问：语言与架构选型、框架对比、AI 门禁与定位）</summary>

### 为什么选择 Fastify，而不是 Hono、Elysia 或 NestJS？

- **为什么不是 Hono**：上一个模板 [clhoria-template](https://github.com/zhe-qi/clhoria-template) 用的就是 Hono。当时选它还留着一份“以后说不定要适配 Bun / Deno 或其他运行时”的念想；但一轮实践下来，现在已经不考虑跨运行时兼容了——服务端直接坚定押注 Node.js 生态最务实，省心且上限够高。回到框架本身，Hono 在接入 Zod 做完整契约校验与服务端扩展时仍有不少细节摩擦，整体生产级插件生态也不如 Fastify 成熟。上个模板还是可以用的，如果比较喜欢用hono可以接着用的。
- **为什么不是 Elysia**：Elysia 与 Bun 原则上相对绑定，既然已经决定不押注 Bun、全面回归 Node.js，自然也就没必要选它。
- **为什么不是 NestJS**：如果是 10 人以上团队协作的大型项目，NestJS 确实是比较稳妥的规范选择；但 Verluma 的定位本来就是服务**中小型团队（后端 10 人以下）**——说句实话，日常业务里并没有那么多真正称得上“大型”的项目。在这个体量下，NestJS 的装饰器、模块样板和 IoC 容器不仅偏重，多套一层框架抽象也会带来额外的性能损耗，而且实测下来 AI 写 NestJS 的效果并没有预想中好。更何况，NestJS 的价值很大程度上在于“缺乏架构约束时兜底一套规范”，而 Verluma 已经通过 FCIS + 六边形边界和机械门禁搭好了相对完善的架构，没必要再叠一层重型框架。

明确跑在 Node.js 上之后，Fastify 5 的插件封装作用域（隔离 `health` / `auth` / `rpc` / `webhook`）、成熟的安全基线和吞吐性能，显然更契合当前需求。

### 为什么选择 TypeScript，而不是其他后端语言？

- **全栈统一与极致的 AI 协同效率**：TypeScript 实现了前后端语言与类型系统的彻底统一，接口契约与数据模型可以直接复用，大幅降低了全栈开发的上下文切换成本。更重要的是，在 AI 辅助编程时代，TypeScript 不仅拥有最庞大的生态与语料支持，其强大的静态类型系统还能作为天然的“纠错护栏”，在编译期直接拦截 AI 生成代码中的绝大多数结构性错误，研发人效极高。
- **客观看待“单线程”争议**：绝大多数业务系统的瓶颈在于 I/O 密集型操作（数据库查询、缓存读写、网络请求），而非纯 CPU 运算。Node.js 基于事件循环的异步非阻塞 I/O 模型，处理高并发 I/O 场景本就游刃有余；在生产环境中，通过多进程或容器多实例即可轻松吃满多核 CPU，配合原生 Worker Threads 也能妥善隔离常规的后台计算任务。
- **平滑的性能逃生舱（Rust + napi-rs / WASM）**：选择 TypeScript 并不意味着放弃底层性能。当系统真正出现极端的 CPU 密集型热点（如复杂文件解析、加解密、图像处理等）时，完全无需为了局部瓶颈去重构整个后端技术栈——借助成熟的 napi-rs 或 WebAssembly，配合 AI 极低成本地编写独立的 Rust 模块来接管核心计算（仓库内置的 [`watermark-wasm`](./libs/watermark-wasm/README.md) 盲水印模块就是这套模式的现成示范），既保留了 TypeScript 的高开发效率，又拥有接近原生的执行性能上限。

### 为什么是模块化单体，而不是微服务？

单体不是原罪，过早微服务才是。

- **研发与运维心智负担更低**：在团队规模和业务边界还没逼着你多团队独立交付之前，单体天然省掉分布式事务、跨服务链路追踪和复杂的部署编排，本地调试、全局重构、线上排障都快得多。边界不靠多拆服务去守，而是靠严格的模块化约束，同样能保持清晰。
- **微服务解决的是组织问题，不是银弹**：过早拆分，多半落进“分布式单体”的坑——分布式系统的复杂度一个没少，独立演进的红利一点没吃到。
- **扩展路径足够平滑**：应用层保持无状态，多实例水平扩容（Horizontal Scaling），再配上缓存、消息队列和数据库读写分离，绝大多数高并发场景就够用了。哪天某个模块真的出现极端资源倾斜或独立扩缩容需求，再顺着现有清晰边界按需拆成独立服务，成本也远低于一上来就全盘微服务化。

### 为什么选择 PostgreSQL 18，且坚持不过早分库分表？

- **功能完备，减少组件拼装**：PostgreSQL 拥有极其扎实的查询优化器、严谨的 SQL 标准支持，以及 JSONB、数组、全文检索乃至 pgvector 等丰富的原生与扩展能力。很多场景下无需额外引入 MongoDB 或 Elasticsearch，就能显著降低系统架构的复杂度。再加上 PostgreSQL 18 引入的异步 I/O（AIO）、原生 UUIDv7、联合索引跳跃扫描（Skip Scan）等底层优化，现代硬件下的单机性能已经非常强悍。
- **拒绝“教条式”过早分库分表**：许多团队习惯在项目初期就引入分库分表，这往往源于早期硬件条件下的历史惯性。一旦过早分片，系统将直接失去跨表 JOIN、外键约束和本地 ACID 事务的便利，研发与运维成本会成倍飙升。实际上，数据库的瓶颈取决于热点数据体积与读写并发，而非单纯的“行数”。在现代 NVMe SSD 与大内存环境下，合理建模和索引优化后的单机 PostgreSQL 足以稳定承载数千万乃至亿级数据。
- **渐进式的容量演进路线**：当单表数据量真正增长到亿级（尤其是日志、订单等时序类业务）时，优先使用 PostgreSQL 原生的声明式分区表（Partitioning），即可有效解决索引膨胀、热数据缓存命中率下降、VACUUM 维护耗时以及历史冷数据归档清理等核心问题。只有当业务增长到单机物理 I/O 或写入吞吐真正触及天花板时，再按需演进至读写分离、垂直拆库或分布式集群，才是更务实的工程选择。

### 能不能只维护一个 PostgreSQL？

对中小团队来说，把 PostgreSQL、Redis、对象存储、工作流引擎拆成四套独立组件，运维面和账单都会明显变重。Verluma 在方向上认可“尽可能收敛到 PostgreSQL”，但需要说清楚当前边界：默认运行态仍是 PostgreSQL + Redis + S3 兼容存储 + Hatchet + OTLP，暂未提供开箱即用的“单 PG”preset。

- **已经在 PostgreSQL 里的部分**：会话、审计、幂等、业务数据以及 Hatchet 的任务状态都落在 PostgreSQL（Hatchet Lite 复用同一实例的独立库）。开发态可用 `HATCHET_PROVIDER=stub` 跳过工作流容器，但 stub 只记录派发、不执行任务，生产环境仍要求 `real`。
- **尚未收敛的部分**：Redis 承担鉴权缓存、版本号 `INCR`、SSE 跨实例 Pub/Sub 与分布式锁；对象存储走 S3 协议；可观测性要求 OTLP 端点。三者当前都由组合根绑定为生产实现，内存/`layerStub` 只服务于测试。
- **可切换的边界已经留好**：`RedisService`、`StorageService`、`HatchetService` 都以 Effect Service 隔离在 `apps/api/src/infra/`，业务切片只依赖接口。真要落“单 PG 精简档”，可以在此基础上用 PG 表缓存、`LISTEN/NOTIFY`、advisory lock、大对象/本地磁盘，以及 `SKIP LOCKED` 或 pgmq 承接队列，再通过一个轻量 preset 切换组合根，而无需改动业务代码。

换句话说：单 PG 在现有架构里是**成本可控的演进方向**，而非已经交付的默认形态。追求最小运维面的团队可以据此评估削减 Redis / S3 / 工作流组件的收益与代价。

### 为什么要“重复造轮子”？市面上不是已经有 Yudao、RuoYi、Cool-Admin 了吗？

我自己其实也是彻头彻尾的“拿来主义”——但凡市面上有完全契合需求的开源方案，有人帮我持续维护、我直接拿来就用，我巴不得省下这份力气，没人会闲着没事去重复造轮子。

动手做 Verluma，恰恰是因为这些成熟方案不符合我当下的工程诉求：它们大多围绕传统人工开发与数据库驱动配置演进，而我在 AI 深度参与编码的今天，更看重**全栈 TypeScript 契约唯一真理源、机器可验证的架构门禁，以及克制现代的基础设施**。工具没有绝对好坏，只有适不适合——现有框架能满足你，继续用就好；Verluma 只是为有同样工程取向的人多提供一个选择。

### 为什么选择 Effect？学习成本值得吗？

如果纯靠人手写，Effect 确实有一定上手门槛；但在 **AI 辅助编程时代，综合权衡下来明显利大于弊**：

- **把隐性错误与依赖显式写进类型**：`Effect<A, E, R>` 让预期业务错误（`E`）和外部端口依赖（`R`）都在编译期清晰可见，大幅降低 AI 漏传依赖或静默吞错的概率。
- **天然契合六边形架构与测试**：`Context.Service` + `Layer` 原生充当端口与适配器，生产接真实数据库、缓存和存储，测试直接切 `layerStub()`，无需额外引入重型 DI 容器或脆弱的全局 mock。
- **原生解决生产级运行态难题**：拓扑逆序优雅停机（`bootstrap(Layer)`）、请求级上下文传递（`CurrentTx`、`CurrentWideEvent`）、结构化并发与 `AbortSignal` 中断传播都是内置能力，不用手搓脆弱的清理胶水。

同时我们也做了严格的**心智隔离**：Effect 只收敛在后端 `service.ts` 与 `infra/` 壳层，不侵入 `logic.ts` 纯函数，更不向前端管理台泄漏；仓库还配套了专门的 Effect v4 规范与 `verluma/*` lint 规则，机械拦截 AI 常见的 Effect 误用。

### 为什么选择 AWS Cedar，而不是 Casbin？

上一个模板 [clhoria-template](https://github.com/zhe-qi/clhoria-template) 用的是 Casbin，实战下来在常规业务里觉得没必要再沿用它；切到 AWS Cedar（Rust 编写，通过 `@cedar-policy/cedar-wasm` 在 Node.js 中本地求值）主要出于两点考虑：

- **契约同源 + 静态校验**：权限点由 `@verluma/contract` 的 `ACTIONS` 唯一生成 `cedar.schema.json`，CI 阶段直接运行 `cedar validate`，策略语法错误或权限点漂移在上线前就会被机械拦住。
- **预留行级与复杂权限上限**：在满足动作级 RBAC 的同时，也兼顾了未来可能涉及的 ABAC 属性判定、策略模板（ReBAC）与部门行级数据权限扩展，不必等业务复杂后再推倒重来。

当然，也不必盲目追求“一步到位”：如果你的业务只是标准的常规后台权限、没有更复杂的策略诉求，`clhoria-template` 的权限体系在它的场景里已经足够完善，完全可以直接让 AI 把那套更轻量的权限方案搬过来用。

### Cap.js 是干嘛的？能直接拿来做 C 端或短信防刷吗？

- **Cap.js 是什么**：一个轻量、可自托管的 **PoW（工作量证明）人机验证**组件。前端通过浏览器 WASM 计算多组 SHA-256 哈希题换取一次性令牌，服务端结合 Redis `GETDEL` 原子核销防重放。它不依赖第三方云账号、无隐私追踪、用户几乎无感，能有效抬高自动化脚本暴力撞库的算力成本。
- **使用边界（重要）**：**建议只把 Cap.js 用在管理后台登录这类轻量防护场景**。面向 C 端的公开入口——**尤其是短信验证码防刷**——不要拿 Cap.js 硬扛，面对打码平台或分布式算力群控很难兜住资损风险，这类场景务必接入**阿里云验证码**等专业云厂商的行为验证与风控服务。

### 为什么不用 DDD，而是选择 FCIS + 六边形架构？

传统重型 DDD 里的多层目录、聚合根、值对象和领域服务，本质上是**写给人读、帮人类大团队在脑中对齐概念**的；但放到 AI 辅助编码场景下，过深的目录层级和抽象跳板反而会增加上下文负担，让 AI 更容易写出冗余胶水或破坏边界。

**FCIS（函数核心 / 命令壳）+ 六边形架构**在兼顾人类阅读清晰度的同时，更接近 **AI 编写代码的工程最佳实践**：每个切片固定 `logic.ts` / `service.ts` / `repo.ts` / `router.ts` 四个文件，结构扁平、定位直接；纯函数核心可脱离数据库毫秒级跑属性测试与增量变异测试；依赖方向全部由 `oxlint` 规则机械守卫，AI 一写越界立刻报错，比靠人工 Review 死记硬背可靠得多。

### Node.js 26 会不会太激进了？

有没有可能 **Node.js 26 本身就是当前的 LTS 版本**？

而且生产环境我一向建议紧跟最新的维护版本，而不是死守几年前的老版本——近期 Node.js 依然在持续披露并修复高危安全漏洞，停留在旧版本往往意味着背着已知漏洞裸奔。站在 Node 26 LTS 上，还能零配置直接用上原生 `Temporal` 与稳定的 TypeScript 类型擦除，少一堆历史垫片和构建胶水。

### 市面上模板这么多，为什么选择 Verluma？

先把话说在前头：我一直专注于 **AI Agent 工程化落地**，这套模板本身有一定技术门槛，**本来就不适合完全没有基础的新手**。

它也不是一拍脑门让 AI 随手生成的演示仓库，而是基于我过去几年的全栈开发与真实生产环境经验，从上一代模板不断踩坑、复盘和重构沉淀下来的结果。里面的每一项依赖选择、每一条架构约束与安全门禁，背后都是真实踩过的坑。前期能帮你省下大量调研、搭基建和排雷的时间；等项目跑进中后期、业务持续膨胀时，手里有一套边界清晰、经得起 AI 与人共同高频迭代的可靠架构，你会庆幸一开始选对了底座。

### 为什么依赖版本都这么新（甚至有 beta / rc），这能上生产吗？

先看事实：Verluma 的核心基线（Node 26 LTS、TypeScript 7、Effect 4、Fastify 5、Zod 4、Better Auth、Cedar WASM、React 19 等）绝大多数都是**正式 GA 版本**；全仓仅有 `@orpc/*`（`2.0.0-beta.x`）和 `drizzle-orm` / `drizzle-kit`（`1.0.0-rc.x`）两条在 [版本基线](./docs/versions.md) 中显式登记的预发布线，且所有活跃依赖都通过 `pnpm-workspace.yaml` 的 `catalog:` 锁死了精确版本。

Beta 和 RC 并不是早期 Alpha，核心 API 与运行态已经相当稳定，配合全仓类型检查、单元/集成测试与 E2E 回归兜底，完全可以稳妥上生产。相反，习惯性认为“旧版才稳”往往才是更大的隐患——老版本里藏着大量早已修复的历史 Bug、安全问题和类型缺陷；与其日后被迫经历痛苦的跨代重写，不如在可控范围内尽早站在更健康的新版基线上。

### 为什么不做 `sys_menu` 数据库动态菜单？

数据库动态菜单本来就不是最佳实践，反而像 **Refine** 那样在代码里声明式维护资源与路由、再由权限控制可见性与操作，才是更健康的做法。

页面组件本身就写在前端代码里，把路由硬塞进 `sys_menu` 表只会造成“代码与数据库双写漂移”、丢掉前端路由类型安全，每次发版还要手工同步一堆菜单 SQL。路由跟代码走，数据库只管角色与 `Permission` 动作点，干净得多。

### 为什么选 oRPC，而不是 tRPC / 传统 REST？

以前试过 tRPC，路由和类型一复杂起来 IDE 类型推导就非常卡，甚至卡到类型根本加载不出来。

除此之外，tRPC 只管内部 RPC，对外 OpenAPI 和 MCP 得靠插件硬拼；oRPC 一份 Zod v4 契约就能同源派生 `/api/rpc/*`、标准 OpenAPI 3.1 REST `/api/v1/*` 和 `/api/mcp`，还按 `admin` / `client` / `public` 分域隔离暴露边界，整体体验顺手得多。

### 为什么选 Drizzle，而不是 Prisma？

简单直接一点：**Prisma 不好用，就这么回事。**

Drizzle 贴近原生 SQL、没有多余的黑盒抽象，写条件原子更新、动态部门数据范围拼接和自定义 `pgInstant` 都更直接。

### 为什么选 Hatchet，而不是 BullMQ / Temporal？

BullMQ 寄居在 Redis 上，持久化和复杂任务观测偏弱，往往还得自己补后台面板；Temporal 能力强，但运维和心智成本对常规业务系统太重。

Hatchet 任务状态直接落 PostgreSQL、自带控制台、重试与工作流编排都开箱即用，体量刚好卡在甜蜜点；本地开发还能用 `HATCHET_PROVIDER=stub` 零容器跳过，轻量场景无负担。

### 为什么选 Better Auth，而不是手写 JWT 或 Clerk / Auth.js？

认证是安全重灾区——密码哈希、会话固定、CSRF、TOTP 2FA、Passkey、DBSC 设备绑定，任何一个细节手搓都容易埋雷，没必要自己写一套 JWT 造坑；相比 Clerk 这类 SaaS 认证，数据完全留在自己数据库里，没有按人头计费与厂商锁定。配合 Drizzle `relations-v2` 启用 `joins: true` 单条 SQL 查会话，同时兼顾浏览器 Cookie 域与纯 Bearer API 域，省心且可控。

### 为什么这么多 Lint、DDL 门禁和变异测试？写业务会不会很累？

这套门禁的核心服务对象其实是 **AI Agent**（Harness Engineering），而不是拿来折磨人的。

AI 写代码速度极快，但也极容易在你不注意的地方跨层导入、改坏表结构或写“永远通过的水测试”。把这些规矩前移给 `oxlint`、Squawk、Cedar 校验和增量变异测试做机械拦截，比靠人工 Review 死盯可靠得多；日常新增业务切片有 `pnpm slice --wire` 脚手架兜底，人只需要关注核心业务规则，并不会更累。

### 能用来做 C 端项目（App / 小程序）或 SaaS 多租户吗？

完全可以。契约天生分了 `admin` / `client` / `public` 三个域，`client` 和 `public` 原生提供标准 OpenAPI 3.1 REST（`/api/v1/*`）与 Bearer 认证，可以直接服务 App、小程序、C 端 Web 和第三方对接，不只局限于内部后台。

多租户方面，主干默认不给业务表强塞无意义的 `tenant_id`，优先保持单租户简洁；同时仓库已内置完整的 Opt-in PG RLS 多租户原语（`tenantColumns`、`tenantRlsPolicy`、`DbService.withTenant`、`CurrentTenant` 与隔离测试）及配套开启指南，真要做多租户 SaaS 时不需要推倒重写。

### 为什么前端选 Base UI，而不是 Ant Design / Radix UI？

Ant Design 偏重且强绑定自身样式与交互体系，AI 二次魔改成本高；Base UI 配合 Tailwind CSS v4 和 shadcn 的本地源码模式，所有组件代码都在仓库里、可塑性极高、社区活跃，AI 读改样式和交互几乎零黑盒。

---

> 常规生产项目里你能想到的坑，这里基本都已经提前考虑并落成了架构规范或自动门禁；真有没覆盖到的边缘场景，也欢迎社区通过 Issue / PR 提醒和补充。

</details>

## 文档索引

- **架构与规范**：[AGENTS.md](./AGENTS.md) · [apps/admin/AGENTS.md](./apps/admin/AGENTS.md) · [llms.txt](./llms.txt)
- 从 API 启动输出的 `docs` 地址打开 Scalar，在下拉菜单选择「管理端（admin）」，查看 RPC 路径、请求、响应和权限点。Scalar 仅在非生产环境开放。
- **工程参考**：[AI 开发清单](./docs/ai-workflow.md) · [测试命令](./docs/testing.md) · [安全不变量](./docs/security.md) · [版本约束](./docs/versions.md) · [领域词汇表](./docs/glossary.md)

<details>
<summary>可选外部 Agent Skills</summary>

日常开发以仓库自有 `.agents/skills/` 为主；以下外部技能适合按场景补充：

- **发版前全仓安全审计（[cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill)）**：日常 PR 继续走自有 `adversarial-review`；临近发版或大改认证、Cedar 鉴权、部门数据范围、Webhook、MCP/A2A 后，可在隔离沙箱内跑其六阶段覆盖账本 + 独立验证 Agent 证伪流水线，审计产物不直接提交主分支。
- **按需单选工程辅助（[mattpocock/skills](https://github.com/mattpocock/skills)）**：不建议整仓安装或运行其 `setup` 脚本，可按需在个人全局目录单选：
  - **`grill-me` / `grill-with-docs`**：开新业务域或复杂状态机前，顺着决策树拷问边界条件与取舍。
  - **`handoff`**：长任务跨会话推进时，生成结构化交接上下文。
  - **`improve-codebase-architecture`**：偶尔作为只读顾问排查模块耦合与“浅模块”（落地仍遵循 Verluma FCIS 与 Rule of Three）。

</details>

## 参与贡献

推送和 PR 自动运行密钥扫描、静态检查、环境配置与 Redis 回归测试、DDL 和权限校验。手动运行 CI 或推送 `v*` 标签会执行完整测试、派生模板验收和生产镜像构建。

欢迎提交 Issue 与 Pull Request。在提交变更前，请确保本地通过全量检查：

```bash
pnpm check:ci
```

## 开源协议

Verluma 自有代码采用 [MIT License](./LICENSE)。管理台、随附技能的原作者与许可，以及 AI 图片来源，见[第三方材料与许可](./docs/third-party-notices.md)。
