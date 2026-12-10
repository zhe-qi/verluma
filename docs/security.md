# 安全与迁移不变量

## HTTP 与认证边界

- `trustProxy`：仅允许显式 CIDR / IP、`loopback` / `linklocal` / `uniquelocal` 或 `false`；严禁 `true`、通配符或数字跳数。
- oRPC 原始流作用域：必须挂载 `RequestLimitHandlerPlugin`（设置 `maxBodySize`）。
- 浏览器 Cookie 作用域（`/api/rpc/admin/*`、`/api/rpc/client/*`）：非 `GET` 校验 `Origin` / `Sec-Fetch-Site`；`GET` 挂载 `GetMethodCsrfProtectionHandlerPlugin`。
- OpenAPI REST（`/api/v1/client/*`）：使用 Better Auth `bearer`，调用 `getSession` 前必须剥离 `Cookie` 头。
- Passkey：RP ID 取 `ADMIN_ORIGIN` 主机名（生产 HTTPS）；管理台增删凭证需 5 分钟内重登；变更主机名须重新注册。
- DBSC：`AUTH_DBSC_ENABLED=true` 时须 `BETTER_AUTH_URL` 与 `ADMIN_ORIGIN` 同源且 HTTPS；反代透传 `Secure-Session-*`、`Sec-Secure-Session-Id`、`Set-Cookie`；已绑定会话须同时持有主 Cookie 与 5 分钟短效 Cookie，撤销会话同步清绑定；管理台 Cookie、Bearer 与 SSE 共用绑定状态。
- 会话签发与凭据对称：所有会话签发入口（密码 / Passkey / 2FA）须统一执行活跃态核验与防并发锁，禁用/删除账号不得返回 500 或跳过锁定计数；`mustChangePassword` 须拦截所有认证后凭据管理（含 `two-factor/*` 与 `passkey/*`）；重置密码或停用用户须同步清理会话与待验证凭证。
- 安全前置查询 Fail-Closed：登录锁定、主体加载等安全前置查库必须区分「查无此人」与「存储不可用（503）」，严禁 `catch(() => null)` 降级放行；运行时鉴权只读活跃角色，而防越级、目标管理与审计前快照须包含未软删的停用角色。
- 历史投影二次门控：AI 审计与历史回放对读工具与写提案适用同一套“当前业务权限 + 当前数据范围 + 最新脱敏字段”二次过滤；S3 预签名客户端须显式设置 `requestChecksumCalculation` 避免空文件 CRC32 拒收上传。

## 数据库与迁移边界

- 双账号：`DATABASE_MIGRATE_URL` 为表 Owner；`DATABASE_URL` 为 `NOSUPERUSER`、`NOBYPASSRLS`、无 DDL 权限。
- 认证全局表（`user` / `session` / `account` / `verification` / `passkey` / `two_factor`）永不开租户 RLS。
- 演进策略：Expand → Contract（不回滚库）；禁止 `server.ts` 启动时自动迁移，发布前独立执行 `node dist/migrate.js`（单连接 `pg_advisory_lock` + `lock_timeout=5s` + `statement_timeout=30s`）。
- DDL 门禁：`squawk-cli` + `.squawk.toml`；豁免时在 SQL 前单独写一行中文原因，下一行仅写 `-- squawk-ignore <rule>`。`CREATE INDEX CONCURRENTLY` 不可放 Drizzle 事务迁移内，需窗口期事务外单独执行。
- 生产迁移前强制快照 + PITR，快照失败中止发布。

### 租户 RLS 与行级数据范围

启用租户 RLS 的业务表按交集判定可见性，必须同时满足「记录属于当前租户」与「行级数据范围放行」。

- 租户边界由 PostgreSQL RLS 强制执行。以非特权应用角色在 `withCurrentTenant`（底层 `DbService.withTenant`）事务中读写，缺少租户上下文时读取零行、写入被拒绝。
- 列表与聚合在同一租户事务内使用 `resolveDataScope` 与 `toScopeSql` 追加范围条件，并与业务过滤按 AND 组合。单行操作在租户事务内读取后显式检查行可见性，写入涉及多步时在同一事务内完成。
- 安装部门模块时，部门范围按角色放行匹配部门或本人归属。无部门模块时，超管或显式 `ALL` 角色可见当前租户内所有行，其余范围收窄为本人；裁剪部门后，即使查询提供部门列，历史部门计划也只能按本人归属过滤。旧主体缓存只要仍带部门身份或部门范围，便重新从数据库加载；这项检查同样适用于标记为 `ALL` 或 `SELF_ONLY` 的缓存。
- `ALL` 只省略应用层范围条件，租户 RLS 仍约束所有查询，包括超管查询。部门分支与本人分支之间的 OR 仍受租户边界约束。

[`tenant-scope.test.ts`](../apps/api/src/shared/tenant-scope.test.ts) 用正式迁移中的 RLS 策略和非特权 PGlite 角色，验证有部门和无部门组合都满足上述交集。

## 工作流投递

导入、导出、Webhook 收单与手工重放在业务事务内写入 `outbox_events`。提交或定时补投时，投递器先在 PostgreSQL 领取意图，再在事务外调用 Hatchet。Worker 每分钟执行 `system.outbox.dispatch`，每批最多 32 行、4 路并发。失败指数退避至最多一小时，领取进程退出后两分钟可接管。已确认的意图保留七天并分批清理。

`subject_id` 关联业务对象。同一工作流的非空 `dedupe_key` 仅在待投递期间唯一，传 `NULL` 时每条意图独立入队。导入、导出与 Webhook 使用各自的任务或事件 ID 作去重键。

同一意图每次投递携带相同的 `outboxEventId`。导入和导出按业务任务主键原子领取，Webhook 处理器按稳定的入库事件 ID 对自己的写入做持久去重。`pnpm logs` 可查看 `outboxPending`、`outboxOldestAgeMs` 和 `outboxLastFailure`。无引擎开发模式保存意图，启用相应工作流后补投。

## 审计与登录日志边界

- 本地 PostgreSQL 是审计与登录日志的权威数据源，负责事务写入和热数据查询。两类日志分别按保留天数分批清理。
- 实时外发通过 `db.onAfterCommit` 在提交后投递统一的 5W `SecurityLogEvent`。通过 `LOG_DRAIN_MODE=disabled|stdout|http` 配置 `LogDrainService`，也可通过 `CoreAppLayerOptions.logDrainAdapters` 接入外部系统。适配器故障单独记录，已提交的业务请求继续成功。
- 设置 `LOG_ARCHIVE_ENABLED=true` 后，`LogArchiveService` 复用 `StorageService` 写入 `.jsonl.gz`，也可通过 `CoreAppLayerOptions.logArchiveAdapter` 接入外部归档。每批在事务外归档成功后才按该批 ID 删除。归档失败时保留当前批次并中止清理，重试可能重复归档同一事件，可按 `eventId` 去重。关闭归档时直接分批删除过期行。
- 运维宽事件记录请求和任务的运行状态。管理操作与登录行为由独立的安全日志记录。

## 供应链与提交门禁

- `pnpm-workspace.yaml` 启用 `catalog:`、`trustPolicy: no-downgrade`、`blockExoticSubdeps: true`、`allowBuilds` 白名单。
- `package.json` 通过 `packageManager` 与 `devEngines.packageManager` 锁定 pnpm 版本（禁 `npx only-allow`）。
- 提交前跑 `oxlint`、`oxfmt`、`tsc --noEmit` 与本地 `gitleaks`；CI 跑密钥历史扫描与 `pnpm check:ci`。
