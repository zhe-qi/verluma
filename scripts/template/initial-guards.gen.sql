-- 此文件由 @verluma/registry-plugin 自动生成，请勿手动修改。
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
DO $$
DECLARE
  t text;
BEGIN
  FOR t IN
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'updated_at'
      -- 不参与触发器的表由各模块 manifest 的 guardExempt 声明，生成时按安装结果展开。
      AND table_name NOT IN ('ai_conversations', 'ai_tool_executions')
  LOOP
    EXECUTE format(
      'CREATE OR REPLACE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
      t || '_set_updated_at', t
    );
  END LOOP;
END $$;
