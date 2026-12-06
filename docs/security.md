# 安全与迁移不变量

## HTTP 与认证边界

- `trustProxy`：仅允许显式 CIDR / IP、`loopback` / `linklocal` / `uniquelocal` 或 `false`；严禁 `true`、通配符或数字跳数。
- oRPC 原始流作用域：必须挂载 `RequestLimitHandlerPlugin`（设置 `maxBodySize`）。
- 浏览器 Cookie 作用域（`/api/rpc/admin/*`、`/api/rpc/client/*`）：非 `GET` 校验 `Origin` / `Sec-Fetch-Site`；`GET` 挂载 `GetMethodCsrfProtectionHandlerPlugin`。
- OpenAPI REST（`/api/v1/client/*`）：使用 Better Auth `bearer`，调用 `getSession` 前必须剥离 `Cookie` 头。
- Passkey：RP ID 取 `ADMIN_ORIGIN` 主机名（生产 HTTPS）；管理台增删凭证需 5 分钟内重登；变更主机名须重新注册。
- DBSC：`AUTH_DBSC_ENABLED=true` 时须 `BETTER_AUTH_URL` 与 `ADMIN_ORIGIN` 同源且 HTTPS；反代透传 `Secure-Session-*`、`Sec-Secure-Session-Id`、`Set-Cookie`；已绑定会话须同时持有主 Cookie 与 5 分钟短效 Cookie，撤销会话同步清绑定；管理台 Cookie、Bearer 与 SSE 共用绑定状态。

## 数据库与迁移边界

- 双账号：`DATABASE_MIGRATE_URL` 为表 Owner；`DATABASE_URL` 为 `NOSUPERUSER`、`NOBYPASSRLS`、无 DDL 权限。
- 认证全局表（`user` / `session` / `account` / `verification` / `passkey` / `two_factor`）永不开租户 RLS。
- 演进策略：Expand → Contract（不回滚库）；禁止 `server.ts` 启动时自动迁移，发布前独立执行 `node dist/migrate.js`（单连接 `pg_advisory_lock` + `lock_timeout=5s` + `statement_timeout=30s`）。
- DDL 门禁：`squawk-cli` + `.squawk.toml`；豁免用 `-- squawk-ignore <rule> <原因>`。`CREATE INDEX CONCURRENTLY` 不可放 Drizzle 事务迁移内，需窗口期事务外单独执行。
- 生产迁移前强制快照 + PITR，快照失败中止发布。

## 审计与登录日志边界

- 本地 PostgreSQL 是审计与登录日志的权威数据源，负责事务写入和热数据查询。两类日志分别按保留天数分批清理。
- 实时外发通过 `db.onAfterCommit` 在提交后投递统一的 5W `SecurityLogEvent`。通过 `LOG_DRAIN_MODE=disabled|stdout|http` 配置 `LogDrainService`，也可通过 `CoreAppLayerOptions.logDrainAdapters` 接入外部系统。适配器故障单独记录，已提交的业务请求继续成功。
- 设置 `LOG_ARCHIVE_ENABLED=true` 后，`LogArchiveService` 复用 `StorageService` 写入 `.jsonl.gz`，也可通过 `CoreAppLayerOptions.logArchiveAdapter` 接入外部归档。每批在事务外归档成功后才按该批 ID 删除。归档失败时保留当前批次并中止清理，重试可能重复归档同一事件，可按 `eventId` 去重。关闭归档时直接分批删除过期行。
- 运维宽事件记录请求和任务的运行状态。管理操作与登录行为由独立的安全日志记录。

## 供应链与提交门禁

- `pnpm-workspace.yaml` 启用 `catalog:`、`trustPolicy: no-downgrade`、`blockExoticSubdeps: true`、`allowBuilds` 白名单。
- `package.json` 通过 `packageManager` 与 `devEngines.packageManager` 锁定 pnpm 版本（禁 `npx only-allow`）。
- 提交前跑 `oxlint`、`oxfmt`、`tsc --noEmit` 与本地 `gitleaks`；CI 跑密钥历史扫描与 `pnpm check:ci`。
