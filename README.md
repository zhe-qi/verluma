# Verluma

[English](./README.en.md) · [官方文档](https://zheqi.mom) · [在线演示](https://demo.zheqi.mom)

Verluma 是一套 TypeScript 全栈模板，包含 React 管理台和 Fastify 后端。它自带用户、角色、会话、字典、公告和审计功能。要扩展现有功能，你和开发助手都可以用 `pnpm context` 查找对应的页面、接口和测试。

<p align="center">
  <img src="./docs/assets/verluma-banner.jpg" alt="Verluma 项目横幅" />
</p>

## 快速开始

准备 Node.js `>=26` 和 pnpm `12.30.1`。在仓库根目录选择一种启动方式。第一次看项目，先试轻量模式就够了。要分开运行 API 和 Worker 或验证数据库并发，直接用 Docker。

<!-- module:printing -->

保留打印模块时，安装依赖后运行 `pnpm build:printing` 准备固定版本的 Typst 和中文字体。进入「系统管理 → 字典管理」，选择字典后点击「预览 PDF」，即可下载或打印完整清单。查看[打印样例](apps/api/src/features/printing/examples/README.md)。打印可以独立于导入导出使用。

<!-- endmodule -->

<!-- module:exports -->

保留导入导出模块时，先安装 Go 1.27.5 和 Rust 1.92.0，运行 `rustup target add wasm32-unknown-unknown --toolchain 1.92.0`。每次首次安装依赖或更新文件引擎后，运行 `pnpm build:transfers`，再启动 API。API 与 Worker 使用同一份 `VERLUMA_TRANSFER_BUDGET`，本地示例在 `.env.example`。未配置预算时不受理新文件任务。上线前须在目标硬件上核实[容量与恢复](docs/testing.md#本地导出-smoke已安装导出模块)。
<!-- endmodule -->

### 免 Docker 快速体验

```bash
pnpm install --frozen-lockfile
pnpm dev:lite
```

不需要提前配置 `.env`。打开[管理台](http://localhost:5173)，在「快速填入测试账号」下选 `admin`，再点「登录」。看到概览看板后，可以去用户管理页试试筛选。想看看普通用户能看到哪些数据，退出后换 `member` 登录。

轻量模式用 PGlite 保存数据，用内存做缓存，上传的文件留在本机。首次启动会自动迁移并向空库写入演示数据。重启会保留数据。**只有想清空轻量数据库和上传文件时**才运行 `pnpm dev:lite --reset`，默认目录为 `.cache/dev-lite/`。

轻量模式使用 Hatchet Embedded 和同进程 Worker 执行任务。首次启动需要下载并校验引擎及其独立 PostgreSQL 运行文件，也可先运行 `pnpm hatchet:assets`。预置完成后用 `VERLUMA_HATCHET_OFFLINE=1 pnpm dev:lite` 禁止下载。仅在可信开发网络使用，详情见[工作流说明](scripts/deploy/workflow/README.md)。

### 完整本地环境（Docker）

先启动 Docker。已有 `.env` 时，确认数据库连接指向可写入演示数据的开发库。

```bash
pnpm install --frozen-lockfile
pnpm run setup --workflows
pnpm dev:all
```

`setup` 会在缺少 `.env` 时创建它，启动 PostgreSQL 18、Valkey、VersityGW 和 Hatchet Lite，执行迁移并写入演示数据。默认配置下，API 进程也会启动 Worker。打开[管理台](http://localhost:5173)登录，接口文档的实际地址见启动日志中的「API 文档」。

启动失败时先运行 `pnpm run doctor`，查看哪项配置或连接有问题。需要检查数据库时，再运行 `pnpm run doctor --db --json`。它使用 `DATABASE_URL` 的应用账号，在只读事务中运行 9 条 [Splinter](docs/third-party-notices.md#supabase-splinter) 规则，检查主键、索引、行级安全策略、函数搜索路径、升级兼容性和自动清理。

日志写入标准错误，标准输出为 JSON。`ok` 表示体检是否成功，即使为 `true` 也要看 `findings` 中的建议。`findings: null` 表示诊断未完成。查询出错或超时（10 秒）时，命令会以非零状态退出。

省略 `--workflows` 时开发入口使用 Embedded。使用新开发库并设置 `STATE_PROVIDER=postgres` 后，setup 跳过 Valkey。原有本地 Silo 配置仍然连接旧卷。不要把历史卷挂给 VersityGW。旧 Silo 占用 9000 时，为新网关设置 `VGW_DEV_PORT=19000` 和 `S3_ENDPOINT=http://localhost:19000`。

### 生产与内网部署

在项目外初始化独立配置目录。生产默认 PostgreSQL 18、Redis / Valkey、外部 S3 和 Hatchet Lite。下面的命令选择 PostgreSQL 共享状态与本机对象存储。

```bash
pnpm deployment init ../erp-config --state postgres --storage versitygw
pnpm deployment plan ../erp-config
```

`--state redis|postgres` 和 `--storage external|versitygw` 可独立选择。加 `--split` 分开运行 API 和 Worker，`--cluster` 连接已有 Hatchet。内网交付用 `pack`、`load` 和 `init --offline`。按[部署手册](scripts/deploy/README.md)填写域名、证书、密钥与模型配置，准备镜像和快照后再执行安装。存量部署请先在副本演练，切换状态后端需重新登录并对账额度和限流窗口。

### 开发终端

日常开发用 `pnpm dev`。在交互终端中，它并行启动 API 和工作区 `apps/*` 下带 `dev` 脚本的客户端。管理台代理等待本次启动的 API 就绪后再转发请求。非交互环境默认只启动 API，要同时启动客户端用 `pnpm dev:all`。

- `pnpm setup` 会尝试安装当前平台的预编译终端，也可以单独运行 `pnpm dev install`。安装时校验 SHA-256 和协议。离线时设置 `VERLUMA_DEV_CONSOLE_OFFLINE=1`，将本机二进制及同名 `.sha256` 放入 `dist/dev-console/0.1.0/<平台>-<架构>/`。尚无发布包时，源码仓库可运行 `cargo build --manifest-path tools/dev-console/Cargo.toml --locked --release`。日常启动不下载，缺包时显示普通日志。
- 按 `h` 仅看 HTTP，`e` 查看错误和告警。按 `/` 后输入普通文本或组合条件，如 `service:api method:post status:5xx duration:>500`、`path:/exports db:>10`。↑ ↓ 选中记录，Enter 打开详情，Tab 查看概览、请求、响应和调用链。`c` 复制查询命令，End 跟随最新，`?` 查看帮助。
- ← → 选择服务，`r` 重启、`x` 停止、`s` 启动，`R` 重启全部。选中客户端按 `i` 转发键盘输入，Esc 返回。原生终端快捷键需要 macOS 或 Linux 和 Python 3.9+，其他环境转发标准输入。单个服务失败时保留会话。
- `d` 转入后台，`pnpm dev attach` 重新连接。也可用 `pnpm dev up` 或 `pnpm dev up lite` 直接启动后台会话。每个工作区一个会话，`q`、Ctrl+C 或 `pnpm dev down` 关闭整个会话，包括其他已连接终端。
- 用 `pnpm dev status --json` 查看服务，`pnpm dev restart admin` 单独重启管理台。`pnpm dev inspect <requestId>` 和 `pnpm dev trace <traceId>` 查询会话内允许展示的详情。正文只留在内存，最多保留 10 分钟，缓存满时提前淘汰。终端列表显示最近 500 条，历史摘要可用 `pnpm logs --trace <业务或 OTel ID>` 查询。
- 单独启动某个应用用 `pnpm dev:api`、`pnpm dev:admin` 或 `pnpm dev <应用目录名>`。设置 `VERLUMA_DEV_PLAIN=1` 可切换为普通文本输出。

<!-- template:start -->

### 从模板创建项目

在模板仓库根目录运行下面的命令。目标必须是仓库外的新目录或空目录。

```bash
pnpm install --frozen-lockfile
pnpm template create --out ../my-app
cd ../my-app
pnpm install --frozen-lockfile
pnpm context
```

最后一条命令列出新工程的业务领域。默认保留全部模块。要先看将生成哪些内容，可在 `template create` 命令后加 `--dry-run`。只想保留核心功能时加 `--without ai,external,approvals,departments,exports,imports,ops,printing`，也可以只列出要移除的几项。导入和导出共用页面，必须同时保留或移除。

生成器会根据所选模块重建注册表、路由树、Cedar Schema 和初始迁移。`my-app` 是目录名。要一起更换包名和数据库角色名，建议在首次初始化数据库前按[模板定制指南](https://zheqi.mom/docs/create-project)运行 `pnpm rename`。随后按上文启动新工程。

<!-- template:end -->

## 核心能力

- **前后端契约**由 Zod 定义。oRPC 调用类型和 OpenAPI 文档共用这份定义，公开的只读接口还可以作为 MCP 工具。
- **权限**分两步检查。Cedar 判断用户能否执行某项操作，数据范围再决定列表里有哪些记录、单条记录能否读写。
- **AI 助手**按需读取当前页面的筛选条件和选中项，只查询用户有权查看的数据。用户确认[写操作提案](https://zheqi.mom/docs/ai-assistant)后，服务端会在执行前重新检查权限和目标状态，并记录操作以供审计。
- **后端**用 Effect v4 编排业务流程，按功能组织代码。Hatchet 执行异步任务，浏览器通过预签名链接直传 S3，SSE 推送通知。数据库迁移和日常读写使用不同账号。

## AI 辅助开发

比如要给用户列表加一个筛选条件，可以先找到页面、接口、权限和已有测试。改完后预览要跑的检查，确认范围再执行。

```bash
pnpm context users --json
pnpm verify --changed --plan
pnpm verify --changed
```

还没初始化 Git 的新工程可以直接传入文件路径。如何读验证报告、查漏选用例或评估开发助手，见[开发流程](docs/ai-workflow.md)。

## 维护派生工程

把生成的 `verluma.lock` 和源码一起提交。以后可以按需采纳某一项上游修复，也可以先只看一个文件改了什么。

### 选择性采纳上游修复

在派生工程的 Git 根目录运行。第二行的 `rename-upstream-links` 是示例，请换成第一行结果里状态为 `available` 的修复 ID。

```bash
pnpm verluma updates --json
pnpm verluma patch rename-upstream-links --json
```

1. `patch` 先生成补丁并预检。查看输出中的 `next`，运行它给出的应用命令。应用前会重新检查工作树并保留已有暂存内容。
2. 遇到冲突时，对照基线、本地和上游三份内容，保留本地业务改动。完成输出列出的重建或增量步骤。中断后可在同一工作树重跑 `patch`。
3. 运行 `pnpm verluma patch <修复 ID> --verify`。检查通过后，再用 `pnpm verluma patch <修复 ID> --accept` 复验并写入 `verluma.lock`。重跑 `updates` 查看剩余修复。

旧工程如果没有这些子命令，可在工程根目录用 [v0.1.0 发布版](https://github.com/zhe-qi/verluma/releases/tag/v0.1.0)的工具。以下命令把上游克隆到临时目录，依赖仍装在你的项目里，供后续验证使用。

```bash
upstream="$(mktemp -d)/verluma"
git clone --branch v0.1.0 --single-branch https://github.com/zhe-qi/verluma.git "$upstream"
pnpm install --frozen-lockfile
node "$upstream/scripts/dev/verluma.ts" updates --upstream "$upstream" --json
```

脚本接入时读取 JSON 的 `protocolVersion`、`status`、`reason` 以及适用时的 `id` 和 `next`。退出码 `0` 表示命令完成，`2` 表示有冲突或前置条件未满足，`1` 表示命令或发布清单出错。

### 比对单个文件的上游修复

假设模板克隆就在相邻的 `../verluma`，可以在派生工程根目录这样比较一个文件。若只想本次指定模板目录，用 `--upstream <目录>`。

```bash
export VERLUMA_UPSTREAM=../verluma
git -C "$VERLUMA_UPSTREAM" fetch --tags origin
pnpm verluma diff apps/api/src/shared/scope-sql.ts
pnpm verluma diff apps/api/src/shared/scope-sql.ts --to origin/main
```

只有 `fetch` 需要联网。`diff` 会显示哪些改动只在上游、哪些只在本地、哪些两边都改了。重叠的文本用三方冲突标记展示，工作树、Git 索引和锁文件保持原样。

- **比较起点**来自 `verluma.lock`。它记录所选模块、基线提交、树哈希，以及恰好指向该提交的发布标签（可能为空）。找不到基线时可用 `--base <ref>` 指定已知分叉点。
- **比较终点**默认取本地模板克隆中版本号最高的稳定标签，例如 `v1.2.3` 或 `1.2.3`。没有标签时用 `--to <ref>` 指定版本。
- **刚生成就有本地差异**时，先看 `sourceDirty`。生成器会复制受支持的未提交源码。复制进来的改动和生成器本身对文件的改写，都算本地差异。

## 开发与部署

- [架构与开发指南](https://zheqi.mom/docs/architecture) · [技术选型 FAQ](https://zheqi.mom/docs/faq) · [仓库约定](./AGENTS.md) · [测试说明](./docs/testing.md)
- [生产部署](https://zheqi.mom/docs/deployment) · [数据库与迁移](https://zheqi.mom/docs/database) · [文件、异步任务与通知](https://zheqi.mom/docs/files-and-async)
- 提交 PR 前运行 `pnpm check:ci`。

<!-- module:approvals -->

[接入业务审批](apps/api/src/features/approvals/README.md)时，先启动真实 Hatchet Worker。进入「审批管理 → 流程定义」，打开要使用的流程，先点「发布草稿」，再点「启用流程」。

<!-- endmodule -->
<!-- module:external -->

[外部助手](https://zheqi.mom/docs/ai-assistant#外部助手与管理端-mcp)默认关闭。启用前需配置 Keycloak 委托和本地业务权限。

<!-- endmodule -->

[接入 Webhook](https://zheqi.mom/docs/webhooks)时，除了启动 Hatchet，还要配置验签渠道并接入处理事件的业务代码。

## 开源协议

Verluma 自有代码采用 [MIT License](./LICENSE)。随附材料及素材来源见[第三方材料与许可](./docs/third-party-notices.md)。
