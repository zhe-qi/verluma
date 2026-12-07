-- 全新模板无历史存量库，移除恒为 true 的历史 scope_enforced 列
-- squawk-ignore ban-drop-column
ALTER TABLE "export_jobs" DROP COLUMN "scope_enforced";--> statement-breakpoint
-- 全新模板无历史存量库，账号用户名已在全链路必填，收紧为 NOT NULL
-- squawk-ignore adding-not-nullable-field
ALTER TABLE "user" ALTER COLUMN "username" SET NOT NULL;--> statement-breakpoint
-- 全新模板无历史存量库，且 Drizzle 迁移器单文件运行在同一事务内，直接添加并校验源对象版本约束
-- squawk-ignore constraint-missing-not-valid
ALTER TABLE "import_jobs" ADD CONSTRAINT "import_jobs_source_identity_required" CHECK (COALESCE(NULLIF("source_etag", ''), NULLIF("source_version_id", '')) IS NOT NULL);
