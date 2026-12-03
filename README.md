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
- **pnpm** `11.22.0`（通过 `npm install --global pnpm@11.22.0` 安装）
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

打开[管理台](http://localhost:5173)，用登录页的「快速填入测试账号」登录。开发 API 从 `APP_PORT`（默认 `3000`）开始尝试，端口被占用时自动递增。管理台代理会跟随实际端口，接口文档地址见 API 启动输出的 `docs` 行。开发菜单中方向键切换 Turbo 日志，`Ctrl+C` 退出；无交互终端时 `pnpm dev` 直接启动 API。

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
- **开箱即用的生产底座（Production-Ready）**：内置 15 大系统业务域、双角色数据库隔离、Wide Events 可观测性、Hatchet v1 异步工作流、S3 预签名直传、实时 SSE 站内信以及独立可部署的管理控制台。

## 架构全景

### FCIS + 六边形架构分层定责

业务代码按域放在 `apps/api/src/features/<分组>/<切片>/`。应用在 `apps/api/src/composition/` 统一组装这些切片：`routers.ts` 挂载对外路由，`layers.ts` 连接服务与基础设施，`tasks.ts` 注册 Worker 任务。新增切片时，`pnpm slice <名称> --wire` 会接入契约、权限和路由；需要后台任务时，再在 `tasks.ts` 登记。

每个后端业务域保持自包含的 4 文件结构，依赖方向由 `oxlint` 自定义规则机械守卫，禁止越界导入：

| 文件                     | 架构角色                          | 允许依赖                                                              | 机械禁止                                                |
| :----------------------- | :-------------------------------- | :-------------------------------------------------------------------- | :------------------------------------------------------ |
| `logic.ts`               | 纯函数核心（Functional Core）     | `@verluma/contract`、`ts-pattern`、纯工具与类型                       | `effect`、`#infra/*`、`@verluma/db*`、`node:*`          |
| `service.ts`             | Effect 命令壳（Imperative Shell） | `effect`、`#shared/*`、`#infra/*.layer`、`logic.ts`、`repo.ts`        | `drizzle-orm`、`@verluma/db/schema`、直接拼装 SQL       |
| `repo.ts`                | 出站适配器（Driven Adapter）      | `drizzle-orm`、`@verluma/db/schema`、`#shared/scope-sql`、`DbService` | 跨切片导入其他 `repo.ts`、除 `DbService` 外的副作用端口 |
| `router.ts` / `tasks.ts` | 入站适配器（Driving Adapter）     | `@orpc/*`、`@verluma/contract`、本切片 `service.ts`                   | 绕过 Service 访问 `repo.ts`、编排领域规则               |

<details>
<summary>为什么选择 TypeScript，而不是其他后端语言？</summary>

- **全栈统一与极致的 AI 协同效率**：TypeScript 实现了前后端语言与类型系统的彻底统一，接口契约与数据模型可以直接复用，大幅降低了全栈开发的上下文切换成本。更重要的是，在 AI 辅助编程时代，TypeScript 不仅拥有最庞大的生态与语料支持，其强大的静态类型系统还能作为天然的“纠错护栏”，在编译期直接拦截 AI 生成代码中的绝大多数结构性错误，研发人效极高。
- **客观看待“单线程”争议**：绝大多数业务系统的瓶颈在于 I/O 密集型操作（数据库查询、缓存读写、网络请求），而非纯 CPU 运算。Node.js 基于事件循环的异步非阻塞 I/O 模型，处理高并发 I/O 场景本就游刃有余；在生产环境中，通过多进程或容器多实例即可轻松吃满多核 CPU，配合原生 Worker Threads 也能妥善隔离常规的后台计算任务。
- **平滑的性能逃生舱（Rust + napi-rs / WASM）**：选择 TypeScript 并不意味着放弃底层性能。当系统真正出现极端的 CPU 密集型热点（如复杂文件解析、加解密、图像处理等）时，完全无需为了局部瓶颈去重构整个后端技术栈——借助成熟的 napi-rs 或 WebAssembly，配合 AI 极低成本地编写独立的 Rust 模块来接管核心计算，既保留了 TypeScript 的高开发效率，又拥有接近原生的执行性能上限。

</details>

<details>
<summary>为什么是模块化单体，而不是微服务？</summary>

单体不是原罪，过早微服务才是。

- **研发与运维心智负担更低**：在团队规模和业务边界还没逼着你多团队独立交付之前，单体天然省掉分布式事务、跨服务链路追踪和复杂的部署编排，本地调试、全局重构、线上排障都快得多。边界不靠多拆服务去守，而是靠严格的模块化约束，同样能保持清晰。
- **微服务解决的是组织问题，不是银弹**：过早拆分，多半落进“分布式单体”的坑——分布式系统的复杂度一个没少，独立演进的红利一点没吃到。
- **扩展路径足够平滑**：应用层保持无状态，多实例水平扩容（Horizontal Scaling），再配上缓存、消息队列和数据库读写分离，绝大多数高并发场景就够用了。哪天某个模块真的出现极端资源倾斜或独立扩缩容需求，再顺着现有清晰边界按需拆成独立服务，成本也远低于一上来就全盘微服务化。

</details>

<details>
<summary>为什么选择 PostgreSQL 18，且坚持不过早分库分表？</summary>

- **功能完备，减少组件拼装**：PostgreSQL 拥有极其扎实的查询优化器、严谨的 SQL 标准支持，以及 JSONB、数组、全文检索乃至 pgvector 等丰富的原生与扩展能力。很多场景下无需额外引入 MongoDB 或 Elasticsearch，就能显著降低系统架构的复杂度。再加上 PostgreSQL 18 引入的异步 I/O（AIO）、原生 UUIDv7、联合索引跳跃扫描（Skip Scan）等底层优化，现代硬件下的单机性能已经非常强悍。
- **拒绝“教条式”过早分库分表**：许多团队习惯在项目初期就引入分库分表，这往往源于早期硬件条件下的历史惯性。一旦过早分片，系统将直接失去跨表 JOIN、外键约束和本地 ACID 事务的便利，研发与运维成本会成倍飙升。实际上，数据库的瓶颈取决于热点数据体积与读写并发，而非单纯的“行数”。在现代 NVMe SSD 与大内存环境下，合理建模和索引优化后的单机 PostgreSQL 足以稳定承载数千万乃至亿级数据。
- **渐进式的容量演进路线**：当单表数据量真正增长到亿级（尤其是日志、订单等时序类业务）时，优先使用 PostgreSQL 原生的声明式分区表（Partitioning），即可有效解决索引膨胀、热数据缓存命中率下降、VACUUM 维护耗时以及历史冷数据归档清理等核心问题。只有当业务增长到单机物理 I/O 或写入吞吐真正触及天花板时，再按需演进至读写分离、垂直拆库或分布式集群，才是更务实的工程选择。

</details>

<details>
<summary>能不能只维护一个 PostgreSQL？</summary>

对中小团队来说，把 PostgreSQL、Redis、对象存储、工作流引擎拆成四套独立组件，运维面和账单都会明显变重。Verluma 在方向上认可“尽可能收敛到 PostgreSQL”，但需要说清楚当前边界：默认运行态仍是 PostgreSQL + Redis + S3 兼容存储 + Hatchet + OTLP，暂未提供开箱即用的“单 PG”preset。

- **已经在 PostgreSQL 里的部分**：会话、审计、幂等、业务数据以及 Hatchet 的任务状态都落在 PostgreSQL（Hatchet Lite 复用同一实例的独立库）。开发态可用 `HATCHET_PROVIDER=stub` 跳过工作流容器，但 stub 只记录派发、不执行任务，生产环境仍要求 `real`。
- **尚未收敛的部分**：Redis 承担鉴权缓存、版本号 `INCR`、SSE 跨实例 Pub/Sub 与分布式锁；对象存储走 S3 协议；可观测性要求 OTLP 端点。三者当前都由组合根绑定为生产实现，内存/`layerStub` 只服务于测试。
- **可切换的边界已经留好**：`RedisService`、`StorageService`、`HatchetService` 都以 Effect Service 隔离在 `apps/api/src/infra/`，业务切片只依赖接口。真要落“单 PG 精简档”，可以在此基础上用 PG 表缓存、`LISTEN/NOTIFY`、advisory lock、大对象/本地磁盘，以及 `SKIP LOCKED` 或 pgmq 承接队列，再通过一个轻量 preset 切换组合根，而无需改动业务代码。

换句话说：单 PG 在现有架构里是**成本可控的演进方向**，而非已经交付的默认形态。追求最小运维面的团队可以据此评估削减 Redis / S3 / 工作流组件的收益与代价。

</details>

## 核心能力

### 1. 契约先行与分域安全边界

- **多协议同源派生**：契约按域组织（默认 `admin` / `client` / `public`），各域独立配置协议暴露：`admin` 仅走 `/api/rpc/admin/*`，`client` 与 `public` 同时提供 `/api/rpc/*` 与 OpenAPI 3.1 `/api/v1/*`，声明 `mcp: true` 的过程自动挂载到 `/api/mcp`。
- **认证与防穿透隔离**：Better Auth（`scrypt` + `bearer` + `username` + TOTP 两步验证 + 单 SQL 会话查询）；浏览器 Cookie 域强制 `Origin` / `Sec-Fetch-Site` 与 GET CSRF 防护，Bearer REST 域剥离 `Cookie` 头避免穿透。
- **AWS Cedar 鉴权与数据权限**：`ACTIONS` 作为唯一权限点真理源，同时约束后端 `authorize()` 与前端 `<Can />`。主干为单租户 + 部门树行级数据权限（`ALL` / `DEPT_AND_CHILDREN` / `DEPT_ONLY` / `CUSTOM` / `SELF_ONLY`），并可按需开启 PostgreSQL 多租户 RLS。

### 2. PostgreSQL 18 数据底座与迁移护栏

- **现代 PG 18 原语**：原生 `DEFAULT uuidv7()` 主键、自定义 `pgInstant` 映射原生 `Temporal.Instant`，所有状态跃迁与资金/库存更新采用条件原子 SQL（`UPDATE ... WHERE id = $1 AND status = $2 RETURNING *`），消除先查后改竞态。
- **双账号权限隔离**：迁移使用拥有者账号（`DATABASE_MIGRATE_URL`），应用运行态使用受限角色 `verluma_app`（`NOSUPERUSER`、`NOBYPASSRLS`、无 DDL 权限），降低运行期误操作与注入爆炸半径。
- **数据库迁移**：个人开发库支持 Drizzle `push`。共享环境使用 Drizzle 生成的 SQL，由 Squawk（`db:check-ddl`）检查，再在会话锁和超时约束下通过 Drizzle 官方迁移器执行。`@verluma/db-comments` 增量同步 PostgreSQL 中文注释。

### 3. 内置 15 大系统模块（前后端完整闭环）

系统切片覆盖账号安全、组织权限、数据治理、消息通知与运维排障。

<details>
<summary>查看模块清单</summary>

| 模块            | 说明                                                                                              |
| :-------------- | :------------------------------------------------------------------------------------------------ |
| `auth`          | 会话快照（`auth.me`）、资料与头像预签名直传、受审计改密及 TOTP 两步验证（2FA）                    |
| `users`         | 用户全生命周期（启停/软删/批量操作）、重置密码、部门归属、角色分配与部门数据范围过滤              |
| `roles`         | 角色配置、权限点集合、5 级数据范围策略、内置角色保护及按角色查询/批量维护成员                     |
| `departments`   | 树形组织架构、`ancestors` 路径维护、部门负责人配置与子节点/成员删除保护                           |
| `dicts`         | 字典类型与字典项管理，支持公开字典与管理端字典分域查询                                            |
| `params`        | 系统参数配置，同时示范 Offset 分页与 Cursor 游标分页（`(sortByVal, id)`）                         |
| `resources`     | S3 / MinIO 私有桶预签名直传、上传确认（`confirmUpload`）与签名下载                                |
| `exports`       | 基于 Hatchet v1 的异步 CSV 导出任务、状态追踪、完成消息通知与结果预签名下载                       |
| `imports`       | 基于 Hatchet v1 的异步批量导入任务、模板下载、预签名上传与错误行报告下载                          |
| `notices`       | 系统公告管理（草稿/发布/撤回原子状态机）、置顶、按全员/部门/角色定向可见与已读回执统计            |
| `notifications` | 个人统一收件箱（站内信 + 可见公告）、未读数汇总、单条/全部已读与 SSE 实时推送                     |
| `sessions`      | 在线会话查看与强制吊销（`session:revoke`）                                                        |
| `audit-logs`    | 关键管理操作审计日志（前后快照 + `traceId`）与独立登录日志（成功/失败溯源）                       |
| `dashboard`     | 真实数据驱动的概览看板聚合（`7d/30d/90d` 趋势、KPI 环比、模块排行、健康雷达与近期动态）           |
| `ops`           | 运维工作台：Runtime/健康探针监控、Redis `SCAN` 缓存治理与权限缓存刷新、Webhook 回调查询与手工重放 |

</details>

### 4. 管理控制台（`apps/admin`）

- **现代前端架构**：React 19（全局启用 React Compiler）+ Vite 8 + TanStack Router / Query / Table / Form + Tailwind CSS v4 + Base UI（`@base-ui/react`）+ Recharts + OKLCH 双态主题色板。
- **零数据库菜单耦合**：摒弃传统 `sys_menu` 后端路由表，前端静态声明路由与导航并直接消费 `@verluma/contract/permissions` 的 `Permission` 类型；写操作统一使用 `<Can />` 声明式裁切。
- **完整中后台体验与错误映射**：内置 `ListPageShell`、`DetailDrawerShell`、`DashboardShell` 三套页面骨架，支持多标签页（TabBar）、Header 实时 SSE 消息铃铛、真实数据驱动概览看板与运维排障界面；`applyServerError()` 自动将后端 `400/422` 校验错误精准回填至 `TanStack Form` 表单字段，并在 Toast 中提供一键复制 `traceId`；配套 Playwright Smoke E2E。

<p align="center">
  <img src="./docs/assets/admin-dashboard.png" alt="Verluma 管理控制台 — 概览看板" width="49%" />
  <img src="./docs/assets/admin-users.png" alt="Verluma 管理控制台 — 用户管理" width="49%" />
</p>

### 5. 反黑箱可观测性与生产运行态

- **Wide Events 单一日志出口**：关闭 Fastify 默认请求日志，由 Effect `WideEventCollector` 为每个请求/任务输出一条结构化宽事件（自动脱敏凭证）。开发态同时输出终端彩色摘要与 `.logs/dev.ndjson`（内置 `suspected N+1` 与慢事务告警），生产态对接标准 OTLP（本地 Docker 已预配 Aspire Dashboard）。
- **稳健运行态基础设施**：`/healthz`（零外部依赖存活探针）与 `/readyz`（感知停机状态 `draining -> 503`）、Effect `bootstrap(Layer)` 拓扑逆序平滑停机、通用 HMAC Webhook 验签落库与 `SKIP LOCKED` 兜底消费、SSE 实时通知以及 Cap.js PoW 人机验证集成。

## 常用命令

<details>
<summary>按用途查看命令</summary>

| 分类            | 命令                                    | 说明                                                                    |
| :-------------- | :-------------------------------------- | :---------------------------------------------------------------------- |
| **开发**        | `pnpm run setup` / `pnpm doctor`        | 一键初始化环境 / 依赖与非特权角色体检                                   |
|                 | `pnpm dev`                              | 交互选择启动 API、管理台或两者                                          |
|                 | `pnpm dev:api` / `pnpm dev:admin`       | 跳过菜单，单独启动 API 或管理台                                         |
|                 | `pnpm dev:all`                          | 跳过菜单，同时启动 API 和管理台                                         |
|                 | `pnpm --filter @verluma/api dev:worker` | 启动独立 Hatchet 异步任务 Worker                                        |
| **检查**        | `pnpm check`                            | 本地全量检查（`typecheck` + `lint` + `format:check` + `test` + `knip`） |
|                 | `pnpm check:ci`                         | CI 等价全量检查（含 `db:check-ddl` 与 `authz:validate`）                |
|                 | `pnpm mutation` / `pnpm mutation:all`   | 增量变异相对 `HEAD` 变更的纯函数 / 全量变异测试                         |
|                 | `pnpm --filter @verluma/admin test:e2e` | 运行管理后台 Playwright Smoke E2E                                       |
| **脚手架与 AI** | `pnpm slice <name> --group <g> --wire`  | 生成纯规则 FCIS 垂直切片并自动接线（支持 `--dry-run`）                  |
|                 | `pnpm logs -- --warnings`               | 检索 `.logs/dev.ndjson` 宽事件（支持 `--trace` / `--errors` / `--job`） |
|                 | `pnpm codemod -- --pattern ...`         | `ast-grep` 结构化 AST 搜索与改写（默认预览，`--apply` 写盘）            |
|                 | `pnpm mcp:ts`                           | 启动本地 TypeScript 7 符号 MCP 服务                                     |
| **模板定制**    | `pnpm rename <name>`                    | 一键去品牌换名（支持 `--dry-run` 预览）                                 |

</details>

## 生产部署

生产环境请独立生成至少 32 字符的随机 `BETTER_AUTH_SECRET`。启用 Webhook 时，在 API 和 Worker 的 `acquireCoreAppRuntime(env, { health, webhookProcessor })` 装配同一幂等业务处理器，再设置独立的 `WEBHOOK_HMAC_SECRET`。只配置密钥会在启动时报告缺少处理器。开发初始化命令 `pnpm run setup` 会写入演示数据，仅在开发或测试库运行。

- **后端镜像（[Dockerfile](./Dockerfile)）**：通过 `tsdown` 构建独立产物 `dist/{server,worker,migrate}.js`，同一镜像可按角色拆分部署：
  - 发布前置迁移：`node apps/api/dist/migrate.js`（严禁在 API 进程启动时自动执行迁移）
  - API 服务：`APP_ROLE=api node apps/api/dist/server.js`（或单实例 `APP_ROLE=all`）
  - 异步 Worker：`docker build --target worker -t verluma-worker .`，该镜像默认运行 Worker，仅 API 镜像使用 HTTP 健康探针
- **管理台镜像（[apps/admin/Dockerfile](./apps/admin/Dockerfile)）**：Nginx 静态托管 SPA，可通过 `--build-arg VITE_API_BASE_URL=...` 指定独立 API 域名，或同域反代 `/api/*`。

## 文档索引

- **架构与规范**：[AGENTS.md](./AGENTS.md) · [apps/admin/AGENTS.md](./apps/admin/AGENTS.md) · [llms.txt](./llms.txt)
- 从 API 启动输出的 `docs` 地址打开 Scalar，在下拉菜单选择「管理端（admin）」，查看 RPC 路径、请求、响应和权限点。Scalar 仅在非生产环境开放。
- **工程手册** [AI 工作流](./docs/ai-workflow.md) · [测试策略](./docs/testing.md) · [版本基线](./docs/versions.md)
- **架构决策记录（ADR）**：
  - [ADR 0001：核心架构选型基线](./docs/adr/0001-architecture-baseline.md)
  - [ADR 0002：安全边界、数据权限 / Opt-in RLS、供应链与迁移护栏](./docs/adr/0002-security-and-migrations.md)
  - [ADR 0003：FCIS + 六边形边界](./docs/adr/0003-fcis-hexagonal.md)
  - [ADR 0004：管理后台前端权限体系与体验规范](./docs/adr/0004-admin-frontend-authz.md)

<details>
<summary>可选外部 Agent Skills</summary>

日常开发以仓库自有 `.agents/skills/` 为主；以下外部技能适合按场景补充（详细用法见[AI 工作流](./docs/ai-workflow.md)）：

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
