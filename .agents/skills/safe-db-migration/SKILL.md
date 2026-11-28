---
name: safe-db-migration
description: 在 Verluma 修改 PostgreSQL 18 / Drizzle Schema、生成或审查迁移时使用。强制 drizzle-kit generate + 自定义 migrate.ts，禁 push，含破坏性 DDL 门禁与中文注释同步。
---

# 安全数据库迁移

## 先读

1. `libs/db/src/migrate.ts`（按文件 Runner、advisory lock、lock/statement timeout）。
2. `libs/db/src/ddl-gate.ts`（项目特有 DDL 门禁：普通 `TRUNCATE` 与 `CONCURRENTLY` 必须声明 `-- migrate:no-transaction`）。
3. `docs/adr/0002-security-and-migrations.md`。
4. `.agents/skills/drizzle/SKILL.md` 与 `.agents/skills/supabase-postgres-best-practices/SKILL.md`。

## 工作流

1. 在 `libs/db/src/schema/*.ts` 用 `baseColumns`（PG 18 `DEFAULT uuidv7()` + `pgInstant`）定义表/列。
   - 表名、列名、枚举与索引按现有 `org.ts` / `platform.ts` 风格使用 snake_case。
   - 每个表和列补中文注释；同步维护 `*.comments.ts`。
2. 只生成迁移：

```bash
pnpm --filter @verluma/db db:generate
```

3. 人工审查新 `libs/db/migrations/<tag>/migration.sql`：
   - 确认没有意外 `DROP` / `TRUNCATE` / `ALTER COLUMN ... TYPE`。
   - 破坏性 DDL / 类型变更 / 对已有表非并发建索引由 Squawk 2.74 原生规则拦截；确需执行时必须说明原因，并在该语句前使用官方行内豁免：`-- squawk-ignore <rule> <中文原因>`（如 `-- squawk-ignore ban-drop-column 已完成 Expand->Contract 双发下线`），不要静默绕过门禁。
   - 大表索引优先 `CREATE INDEX CONCURRENTLY`，此时迁移文件头加 `-- migrate:no-transaction`（项目门禁强制二者成对出现）。
4. 跑门禁与类型检查：

```bash
pnpm --filter @verluma/db db:check-ddl
pnpm typecheck
```

5. 本地应用与种子：

```bash
pnpm --filter @verluma/db db:migrate
pnpm --filter @verluma/db db:seed
```

6. 同步 PG 注释（按实际可用子命令）：

```bash
pnpm exec verluma-db-comments diff --module libs/db/src/comments.ts
pnpm exec verluma-db-comments check --module libs/db/src/comments.ts
pnpm exec verluma-db-comments apply --module libs/db/src/comments.ts
```

> 亦可直接用 `pnpm --filter @verluma/db db:comments:diff|check|apply`（已在 `libs/db/package.json` 内置 `--module ./src/comments.ts`）。

7. 用 PGlite 回归：`pnpm test -- libs/db/src/db.test.ts`（必要时加新断言）。

## 红线

- 严禁 `drizzle-kit push`；严禁在 `server.ts` 启动时自动迁移。
- 迁移使用 `DATABASE_MIGRATE_URL`（Owner），运行使用 `DATABASE_URL`（非 SUPERUSER / 非 BYPASSRLS）。
- 金额/库存/状态字段变更必须同步检查条件原子 SQL 与 `*_TRANSITIONS` 真理表。
- 不要手改已应用迁移；失败就新增修复迁移。
- 未经用户确认不要新增列加密/脱敏逻辑（PII 人工闸门）。
