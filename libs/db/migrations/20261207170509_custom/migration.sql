CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
-- 搜索索引依赖上一步安装的扩展，此时初始迁移中的用户表仍为空表。
-- squawk-ignore require-concurrent-index-creation
CREATE INDEX "user_live_search_idx" ON "user" USING gin ("name" gin_trgm_ops,"username" gin_trgm_ops,"email" gin_trgm_ops) WHERE "deleted_at" IS NULL;--> statement-breakpoint
-- 强制 Opt-in RLS 表即使在表所有者角色下也受行级策略约束（Fail-Closed）。
ALTER TABLE "rls_opt_in_records" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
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
      AND table_name NOT IN ('ai_conversations', 'ai_tool_executions')
  LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
      t || '_set_updated_at', t
    );
  END LOOP;
END $$;
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_definitions" IS '审批流程草稿与最新发布版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."created_by" IS '创建人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."updated_by" IS '最后更新人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."key" IS '流程唯一键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."name" IS '流程名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."business_type" IS '业务适配器标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."graph" IS '可编辑流程图';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."revision" IS '草稿乐观锁版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."published_version" IS '最近发布的版本号';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_active_definitions" IS '审批业务当前生效的流程绑定';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_active_definitions"."business_type" IS '业务适配器标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_active_definitions"."definition_id" IS '生效流程定义，使用该定义最新发布的版本';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_versions" IS '不可变的审批流程发布快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_versions"."id" IS '快照主键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_versions"."definition_id" IS '流程定义';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_versions"."version" IS '定义内版本号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_versions"."graph" IS '发布时流程图';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_versions"."created_at" IS '发布时间';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_instances" IS '审批申请与独立业务执行状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."created_by" IS '创建人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."updated_by" IS '最后更新人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."definition_id" IS '流程定义';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."version_id" IS '发布快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."version" IS '绑定的版本号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."definition_name" IS '发起时的流程名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."business_type" IS '业务适配器标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."business_id" IS '业务记录标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."business_version" IS '发起时业务版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."summary" IS '业务审批摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."fields" IS '准许用于分支的数字字段快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."applicant_id" IS '发起账号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."status" IS '审批状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."execution_status" IS '业务执行状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."execution_error" IS '最近的业务失败诊断';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."current_node_id" IS '当前等待或待推进的审批节点';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."resubmission_of" IS '被撤回的原始申请';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_nodes" IS '审批实例的会签节点';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."id" IS '节点实例主键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."instance_id" IS '所属审批实例';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."step_id" IS '流程图节点标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."title" IS '节点标题快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."quorum" IS '要求同意票数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."status" IS '表决状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."deadline_at" IS '投票截止时刻';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."created_at" IS '指派时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."last_reminded_at" IS '最近一次人工催办';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_assignments" IS '审批节点的初始指派人员';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_assignments"."node_id" IS '审批节点';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_assignments"."user_id" IS '指派账号';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_votes" IS '审批节点的不可重复表决';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_votes"."node_id" IS '审批节点';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_votes"."user_id" IS '投票账号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_votes"."decision" IS '表决意见';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_votes"."reason" IS '驳回理由或同意说明';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_votes"."created_at" IS '投票时间';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_events" IS '审批时间线事件';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_events"."id" IS '事件主键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_events"."instance_id" IS '审批实例';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_events"."node_id" IS '关联审批节点';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_events"."actor_id" IS '操作账号，系统动作留空';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_events"."kind" IS '事件类型';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_events"."created_at" IS '发生时间';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_notifications" IS '审批事件和个人站内信的关联，每个事件对同一用户只投递一次';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_notifications"."event_id" IS '审批事件 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_notifications"."recipient_id" IS '接收人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_notifications"."notification_id" IS '站内信 ID，继承站内信已读和留存规则';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_business_executions" IS '审批业务执行凭证，与适配器的业务写入同事务提交';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_business_executions"."instance_id" IS '已执行业务写入的审批实例 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_business_executions"."created_at" IS '业务执行时间';
