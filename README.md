# Verluma

[English](./README.en.md) · [官方文档](https://zheqi.mom) · [在线演示](https://demo.zheqi.mom)

Verluma 是为 AI 辅助开发设计的 TypeScript 全栈模板，内置 Fastify 后端和 React 管理台。前后端共享一份 Zod 契约，由它生成 oRPC 调用类型、OpenAPI 文档和 MCP 工具。

<p align="center">
  <img src="./docs/assets/verluma-banner.jpg" alt="Verluma 项目横幅" />
</p>

## 核心能力

- **管理台与权限**：内置用户、角色、部门、字典、公告和审计等模块。AWS Cedar 负责功能权限，数据范围默认按部门和角色控制。
- **AI 助手**：支持按需读取页面上下文和查询业务数据，写操作经用户审批后执行，并留下审计记录。
- **后端基础设施**：PostgreSQL 18、Hatchet 异步任务、S3 预签名直传、SSE 通知和 Webhook。迁移与应用运行使用独立数据库角色。
- **开发约束**：用 Effect v4 编排业务逻辑，按垂直切片组织代码。类型检查、Lint、迁移校验和测试覆盖关键边界。

## 快速开始

准备 Node.js `>=26` 和 pnpm `12.29.0`。

### 免 Docker 快速体验

无需 Docker 或提前配置 `.env`，在仓库根目录运行：

```bash
pnpm install --frozen-lockfile
pnpm dev:lite
```

`dev:lite` 会自动使用持久化 PGlite、内存缓存和本地磁盘对象存储（数据落盘在 `.cache/dev-lite/`），执行迁移并写入演示数据。打开[管理台](http://localhost:5173)，通过登录页的「快速填入测试账号」登录；如需清空本地数据重建，运行 `pnpm dev:lite --reset`。

### 完整本地环境（Docker）

需要真实 PostgreSQL 18、Valkey、S3 与 Hatchet 工作流时，准备 Docker 后运行：

```bash
pnpm install --frozen-lockfile
pnpm run setup --workflows
pnpm dev:all
```

初始化会生成 `.env`、启动本地基础服务、执行迁移并写入演示数据。接口文档地址见启动日志中的「API 文档」。环境排查可用 `pnpm run doctor`。

加 `--db` 可用 `DATABASE_URL` 在只读事务中运行 9 条 [Splinter](docs/third-party-notices.md#supabase-splinter) 规则，检查外键索引、主键、重复索引、RLS 策略、函数搜索路径、升级兼容性和自动清理。命中仅提示复核，查询超时（10 秒）或执行失败会返回非零退出码。`pnpm run doctor --db --json` 将体检日志写入标准错误，标准输出的 `ok` 表示体检是否成功，`findings` 为诊断结果，未完成时为 `null`。

### 开发终端

交互终端运行 `pnpm dev`，API 就绪后自动启动工作区内带 `dev` 脚本的 `apps/*` 客户端。用 ← → 切换应用，↑ ↓ 选日志，Enter 查看详情，Esc 跟随新日志，`e` 筛选异常，`q` 停止本次启动的服务。最近 500 条日志保留在工作台，历史宽事件用 `pnpm logs` 查询。

单独启动可用 `pnpm dev:api`、`pnpm dev:admin` 或 `pnpm dev <应用目录名>`。设置 `VERLUMA_DEV_PLAIN=1` 使用普通输出。非交互环境的 `pnpm dev` 仅启动 API，全部启动用 `pnpm dev:all`。

<!-- template:start -->

### 从模板创建项目

```bash
pnpm install --frozen-lockfile
pnpm template create --out ../my-app
cd ../my-app
```

目标需为仓库外的新目录或空目录。用 `--without approvals`、`--without ai`、`--without exports,imports`、`--without ops` 或 `--without departments` 排除模块。生成器按所选模块重建初始迁移；可用 `--dry-run` 预览。进入新项目后按上面的快速开始安装和启动。[模板定制指南](https://zheqi.mom/docs/create-project)

安装审批模块后，可以在管理台「流程设计器」选择已接入的业务，发布并启用流程。

<!-- template:end -->

### 选择性采纳上游修复

在派生工程根目录运行，按输出中的 `next` 执行选定修复：

```bash
pnpm verluma updates --json
pnpm verluma patch rename-upstream-links --json
```

`patch` 返回预检过的 Git 补丁和应用命令。应用命令重新比较当前工作树，保留既有暂存内容。重叠修改返回可查看的三方内容。执行输出中的重建和增量步骤后，用 `patch <修复 ID> --verify` 检查，再用 `patch <修复 ID> --accept` 复验并写入 `verluma.lock`。中断后可以在同一工作树重跑 `patch`。

旧工程若缺少新子命令，在项目根目录执行：

```bash
upstream="$(mktemp -d)/verluma"
git clone --branch v0.1.0 --single-branch https://github.com/zhe-qi/verluma.git "$upstream"
pnpm install --frozen-lockfile
node "$upstream/scripts/dev/verluma.ts" updates --upstream "$upstream" --json
```

使用 Node 26 和 pnpm 12.29.0。克隆中的 CLI 可直接启动，依赖安装在派生工程中供其验证脚本使用。JSON 输出含 `protocolVersion`、`status`、`reason`，以及适用时的 `id` 和 `next`。退出码 `0` 表示命令完成，`2` 表示存在可处理的阻塞或冲突，`1` 表示命令或发布清单出错。[v0.1.0 发布说明](https://github.com/zhe-qi/verluma/releases/tag/v0.1.0)

### 比对单个文件的上游修复

派生工程会生成 `verluma.lock`，请随项目提交。它记录所选模块、模板的基线提交和树哈希，以及恰好指向该提交的 release tag（可空）。生成器会复制受支持的未提交源码。`sourceDirty` 记录生成时模板工作树是否有改动。复制的改动和生成器对文件的改写都会计入本地差异。

在派生工程根目录运行以下命令。若模板历史与业务仓库分开，将 `VERLUMA_UPSTREAM` 指向已有的本地模板克隆，也可逐次使用 `--upstream <目录>`。

```bash
export VERLUMA_UPSTREAM=../verluma
git -C "$VERLUMA_UPSTREAM" fetch --tags origin
pnpm verluma diff apps/api/src/shared/scope-sql.ts
pnpm verluma diff apps/api/src/shared/scope-sql.ts --to origin/main
```

默认目标是模板克隆中版本号最高的稳定标签（`v1.2.3` 或 `1.2.3`）。没有 release tag 时用 `--to <ref>`，基线丢失时用 `--base <ref>` 指定已知分叉点。命令读取当前工作树，打印仅上游、仅本地或双方的差异。重叠文本以三方冲突标记展示。查看差异本身可完全离线，工作树、Git 索引和 lock 均保持原样。

## AI 辅助开发

用 `pnpm context users --json` 找到已有业务入口。用 `pnpm verify --changed --plan` 预览变更对应的检查，再运行 `pnpm verify --changed`。开发指引自检与任务评测见[开发流程](docs/ai-workflow.md)。

## 开发与部署

- [架构与开发指南](https://zheqi.mom/docs/architecture) · [技术选型 FAQ](https://zheqi.mom/docs/faq) · [仓库约定](./AGENTS.md) · [测试说明](./docs/testing.md)
- [生产部署](https://zheqi.mom/docs/deployment) · [数据库与迁移](https://zheqi.mom/docs/database) · [Webhook 接入](https://zheqi.mom/docs/webhooks)
- 提交 PR 前运行 `pnpm check:ci`。

## 开源协议

Verluma 自有代码采用 [MIT License](./LICENSE)。随附材料及素材来源见[第三方材料与许可](./docs/third-party-notices.md)。
