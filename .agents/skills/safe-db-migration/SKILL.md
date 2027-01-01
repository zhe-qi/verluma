---
name: safe-db-migration
description: 在 Verluma 修改 PostgreSQL 18 / Drizzle Schema、生成或审查迁移时使用。个人开发库支持 push，共享环境使用版本化迁移、DDL 门禁与中文注释同步。
---

# 安全数据库迁移

## 先读

1. `libs/db/src/migrate.ts`（封装 Drizzle 官方迁移器 + `pg_advisory_lock` + `lock_timeout`/`statement_timeout`）。
2. `.squawk.toml`（`squawk-cli` 原生 DDL 静态检查，由 `db:check-ddl` 调用）。
3. [核心工程约定](../../../AGENTS.md#核心工程约定)中的迁移门禁授权要求和[数据库与迁移边界](../../../docs/security.md#数据库与迁移边界)。
4. `.agents/skills/drizzle/SKILL.md` 与 `.agents/skills/supabase-postgres-best-practices/SKILL.md`。

## 工作流

模板仓和新工程按已安装模块提供三份空库基线。`init` 由 Drizzle 生成结构。`custom` 先启用 `pg_trgm` 再创建 `user_live_search_idx`，并执行 `FORCE ROW LEVEL SECURITY`、安装触发器。`comment` 自动写入全部表、列和枚举注释。已有工程保留原迁移和账本，只追加增量。

1. 在 `libs/db/src/schema/*.ts` 用 `baseColumns`（PG 18 `DEFAULT uuidv7()` + `pgInstant`）定义表/列。
   - 表名、列名、枚举与索引按现有 `org.ts` / `platform.ts` 风格使用 snake_case。
   - 表、列和枚举的中文注释只在相邻的 `*.comments.ts` 中维护。新增或移动文件后运行 `pnpm gen`。
2. 需要反复试表结构时，在根目录 `.env` 设置 `DATABASE_PUSH_URL`，指向已用现有迁移初始化的个人可重建库，运行 `pnpm --filter @verluma/db db:push`。功能定稿后生成迁移：

```bash
pnpm --filter @verluma/db db:generate
```

3. 人工审查新 `libs/db/migrations/<tag>/migration.sql`：
   - 确认没有意外 `DROP` / `TRUNCATE` / `ALTER COLUMN ... TYPE`。
   - 破坏性 DDL / 类型变更 / 对已有表非并发建索引由 仓库锁定版本的 Squawk 原生规则拦截；确需执行时，在 SQL 语句前写两行注释。第一行用中文说明原因，第二行仅写 `-- squawk-ignore <rule>`。
   - Drizzle 官方迁移器在事务内运行，不支持在迁移文件内执行 `CREATE INDEX CONCURRENTLY`。大表需并发建索引时，由运维在窗口期独立于事务外执行后再对齐 schema。
4. 审查结构迁移后生成注释迁移。仅改注释时可直接从这一步开始。`db:comments:generate` 在内存 PGlite 中重放本地迁移，按声明差异追加 `*_comment`，无差异时不写文件。核对生成的 SQL，再运行门禁和类型检查。按[迁移检查说明](../../../docs/testing.md)用 `db:check-migrations` 只读比对 Schema 和快照，预期为 `no_changes`。仍有差异时回到结构迁移步骤。此检查不连接验证库，手写 SQL 和回填效果仍需实测。

```bash
pnpm --filter @verluma/db db:comments:generate
pnpm --filter @verluma/db db:check-migrations
pnpm --filter @verluma/db db:check-ddl
pnpm typecheck
```

5. 将 `DATABASE_MIGRATE_URL` 指向另一份处于上一版的验证库，执行迁移并核对数据回填。`push` 过的库没有此次迁移的账本记录，重放可能遇到列已存在。

```bash
pnpm --filter @verluma/db db:migrate
pnpm --filter @verluma/db db:seed
```

6. 迁移后直接校验注释，预期零差异。失败时用 `db:comments:diff` 排查缺失的迁移或声明。`db:comments:apply` 仅用于个人试验库。

```bash
pnpm --filter @verluma/db db:comments:check
```

7. 用 PGlite 回归：`pnpm test libs/db/src/db.test.ts`（必要时加新断言）。

## 红线

- 共享开发、测试、生产库使用已提交的迁移。严禁在 `server.ts` 启动时自动迁移。
- 迁移使用 `DATABASE_MIGRATE_URL`（Owner），运行使用 `DATABASE_URL`（非 SUPERUSER / 非 BYPASSRLS）。
- 金额/库存/状态字段变更必须同步检查条件原子 SQL 与 `*_TRANSITIONS` 真理表。
- 不要手改已应用迁移；失败就新增修复迁移。
- 设计敏感列前按核心工程约定确认加密或脱敏需求。
