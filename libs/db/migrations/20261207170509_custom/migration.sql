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
--> statement-breakpoint
COMMENT ON TABLE "public"."export_attempts" IS '导出领取和暂存对象记录';
--> statement-breakpoint
COMMENT ON TABLE "public"."export_jobs" IS '异步数据导出任务表';
--> statement-breakpoint
COMMENT ON TABLE "public"."export_records" IS '仅保留授权投影的导出快照';
--> statement-breakpoint
COMMENT ON TABLE "public"."import_attempts" IS '导入阶段执行历史与待回收对象';
--> statement-breakpoint
COMMENT ON TABLE "public"."import_jobs" IS '异步数据导入任务表';
--> statement-breakpoint
COMMENT ON TABLE "public"."import_records" IS '导入记录的预检与逐行提交结果';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_attempts"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_attempts"."created_by" IS '创建人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_attempts"."ended_at" IS '尝试结束时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_attempts"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_attempts"."job_id" IS '导出任务编号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_attempts"."object_key" IS '本次尝试专属的暂存对象键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_attempts"."outcome" IS '执行结果或失败原因码';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_attempts"."run_id" IS '调度执行编号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_attempts"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_attempts"."updated_by" IS '最后更新人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."approval_id" IS '当前绑定的审批实例编号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."attempt_id" IS '当前领取标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."attempts" IS '已领取的执行次数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."completed_at" IS '完成时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."created_by" IS '创建人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."deadline_at" IS '当前阶段截止时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."department_id" IS '创建任务时的归属部门 ID 快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."error_message" IS '失败原因说明';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."filters" IS '导出筛选条件快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."format" IS '导出文件格式（csv / xlsx）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."headers" IS '冻结的授权列标题';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."job_type" IS '导出业务类型';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."owner_id" IS '任务发起人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."policy" IS '冻结的格式与安全预算';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."protocol_version" IS '任务协议版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."resource_id" IS '生成的私有 S3 文件资源 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."row_count" IS '导出总行数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."run_id" IS 'Hatchet 执行编号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."snapshot_digest" IS '按列顺序和行序计算的文件内容摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."snapshot_expires_at" IS '快照最晚使用时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."source" IS '导出任务调用来源（admin / a2a）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."stage" IS '准备快照、待审批、发布或终态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."status" IS '任务执行状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."updated_by" IS '最后更新人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_records"."cells" IS '按授权列顺序保存的脱敏值';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_records"."job_id" IS '导出任务编号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_records"."ordinal" IS '快照行序号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_attempts"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_attempts"."created_by" IS '创建人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_attempts"."ended_at" IS '执行结束时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_attempts"."error_code" IS '脱敏错误码';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_attempts"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_attempts"."job_id" IS '导入任务标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_attempts"."object_key" IS '本次执行独占的私有对象键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_attempts"."queued_at" IS '本阶段首次入队时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_attempts"."run_id" IS '调度执行标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_attempts"."stage" IS '执行阶段';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_attempts"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_attempts"."updated_by" IS '最后更新人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."attempt_id" IS '当前领取记录标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."attempts" IS '当前阶段已领取的执行次数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."checkpoint" IS '连续完成的记录序号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."completed_at" IS '完成时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."confirmation_digest" IS '绑定源版本、规则、快照与预检通过集合的摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."confirmed_at" IS '发起人确认通过集合的时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."created_by" IS '创建人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."deadline_at" IS '当前阶段截止时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."department_id" IS '创建任务时的归属部门 ID 快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."error_code" IS '脱敏的阶段错误码';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."error_message" IS '失败原因说明';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."error_resource_id" IS '错误报告文件资源 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."failed_rows" IS '导入失败行数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."job_type" IS '导入业务类型';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."original_filename" IS '原始上传文件名';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."owner_id" IS '任务发起人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."policy" IS '提交时冻结的安全和业务预算';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."protocol_version" IS '导入任务协议版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."queued_at" IS '本阶段首次提交到发件箱时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."report_status" IS '独立失败报告生成状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."run_id" IS '当前调度执行标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."snapshot" IS '私有快照的对象标识、长度、版本与完整文件摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."source_etag" IS '创建任务预检时绑定的源文件 ETag（Worker 读取时强校验防替换）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."source_object_key" IS '上传凭证绑定的源对象键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."source_resource_id" IS '关联的导入源文件资源 ID（源文件清理删除后置空）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."source_size" IS '上传凭证绑定的字节数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."source_version_id" IS '创建任务预检时绑定的 S3 对象 VersionId（可选不可变版本标识）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."stage" IS '当前导入阶段，待确认时只允许确认本次完整预检';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."status" IS '任务执行状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."success_rows" IS '成功导入行数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."total_rows" IS '导入总行数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."updated_by" IS '最后更新人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."validated_rows" IS '提交时预校验通过的行数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."validation" IS '停用列，保留历史记录';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_jobs"."validation_id" IS '已完整发布的预检版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_records"."accepted" IS '是否属于本次预检通过集合';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_records"."code" IS '问题码';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_records"."committed" IS '是否已提交本条处理结果';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_records"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_records"."created_by" IS '创建人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_records"."email_key" IS '邮箱去重摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_records"."field" IS '问题所在字段';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_records"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_records"."job_id" IS '导入任务标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_records"."line" IS '文件中的物理起始行号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_records"."ordinal" IS '从一开始的数据记录序号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_records"."reason" IS '脱敏问题说明';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_records"."sheet" IS '工作表标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_records"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_records"."updated_by" IS '最后更新人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_records"."username_key" IS '用户名去重摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."import_records"."validation_id" IS '绑定源版本的预检执行标识';
--> statement-breakpoint
COMMENT ON TABLE "public"."storage_multipart_uploads" IS '独立分段上传回收凭据，首段上传前登记，禁止作为文件签发';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_multipart_uploads"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_multipart_uploads"."object_key" IS '受控暂存对象键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_multipart_uploads"."upload_id" IS '对象存储返回的分段上传标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_multipart_uploads"."next_retry_at" IS '允许尝试中止上传的时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_multipart_uploads"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."export_jobs"."error_code" IS '脱敏的导出阶段错误码';
--> statement-breakpoint
COMMENT ON TABLE "public"."workbench_selections" IS '用户上次选用的工作台';
--> statement-breakpoint
COMMENT ON TABLE "public"."workbench_versions" IS '个人工作台永久版本及保存回执';
--> statement-breakpoint
COMMENT ON COLUMN "public"."roles"."scope_overrides" IS '逐权限点覆盖角色默认范围，未覆盖的权限点继承默认范围';
--> statement-breakpoint
COMMENT ON COLUMN "public"."workbench_selections"."revision" IS '选择修订号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."workbench_selections"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."workbench_selections"."user_id" IS '所属用户';
--> statement-breakpoint
COMMENT ON COLUMN "public"."workbench_selections"."version_id" IS '当前版本，空表示系统预设';
--> statement-breakpoint
COMMENT ON COLUMN "public"."workbench_versions"."conversation_id" IS '来源助手会话，独立于会话清理';
--> statement-breakpoint
COMMENT ON COLUMN "public"."workbench_versions"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."workbench_versions"."definition" IS '受限的工作台布局定义，不含业务数据';
--> statement-breakpoint
COMMENT ON COLUMN "public"."workbench_versions"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."workbench_versions"."preset_revision" IS '来源系统预设修订，含当时的可用组件范围';
--> statement-breakpoint
COMMENT ON COLUMN "public"."workbench_versions"."request_hash" IS '规范化编辑请求摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."workbench_versions"."request_id" IS '幂等请求标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."workbench_versions"."revision" IS '提交时的选择修订号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."workbench_versions"."selected" IS '提交时是否自动选用';
--> statement-breakpoint
COMMENT ON COLUMN "public"."workbench_versions"."source_version_id" IS '来源个人版本，空表示系统预设';
--> statement-breakpoint
COMMENT ON COLUMN "public"."workbench_versions"."title" IS '服务端生成的工作台标题';
--> statement-breakpoint
COMMENT ON COLUMN "public"."workbench_versions"."user_id" IS '所属用户';
