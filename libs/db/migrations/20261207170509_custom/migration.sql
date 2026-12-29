CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
-- 搜索索引依赖上一步安装的扩展，此时初始迁移中的用户表仍为空表。
-- squawk-ignore require-concurrent-index-creation
CREATE INDEX "user_live_search_idx" ON "user" USING gin ("name" gin_trgm_ops,"username" gin_trgm_ops,"email" gin_trgm_ops) WHERE "deleted_at" IS NULL;--> statement-breakpoint
-- 强制 Opt-in RLS 表即使在表所有者角色下也受行级策略约束（Fail-Closed）。
ALTER TABLE "rls_opt_in_records" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- module:enterprise-identity
ALTER TABLE "enterprise_connectors" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "enterprise_identities" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "enterprise_sync_runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- endmodule
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  -- 仅当本次 UPDATE 未显式改写 updated_at 时补 now()，保留应用层与种子显式赋值的确定性。
  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at = now();
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
-- session 和 OAuth 表已在 init 中创建，统一在此安装更新时间触发器。
DO $$
DECLARE
  t text;
BEGIN
  FOR t IN
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'updated_at'
      AND table_name NOT IN ('ai_conversations', 'ai_tool_executions')
  LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
      t || '_set_updated_at', t
    );
  END LOOP;
END $$;
