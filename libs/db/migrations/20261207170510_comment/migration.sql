-- 此文件由 db:comments:generate 自动生成，请勿手动修改。
COMMENT ON TYPE "public"."ai_approval_status" IS 'AI 工具审批状态';
--> statement-breakpoint
COMMENT ON TYPE "public"."ai_conversation_status" IS 'AI 会话状态';
--> statement-breakpoint
COMMENT ON TYPE "public"."ai_message_finish_reason" IS 'AI 消息结束原因';
--> statement-breakpoint
COMMENT ON TYPE "public"."ai_message_role" IS 'AI 消息角色';
--> statement-breakpoint
COMMENT ON TYPE "public"."ai_tool_execution_status" IS 'AI 工具执行状态';
--> statement-breakpoint
COMMENT ON TYPE "public"."ai_tool_risk_tier" IS 'AI 工具风险级别';
--> statement-breakpoint
COMMENT ON TYPE "public"."data_scope_type" IS '行级数据权限范围枚举（ALL / DEPT_AND_CHILDREN / DEPT_ONLY / CUSTOM / SELF_ONLY）';
--> statement-breakpoint
COMMENT ON TYPE "public"."export_file_format" IS '数据导出文件格式枚举（csv / xlsx）';
--> statement-breakpoint
COMMENT ON TYPE "public"."export_job_source" IS '异步导出任务调用来源枚举（admin / a2a）';
--> statement-breakpoint
COMMENT ON TYPE "public"."export_job_status" IS '异步导出任务状态枚举';
--> statement-breakpoint
COMMENT ON TYPE "public"."idempotency_status" IS '写操作幂等键三态枚举（in_flight / succeeded / failed）';
--> statement-breakpoint
COMMENT ON TYPE "public"."import_job_status" IS '异步导入任务状态枚举';
--> statement-breakpoint
COMMENT ON TYPE "public"."login_log_event" IS '登录日志事件类型枚举';
--> statement-breakpoint
COMMENT ON TYPE "public"."login_log_status" IS '登录日志成败状态枚举（success / failed）';
--> statement-breakpoint
COMMENT ON TYPE "public"."notice_status" IS '系统公告状态枚举（draft / published / revoked）';
--> statement-breakpoint
COMMENT ON TYPE "public"."notice_target_scope" IS '系统公告受众范围枚举（all / departments / roles）';
--> statement-breakpoint
COMMENT ON TYPE "public"."notice_type" IS '系统公告类型枚举（announcement / maintenance / security）';
--> statement-breakpoint
COMMENT ON TYPE "public"."notification_category" IS '个人站内信分类枚举（system / export / import / security）';
--> statement-breakpoint
COMMENT ON TYPE "public"."param_value_type" IS '系统参数值类型枚举（string / number / boolean / json）';
--> statement-breakpoint
COMMENT ON TYPE "public"."record_status" IS '通用启停状态枚举（active / disabled）';
--> statement-breakpoint
COMMENT ON TYPE "public"."resource_upload_status" IS '对象存储资源上传状态枚举（pending / uploaded）';
--> statement-breakpoint
COMMENT ON TYPE "public"."resource_visibility" IS '对象存储资源可见性枚举（private / public）';
--> statement-breakpoint
COMMENT ON TYPE "public"."webhook_event_status" IS '第三方 Webhook 事件处理状态枚举（received / processing / processed / failed）';
--> statement-breakpoint
COMMENT ON TABLE "public"."account" IS 'Better Auth 认证凭据与第三方 OAuth 绑定表';
--> statement-breakpoint
COMMENT ON TABLE "public"."ai_conversations" IS 'AI 会话主表';
--> statement-breakpoint
COMMENT ON TABLE "public"."ai_messages" IS 'AI 消息明细表';
--> statement-breakpoint
COMMENT ON TABLE "public"."ai_runs" IS 'AI 助手独立页面任务及只读执行摘要';
--> statement-breakpoint
COMMENT ON TABLE "public"."ai_tool_execution_audit_logs" IS 'AI 工具执行与业务审计日志关联表';
--> statement-breakpoint
COMMENT ON TABLE "public"."ai_tool_executions" IS 'AI 工具调用与审批审计表';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_active_definitions" IS '审批业务当前生效的流程绑定';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_assignments" IS '审批节点的初始指派人员';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_business_executions" IS '审批业务执行凭证，与适配器的业务写入同事务提交';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_definitions" IS '审批流程草稿与最新发布版本';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_events" IS '审批时间线事件';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_instances" IS '审批申请与独立业务执行状态';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_nodes" IS '审批实例的会签节点';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_notifications" IS '审批事件和个人站内信的关联，每个事件对同一用户只投递一次';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_versions" IS '不可变的审批流程发布快照';
--> statement-breakpoint
COMMENT ON TABLE "public"."approval_votes" IS '审批节点的不可重复表决';
--> statement-breakpoint
COMMENT ON TABLE "public"."audit_logs" IS '关键操作审计日志表（含变更前后快照）';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_adoptions" IS '文档修订采纳历史，同一文档的采纳区间不可重叠';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_build_stages" IS '构建阶段状态、尝试租约及完成回执';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_builds" IS '文档索引构建请求及幂等回执';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_chunk_units" IS '检索片段与同一修订内证据单元的覆盖关系';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_chunks" IS '单次索引尝试生成的连续原文片段';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_collection_targets" IS '集合定向阅读目标，定向模式下空集拒绝所有人';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_collections" IS '知识集合，规定文档的第一层阅读受众';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_dependencies" IS '从摘要来源清单自动投影的依赖边，用于反查和交付复核';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_document_targets" IS '文档定向阅读目标，须同时满足集合受众条件';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_documents" IS '知识文档，维护跨修订的身份、管理归属和访问条件';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_embeddings" IS '按知识空间、向量空间及正文摘要共享的持久向量';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_evidence_units" IS '可独立引用的证据单元，绑定原文修订及必要例外';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_index_attempts" IS '已领取的索引尝试，隔离不同重试产生的片段';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_publications" IS '文档目标构建与当前生效构建指针';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_representation_ids" IS '摘要版本永久登记，清理正文后仍禁止复用版本键';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_representations" IS '已发布的不可变摘要版本，可整份退役后清理';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_revisions" IS '不可改写的文档原文修订，仅允许撤销一次';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_search_chunks" IS '按构建和原文定位的持久词项与向量关联';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_search_groups" IS '检索投影回执，关联不可变构建和本次索引尝试';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_vector_batches" IS '向量生成批次、租约和实际使用量，保留未确认的外发记录';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_vector_spaces" IS '知识空间内独立的向量模型与编码协议';
--> statement-breakpoint
COMMENT ON TABLE "public"."context_workspaces" IS '知识空间，限定来源、构建与证据的归属';
--> statement-breakpoint
COMMENT ON TABLE "public"."department_leaders" IS '部门负责人';
--> statement-breakpoint
COMMENT ON TABLE "public"."departments" IS '组织部门树表（单租户默认 + 部门数据权限底座）';
--> statement-breakpoint
COMMENT ON TABLE "public"."dict_items" IS '系统字典项明细表';
--> statement-breakpoint
COMMENT ON TABLE "public"."dict_types" IS '系统字典类型表';
--> statement-breakpoint
COMMENT ON TABLE "public"."enterprise_connectors" IS '企业应用连接器';
--> statement-breakpoint
COMMENT ON TABLE "public"."enterprise_identities" IS '应用内企业身份绑定';
--> statement-breakpoint
COMMENT ON TABLE "public"."enterprise_sync_runs" IS '企业通讯录同步记录';
--> statement-breakpoint
COMMENT ON TABLE "public"."export_attempts" IS '导出领取和暂存对象记录';
--> statement-breakpoint
COMMENT ON TABLE "public"."export_jobs" IS '异步数据导出任务表';
--> statement-breakpoint
COMMENT ON TABLE "public"."export_records" IS '仅保留授权投影的导出快照';
--> statement-breakpoint
COMMENT ON TABLE "public"."idempotency_keys" IS '写操作 Idempotency-Key 三态幂等表';
--> statement-breakpoint
COMMENT ON TABLE "public"."import_attempts" IS '导入阶段执行历史与待回收对象';
--> statement-breakpoint
COMMENT ON TABLE "public"."import_jobs" IS '异步数据导入任务表';
--> statement-breakpoint
COMMENT ON TABLE "public"."import_records" IS '导入记录的预检与逐行提交结果';
--> statement-breakpoint
COMMENT ON TABLE "public"."jwks" IS 'Better Auth JWT 签名密钥';
--> statement-breakpoint
COMMENT ON TABLE "public"."login_logs" IS '登录安全日志表（登录、禁用、锁定与会话撤销事件）';
--> statement-breakpoint
COMMENT ON TABLE "public"."memory_owners" IS '个人展示偏好的所有权和使用开关';
--> statement-breakpoint
COMMENT ON TABLE "public"."memory_sources" IS '本人确认的展示偏好版本和远端同步、撤销清理凭据';
--> statement-breakpoint
COMMENT ON TABLE "public"."notice_reads" IS '系统公告已读回执表（复合主键保证幂等去重）';
--> statement-breakpoint
COMMENT ON TABLE "public"."notices" IS '系统公告表（读扩散模型，支持全员/部门/角色定向展示）';
--> statement-breakpoint
COMMENT ON TABLE "public"."oauth_access_token" IS 'OAuth 不透明访问令牌';
--> statement-breakpoint
COMMENT ON TABLE "public"."oauth_client" IS '外部助手 OAuth 客户端';
--> statement-breakpoint
COMMENT ON TABLE "public"."oauth_client_resource" IS 'OAuth 客户端允许访问的资源';
--> statement-breakpoint
COMMENT ON TABLE "public"."oauth_consent" IS '员工对外部助手的当前授权';
--> statement-breakpoint
COMMENT ON TABLE "public"."oauth_refresh_token" IS 'OAuth 刷新令牌及轮换状态';
--> statement-breakpoint
COMMENT ON TABLE "public"."oauth_resource" IS 'OAuth 受保护资源及签发策略';
--> statement-breakpoint
COMMENT ON TABLE "public"."outbox_events" IS '随业务事务提交的 Hatchet 投递意图';
--> statement-breakpoint
COMMENT ON TABLE "public"."params" IS '系统配置参数表';
--> statement-breakpoint
COMMENT ON TABLE "public"."passkey" IS 'Better Auth WebAuthn 通行密钥凭证';
--> statement-breakpoint
COMMENT ON TABLE "public"."proposals" IS '独立于聊天留存的受控操作提案与执行账本';
--> statement-breakpoint
COMMENT ON TABLE "public"."resources" IS '对象存储文件资源表（S3 直传与私有下载双预签名底座）';
--> statement-breakpoint
COMMENT ON TABLE "public"."rls_opt_in_records" IS '按需 Opt-in 多租户 PG RLS 回归验证表';
--> statement-breakpoint
COMMENT ON TABLE "public"."role_departments" IS '角色自定义数据范围（dataScope=CUSTOM）关联部门表';
--> statement-breakpoint
COMMENT ON TABLE "public"."roles" IS 'RBAC 角色与数据权限配置表';
--> statement-breakpoint
COMMENT ON TABLE "public"."session" IS 'Better Auth 全局登录会话与设备绑定';
--> statement-breakpoint
COMMENT ON TABLE "public"."state_entries" IS '共享缓存、认证凭证、窗口计数及权限版本';
--> statement-breakpoint
COMMENT ON TABLE "public"."state_events" IS '短期跨进程通知记录';
--> statement-breakpoint
COMMENT ON TABLE "public"."state_leases" IS '带所有者的排他租约';
--> statement-breakpoint
COMMENT ON TABLE "public"."state_sessions" IS '旧版共享状态会话与设备绑定，仅供升级回退';
--> statement-breakpoint
COMMENT ON TABLE "public"."state_usage" IS '并发窗口与用量预留结算明细';
--> statement-breakpoint
COMMENT ON TABLE "public"."storage_delete_queue" IS '对象存储待删除重试队列（持久化 S3 回收依据）';
--> statement-breakpoint
COMMENT ON TABLE "public"."storage_multipart_uploads" IS '独立分段上传回收凭据，首段上传前登记，禁止作为文件签发';
--> statement-breakpoint
COMMENT ON TABLE "public"."two_factor" IS 'Better Auth 两步验证（TOTP）凭据表';
--> statement-breakpoint
COMMENT ON TABLE "public"."user" IS 'Better Auth 全局用户表（永不启用租户 RLS）';
--> statement-breakpoint
COMMENT ON TABLE "public"."user_departments" IS '用户当前部门任职';
--> statement-breakpoint
COMMENT ON TABLE "public"."user_notifications" IS '个人站内信表（写扩散模型，承载导出/导入/安全等个人触达消息）';
--> statement-breakpoint
COMMENT ON TABLE "public"."user_roles" IS '用户角色授权及独立来源';
--> statement-breakpoint
COMMENT ON TABLE "public"."verification" IS 'Better Auth 验证码与一次性令牌表';
--> statement-breakpoint
COMMENT ON TABLE "public"."webhook_event_dedups" IS '第三方 Webhook 持久去重墓碑表（清理过期载荷后保留上游三元组去重依据）';
--> statement-breakpoint
COMMENT ON TABLE "public"."webhook_events" IS '第三方 Webhook 验签落库与幂等去重表';
--> statement-breakpoint
COMMENT ON TABLE "public"."workbench_selections" IS '用户上次选用的工作台';
--> statement-breakpoint
COMMENT ON TABLE "public"."workbench_versions" IS '个人工作台永久版本及保存回执';
--> statement-breakpoint
COMMENT ON COLUMN "public"."account"."access_token" IS '第三方授权访问令牌';
--> statement-breakpoint
COMMENT ON COLUMN "public"."account"."access_token_expires_at" IS '访问令牌过期时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."account"."account_id" IS '第三方平台或本地账号标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."account"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."account"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."account"."id_token" IS '第三方身份令牌';
--> statement-breakpoint
COMMENT ON COLUMN "public"."account"."password" IS 'scrypt 密码哈希值';
--> statement-breakpoint
COMMENT ON COLUMN "public"."account"."provider_id" IS '认证提供方标识（如 credential / wechat）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."account"."refresh_token" IS '第三方授权刷新令牌';
--> statement-breakpoint
COMMENT ON COLUMN "public"."account"."refresh_token_expires_at" IS '刷新令牌过期时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."account"."scope" IS '第三方授权范围';
--> statement-breakpoint
COMMENT ON COLUMN "public"."account"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."account"."user_id" IS '关联用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_conversations"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_conversations"."deleted_at" IS '软删除时间（UTC，NULL 表示未删除）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_conversations"."department_id" IS '创建会话时的所属部门';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_conversations"."egress_policy_id" IS '创建会话时固定的模型外发策略版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_conversations"."entry_route" IS '唤起会话的来源页面路由';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_conversations"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_conversations"."last_message_at" IS '最后活跃时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_conversations"."message_count" IS '会话内有效消息条数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_conversations"."model_id" IS '最近实际使用的模型注册 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_conversations"."status" IS '会话状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_conversations"."title" IS '会话标题';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_conversations"."total_input_tokens" IS '累计输入 Token 数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_conversations"."total_output_tokens" IS '累计输出 Token 数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_conversations"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_conversations"."user_id" IS '会话归属用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_messages"."conversation_id" IS '所属会话 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_messages"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_messages"."department_id" IS '触发本条消息时的所属部门';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_messages"."finish_reason" IS '消息生成结束原因';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_messages"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_messages"."input_tokens" IS '本轮输入 Token 数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_messages"."latency_ms" IS '首包至结束的总耗时（毫秒）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_messages"."model_id" IS '实际生成消息的模型注册 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_messages"."output_tokens" IS '本轮输出 Token 数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_messages"."parts" IS '结构化消息片段，工具片段记录执行单与模型投影凭证';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_messages"."role" IS '消息角色';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_messages"."search_text" IS '从消息片段提取的纯文本摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_messages"."sequence" IS '会话内递增消息序号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_messages"."source_execution_ids" IS '模型输入的直接及传递来源执行单 ID，空数组表示无来源，NULL 表示来源未知';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_messages"."trace_id" IS '请求链路 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_runs"."actor_id" IS '发起人 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_runs"."call_id" IS '当前待处理操作的关联 ID，终态不可再推进';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_runs"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_runs"."department_id" IS '发起时的所属部门';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_runs"."expires_at" IS '任务最晚可推进时间，独立于证据留存期';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_runs"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_runs"."last_receipt_hash" IS '上次受理的回执摘要，用于重复请求去重';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_runs"."state" IS '待办、模型与用量、工具版本及核实结果，不含原始提示或推理过程';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_runs"."tab_id" IS '发起任务的浏览器标签实例';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_runs"."trace_id" IS '首次发起请求的链路 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_runs"."version" IS '每次成功推进后递增的任务版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_runs"."view_version" IS '允许接收指令的页面版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_execution_audit_logs"."audit_log_id" IS '业务操作产生的精确审计日志 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_execution_audit_logs"."created_at" IS '建立关联的时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_execution_audit_logs"."execution_id" IS '工具执行单 ID 快照，会话清理后仍保留至审计日志删除';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."actor_id" IS '发起工具调用的用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."approval_status" IS '审批状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."approved_at" IS '审批时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."approved_by" IS '审批确认人 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."args_json" IS '经契约校验后冻结的工具入参';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."conversation_id" IS '所属会话 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."department_id" IS '发起工具调用时的所属部门';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."duration_ms" IS '工具实际执行耗时（毫秒）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."error_code" IS '失败时的业务错误码';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."error_message" IS '失败时的中文说明';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."execution_status" IS '执行状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."expires_at" IS '待审批过期时间（UTC，写工具通常在发起后 15 分钟过期）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."message_id" IS '触发工具调用的助手消息 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."proposal_json" IS '写工具的审批提案，包含目标摘要、改动或创建预览及更新前置条件';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."required_permission" IS '工具执行所需的业务权限点';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."result_summary" IS '结构化结果摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."risk_tier" IS '工具风险级别';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."scope_snapshot" IS '工具执行时的数据可见范围快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."snapshot_json" IS '不可变的脱敏卡片与模型投影，含回放所需的读权限和策略凭证';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."tool_call_id" IS '模型生成的工具调用 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."tool_name" IS '工具名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."trace_id" IS '请求链路 ID，仅用于排查';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_tool_executions"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_active_definitions"."business_type" IS '业务适配器标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_active_definitions"."definition_id" IS '生效流程定义，使用该定义最新发布的版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_assignments"."node_id" IS '审批节点';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_assignments"."user_id" IS '指派账号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_business_executions"."created_at" IS '业务执行时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_business_executions"."instance_id" IS '已执行业务写入的审批实例 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."business_type" IS '业务适配器标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."created_by" IS '创建人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."graph" IS '可编辑流程图';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."key" IS '流程唯一键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."name" IS '流程名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."published_version" IS '最近发布的版本号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."revision" IS '草稿乐观锁版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_definitions"."updated_by" IS '最后更新人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_events"."actor_id" IS '操作账号，系统动作留空';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_events"."created_at" IS '发生时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_events"."id" IS '事件主键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_events"."instance_id" IS '审批实例';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_events"."kind" IS '事件类型';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_events"."node_id" IS '关联审批节点';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."applicant_id" IS '发起账号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."business_id" IS '业务记录标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."business_type" IS '业务适配器标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."business_version" IS '发起时业务版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."created_by" IS '创建人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."current_node_id" IS '当前等待或待推进的审批节点';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."definition_id" IS '流程定义';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."definition_name" IS '发起时的流程名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."execution_error" IS '最近的业务失败诊断';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."execution_status" IS '业务执行状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."fields" IS '准许用于分支的数字字段快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."resubmission_of" IS '被撤回的原始申请';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."status" IS '审批状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."summary" IS '业务审批摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."updated_by" IS '最后更新人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."version" IS '绑定的版本号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_instances"."version_id" IS '发布快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."created_at" IS '指派时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."deadline_at" IS '投票截止时刻';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."id" IS '节点实例主键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."instance_id" IS '所属审批实例';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."last_reminded_at" IS '最近一次人工催办';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."quorum" IS '要求同意票数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."status" IS '表决状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."step_id" IS '流程图节点标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_nodes"."title" IS '节点标题快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_notifications"."event_id" IS '审批事件 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_notifications"."notification_id" IS '站内信 ID，继承站内信已读和留存规则';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_notifications"."recipient_id" IS '接收人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_versions"."created_at" IS '发布时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_versions"."definition_id" IS '流程定义';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_versions"."graph" IS '发布时流程图';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_versions"."id" IS '快照主键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_versions"."version" IS '定义内版本号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_votes"."created_at" IS '投票时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_votes"."decision" IS '表决意见';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_votes"."node_id" IS '审批节点';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_votes"."reason" IS '驳回理由或同意说明';
--> statement-breakpoint
COMMENT ON COLUMN "public"."approval_votes"."user_id" IS '投票账号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."audit_logs"."action" IS 'Cedar 动作键或业务操作标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."audit_logs"."actor_id" IS '操作人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."audit_logs"."actor_name" IS '操作人姓名快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."audit_logs"."after_snapshot" IS '变更后数据快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."audit_logs"."before_snapshot" IS '变更前数据快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."audit_logs"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."audit_logs"."department_id" IS '记录操作时的所属部门 ID 快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."audit_logs"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."audit_logs"."ip_address" IS '客户端 IP 地址';
--> statement-breakpoint
COMMENT ON COLUMN "public"."audit_logs"."resource_id" IS '目标资源 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."audit_logs"."resource_type" IS '目标资源类型';
--> statement-breakpoint
COMMENT ON COLUMN "public"."audit_logs"."trace_id" IS '全链路追踪 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."audit_logs"."user_agent" IS '客户端 User-Agent';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_adoptions"."accepted_at" IS '采纳起点，含该时刻';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_adoptions"."document_id" IS '空间内的文档 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_adoptions"."replaced_at" IS '被替换时刻，不含该时刻，空表示尚未关闭';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_adoptions"."revision_id" IS '文档内的原文修订 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_adoptions"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_build_stages"."attempt" IS '最近一次领取序号，未领取为 0';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_build_stages"."build_id" IS '空间内的构建 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_build_stages"."failure_kind" IS '可重试或最终失败时的原因分类';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_build_stages"."lease_until" IS '运行中尝试的租约截止时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_build_stages"."result_sha256" IS '已完成阶段的结果 SHA-256 指纹';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_build_stages"."stage" IS '必需阶段，解析或索引';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_build_stages"."status" IS '阶段状态，待处理、运行中、可重试、失败或完成';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_build_stages"."target" IS '按空间、构建、阶段和尝试序号生成的独立目标路径，未领取为空';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_build_stages"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_builds"."actor_id" IS '发起构建的用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_builds"."config_sha256" IS '规范化检索配置的 SHA-256 指纹';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_builds"."document_id" IS '空间内的文档 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_builds"."id" IS '空间内的构建 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_builds"."parser_version" IS '原文解析器版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_builds"."publish_seq" IS '文档内单调递增的目标发布序号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_builds"."released_at" IS '首次实际发布时刻，历史迁移前未记录的构建和未发布构建为空';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_builds"."request_key" IS '同一文档和发起人内的幂等请求键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_builds"."request_sha256" IS '修订与构建参数的 SHA-256 请求指纹';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_builds"."revision_id" IS '文档内的原文修订 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_builds"."splitter_version" IS '分块策略版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_builds"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_chunk_units"."attempt" IS '索引阶段尝试序号，从 1 开始';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_chunk_units"."build_id" IS '空间内的构建 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_chunk_units"."document_id" IS '空间内的文档 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_chunk_units"."ordinal" IS '本次尝试内的片段序号，从 0 开始';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_chunk_units"."revision_id" IS '文档内的原文修订 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_chunk_units"."unit_id" IS '主条款或必要例外与片段相交的证据单元 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_chunk_units"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_chunks"."anchor" IS '片段的 UTF-8 字节半开区间及从 1 开始的起止行号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_chunks"."attempt" IS '索引阶段尝试序号，从 1 开始';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_chunks"."build_id" IS '空间内的构建 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_chunks"."content" IS '与原文逐字一致的检索正文';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_chunks"."content_sha256" IS '由触发器计算的片段 UTF-8 字节 SHA-256 摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_chunks"."document_id" IS '空间内的文档 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_chunks"."ordinal" IS '本次尝试内的片段序号，从 0 开始';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_chunks"."revision_id" IS '文档内的原文修订 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_chunks"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_collection_targets"."audience" IS '与集合一致的定向受众模式';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_collection_targets"."collection_id" IS '受限集合 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_collection_targets"."target_id" IS '可阅读集合的角色或部门 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_collection_targets"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_collections"."audience" IS '集合阅读受众模式，全体、指定角色或指定部门';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_collections"."classification" IS '集合内容分级';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_collections"."department_id" IS '集合管理归属部门 ID，可为空';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_collections"."egress_policy_id" IS '集合外发策略标识，默认仅限本地';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_collections"."id" IS '空间内的集合 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_collections"."name" IS '集合名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_collections"."owner_id" IS '集合管理归属用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_collections"."policy_epoch" IS '集合受众修改序号，恢复旧受众也使之前的清单失效';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_collections"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_dependencies"."document_id" IS '空间内的文档 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_dependencies"."representation_id" IS '依赖该证据的摘要版本 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_dependencies"."revision_id" IS '文档内的原文修订 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_dependencies"."unit_id" IS '摘要引用的证据单元 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_dependencies"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_document_targets"."audience" IS '与文档一致的定向受众模式';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_document_targets"."document_id" IS '空间内的文档 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_document_targets"."target_id" IS '可阅读文档的角色或部门 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_document_targets"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_documents"."audience" IS '文档阅读受众模式，继承集合或进一步限定角色、部门';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_documents"."classification" IS '文档内容分级';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_documents"."collection_id" IS '文档所属集合 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_documents"."department_id" IS '文档管理归属部门 ID，可为空';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_documents"."egress_policy_id" IS '文档外发策略标识，默认仅限本地';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_documents"."enabled" IS '是否允许文档参与发布和读取，默认停用';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_documents"."id" IS '空间内的文档 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_documents"."owner_id" IS '文档管理归属用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_documents"."policy_epoch" IS '文档启停与受众修改序号，恢复原设置也使之前的清单失效';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_documents"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_embeddings"."batch_id" IS '独占计算此摘要的批次 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_embeddings"."content_sha256" IS '原始 UTF-8 正文的 SHA-256 摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_embeddings"."dimensions" IS '冻结的模型输出维度';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_embeddings"."embedding" IS '单位长度的单精度向量，计算中或待核账时留空';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_embeddings"."space_id" IS '向量空间标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_embeddings"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_evidence_units"."anchor" IS '主条款的 UTF-8 字节半开区间及从 1 开始的起止行号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_evidence_units"."document_id" IS '空间内的文档 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_evidence_units"."exceptions" IS '按原文位置排序去重的必要例外区间，排除主锚点';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_evidence_units"."exceptions_sha256" IS '由触发器计算的规范例外数组 SHA-256 指纹';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_evidence_units"."heading_path" IS '用于展示的标题层级路径';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_evidence_units"."id" IS '空间内的证据单元 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_evidence_units"."revision_id" IS '文档内的原文修订 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_evidence_units"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_index_attempts"."attempt" IS '索引阶段尝试序号，从 1 开始';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_index_attempts"."build_id" IS '空间内的构建 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_index_attempts"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_publications"."active_build_id" IS '当前生效构建 ID，首次发布前为空';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_publications"."active_seq" IS '当前生效发布序号，与生效构建 ID 同时为空或同时存在';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_publications"."desired_build_id" IS '最近受理的目标构建 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_publications"."document_id" IS '空间内的文档 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_publications"."publish_seq" IS '目标构建的发布序号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_publications"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_representation_ids"."id" IS '已使用的摘要版本 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_representation_ids"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_representations"."content" IS '已发布摘要正文';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_representations"."content_sha256" IS '由触发器计算的摘要正文 UTF-8 字节 SHA-256 指纹';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_representations"."id" IS '空间内唯一的摘要版本 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_representations"."policy_version" IS '生成策略版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_representations"."retired_at" IS '整份摘要退役时间，空表示未退役';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_representations"."tier" IS '表达层级，当前固定为摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_representations"."unit_ids" IS '生成时使用的全部证据单元 ID，按 ID 排序且不重复';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_representations"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_revisions"."body" IS '完整原文，保留原始换行和空白';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_revisions"."content_sha256" IS '由触发器计算的原文 UTF-8 字节 SHA-256 摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_revisions"."document_id" IS '空间内的文档 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_revisions"."id" IS '文档内的原文修订 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_revisions"."recorded_at" IS '修订入库时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_revisions"."revision_no" IS '文档内唯一的正整数修订号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_revisions"."revoked_at" IS '修订撤销时间，空表示未撤销';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_revisions"."source_bytes" IS '不可变的原始文件字节，仅文件修订有值，不授予正文阅读角色';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_revisions"."source_map" IS '提取正文与原件的结构定位、解析版本和复核要求，与原件同时写入';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_revisions"."supersedes_id" IS '本次更正指向的较早修订 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_revisions"."title" IS '本次修订的标题';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_revisions"."valid_from" IS '业务有效期起点，含该时刻，空表示无下界';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_revisions"."valid_to" IS '业务有效期终点，不含该时刻，空表示无上界';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_revisions"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_search_chunks"."attempt" IS '索引阶段尝试序号，从 1 开始';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_search_chunks"."build_id" IS '空间内的构建 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_search_chunks"."content_sha256" IS '源片段正文的 UTF-8 字节 SHA-256 摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_search_chunks"."document_id" IS '空间内的文档 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_search_chunks"."ordinal" IS '本次尝试内的片段序号，从 0 开始';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_search_chunks"."revision_id" IS '文档内的原文修订 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_search_chunks"."terms" IS '正文与标题的去重预选词项，命中后仍须核对原文';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_search_chunks"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_search_groups"."attempt" IS '索引阶段尝试序号，从 1 开始';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_search_groups"."build_id" IS '空间内的构建 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_search_groups"."chunk_count" IS '组内连续片段数量';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_search_groups"."format" IS '分词投影版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_search_groups"."indexed_at" IS '投影写入时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_search_groups"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_batches"."attempt" IS '索引阶段尝试序号，从 1 开始';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_batches"."build_id" IS '空间内的构建 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_batches"."cost_cny" IS '已确认的本批次估算费用，人民币元';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_batches"."elapsed_ms" IS '提供方实际耗时，毫秒';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_batches"."finished_at" IS '完成或停止时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_batches"."id" IS '空间内的批次 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_batches"."lease_until" IS '批次租约截止时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_batches"."size" IS '批次去重后正文数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_batches"."space_id" IS '向量空间标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_batches"."started_at" IS '领取时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_batches"."status" IS '领取、已发出、就绪、失败、费用待查或丢弃状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_batches"."tokens" IS '已确认输入用量，未知时留空';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_batches"."truncated" IS '截断条数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_batches"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_spaces"."created_at" IS '首次登记时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_spaces"."dimensions" IS '向量维度';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_spaces"."model" IS '模型标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_spaces"."normalization" IS '向量归一化方法';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_spaces"."provider" IS '固定的模型提供方';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_spaces"."space_id" IS '完整模型协议的 SHA-256 十六进制标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_spaces"."version" IS '模型修订和输入处理版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_vector_spaces"."workspace_id" IS '所属知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_workspaces"."id" IS '知识空间 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_workspaces"."is_default" IS '是否为默认空间，全库至多一个';
--> statement-breakpoint
COMMENT ON COLUMN "public"."context_workspaces"."name" IS '空间名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."department_leaders"."department_id" IS '部门 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."department_leaders"."user_id" IS '负责人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."departments"."ancestors" IS '祖先路径物化字符串';
--> statement-breakpoint
COMMENT ON COLUMN "public"."departments"."code" IS '部门唯一编码';
--> statement-breakpoint
COMMENT ON COLUMN "public"."departments"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."departments"."created_by" IS '创建人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."departments"."deleted_at" IS '软删除时间（UTC，NULL 表示未删除）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."departments"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."departments"."name" IS '部门名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."departments"."parent_id" IS '父部门 ID（顶级部门为 NULL）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."departments"."sort_order" IS '同级排序号（升序，0~10000）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."departments"."status" IS '启停状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."departments"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."departments"."updated_by" IS '最后更新人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_items"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_items"."created_by" IS '创建人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_items"."deleted_at" IS '软删除时间（UTC，NULL 表示未删除）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_items"."description" IS '字典项备注';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_items"."dict_type_id" IS '所属字典类型 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_items"."extra" IS '扩展 JSON 元数据';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_items"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_items"."label" IS '字典项展示文案';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_items"."sort_order" IS '展示排序号（0~10000）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_items"."status" IS '启停状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_items"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_items"."updated_by" IS '最后更新人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_items"."value" IS '字典项存储值';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_types"."code" IS '字典唯一编码';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_types"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_types"."created_by" IS '创建人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_types"."deleted_at" IS '软删除时间（UTC，NULL 表示未删除）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_types"."description" IS '字典用途说明';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_types"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_types"."is_public" IS '是否允许匿名公开读取';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_types"."name" IS '字典名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_types"."sort_order" IS '展示排序号（0~10000）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_types"."status" IS '启停状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_types"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."dict_types"."updated_by" IS '最后更新人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_connectors"."app_id" IS '企业应用 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_connectors"."credentials" IS '绑定连接器身份的密文与密钥版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_connectors"."enterprise_id" IS '平台内企业 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_connectors"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_connectors"."last_success_at" IS '最近完整同步时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_connectors"."platform" IS '平台';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_connectors"."tenant_id" IS '所属租户 ID（用于 PostgreSQL RLS 行级隔离）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_connectors"."version" IS '同步单调栅栏版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_identities"."connector_id" IS '企业连接器 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_identities"."department_ids" IS '由当前连接器创建的任职部门';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_identities"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_identities"."status" IS '身份核对状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_identities"."subject_id" IS '应用内稳定标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_identities"."subject_type" IS '外部标识类型';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_identities"."tenant_id" IS '所属租户 ID（用于 PostgreSQL RLS 行级隔离）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_identities"."user_id" IS '绑定账号 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_identities"."verified_at" IS '上次核对时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_sync_runs"."actor_id" IS '发起人账号 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_sync_runs"."connector_id" IS '企业连接器 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_sync_runs"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_sync_runs"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_sync_runs"."report" IS '差异、审批摘要与异常原因，不含原始响应及密钥';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_sync_runs"."state" IS '同步结果';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_sync_runs"."tenant_id" IS '所属租户 ID（用于 PostgreSQL RLS 行级隔离）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."enterprise_sync_runs"."version" IS '本批栅栏版本';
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
COMMENT ON COLUMN "public"."export_jobs"."error_code" IS '脱敏的导出阶段错误码';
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
COMMENT ON COLUMN "public"."idempotency_keys"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."idempotency_keys"."expires_at" IS '幂等记录过期时间（默认 24h TTL）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."idempotency_keys"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."idempotency_keys"."key" IS '客户端传入的幂等键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."idempotency_keys"."lease_token" IS '当前 in_flight 租约令牌（每次抢占生成唯一 UUID，防止过期旧请求盲写覆写新请求）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."idempotency_keys"."request_hash" IS '请求体 SHA-256 指纹';
--> statement-breakpoint
COMMENT ON COLUMN "public"."idempotency_keys"."response_body" IS '缓存的响应体';
--> statement-breakpoint
COMMENT ON COLUMN "public"."idempotency_keys"."response_headers" IS '缓存的响应头';
--> statement-breakpoint
COMMENT ON COLUMN "public"."idempotency_keys"."response_status" IS '缓存的成功 HTTP 状态码';
--> statement-breakpoint
COMMENT ON COLUMN "public"."idempotency_keys"."scope" IS '隔离维度（用户 + 路由）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."idempotency_keys"."status" IS '三态状态（in_flight / succeeded / failed）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."idempotency_keys"."updated_at" IS '最后更新时间（UTC）';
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
COMMENT ON COLUMN "public"."import_jobs"."records_pruned_at" IS '终态明细已裁剪时间，保留当前预检的问题行';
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
COMMENT ON COLUMN "public"."jwks"."alg" IS '签名算法';
--> statement-breakpoint
COMMENT ON COLUMN "public"."jwks"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."jwks"."crv" IS '椭圆曲线名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."jwks"."expires_at" IS '签发密钥失效时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."jwks"."id" IS '签名密钥标识（JWT 的 kid）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."jwks"."private_key" IS '由 JWT 插件加密的私钥';
--> statement-breakpoint
COMMENT ON COLUMN "public"."jwks"."public_key" IS '序列化的公开 JWK';
--> statement-breakpoint
COMMENT ON COLUMN "public"."login_logs"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."login_logs"."department_id" IS '记录登录事件时的所属部门 ID 快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."login_logs"."event_type" IS '登录事件类型';
--> statement-breakpoint
COMMENT ON COLUMN "public"."login_logs"."failure_reason" IS '失败原因说明';
--> statement-breakpoint
COMMENT ON COLUMN "public"."login_logs"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."login_logs"."ip_address" IS '客户端 IP 地址';
--> statement-breakpoint
COMMENT ON COLUMN "public"."login_logs"."status" IS '登录事件成败状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."login_logs"."trace_id" IS '全链路追踪 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."login_logs"."user_agent" IS '客户端 User-Agent';
--> statement-breakpoint
COMMENT ON COLUMN "public"."login_logs"."user_id" IS '关联用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."login_logs"."user_name" IS '用户姓名快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."login_logs"."username" IS '登录账号快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."memory_owners"."bank" IS '远端个人记忆库随机标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."memory_owners"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."memory_owners"."enabled" IS '是否允许保存和召回，暂停不清除历史';
--> statement-breakpoint
COMMENT ON COLUMN "public"."memory_owners"."user_id" IS '偏好所属账号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."memory_owners"."version" IS '本人操作的并发版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."memory_sources"."claim" IS '当前同步操作的认领标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."memory_sources"."cleaned_at" IS '远端确认清除时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."memory_sources"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."memory_sources"."document" IS '本版独立的远端幂等文档键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."memory_sources"."next_attempt" IS '可领取时间，也用于写入租期和定期授权复查';
--> statement-breakpoint
COMMENT ON COLUMN "public"."memory_sources"."preference" IS '限定展示偏好代码，撤销即置空';
--> statement-breakpoint
COMMENT ON COLUMN "public"."memory_sources"."revoked_at" IS '本地失效时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."memory_sources"."synced_at" IS '远端确认写入时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."memory_sources"."user_id" IS '所属账号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."memory_sources"."version" IS '保存时的主体版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notice_reads"."notice_id" IS '公告 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notice_reads"."read_at" IS '首次阅读时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notice_reads"."user_id" IS '已读用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notices"."content" IS '公告正文（支持纯文本或 Markdown）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notices"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notices"."created_by" IS '创建人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notices"."deleted_at" IS '软删除时间（UTC，NULL 表示未删除）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notices"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notices"."is_pinned" IS '是否置顶展示';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notices"."notice_type" IS '公告类型';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notices"."published_at" IS '发布时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notices"."publisher_id" IS '发布人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notices"."revoked_at" IS '撤回时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notices"."status" IS '公告发布状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notices"."target_department_ids" IS '定向可见部门 ID 列表（仅 targetScope=departments 时生效）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notices"."target_role_ids" IS '定向可见角色 ID 列表（仅 targetScope=roles 时生效）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notices"."target_scope" IS '公告受众范围';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notices"."title" IS '公告标题';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notices"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."notices"."updated_by" IS '最后更新人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_access_token"."authorization_code_id" IS '来源授权码摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_access_token"."client_id" IS 'OAuth 客户端公开标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_access_token"."confirmation" IS '持有者证明绑定信息';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_access_token"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_access_token"."expires_at" IS '令牌失效时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_access_token"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_access_token"."reference_id" IS '授权关联标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_access_token"."refresh_id" IS '来源刷新令牌 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_access_token"."requested_user_info_claims" IS '请求的用户信息声明列表';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_access_token"."resources" IS '授权资源标识列表';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_access_token"."revoked" IS '令牌撤销时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_access_token"."scopes" IS '授权范围';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_access_token"."session_id" IS '签发时的登录会话 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_access_token"."token" IS '令牌存储摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_access_token"."user_id" IS '授权员工 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."application_type" IS '应用类型';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."backchannel_logout_session_required" IS '后端登出通知是否需要会话标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."backchannel_logout_uri" IS '后端登出通知地址';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."client_credentials_scopes" IS '客户端凭据授权允许的范围';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."client_discovery_id" IS '客户端发现来源标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."client_id" IS 'OAuth 客户端公开标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."client_secret" IS '机密客户端密钥存储值';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."contacts" IS '客户端联系渠道';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."disabled" IS '是否停用';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."dpop_bound_access_tokens" IS '是否要求访问令牌绑定 DPoP 证明';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."enable_end_session" IS '是否允许发起退出登录';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."grant_types" IS '允许的授权类型';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."icon" IS '图标地址';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."jwks" IS '序列化的客户端公钥集';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."jwks_uri" IS '客户端公钥集地址';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."metadata" IS '客户端扩展元数据';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."name" IS '客户端名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."policy" IS '隐私政策地址';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."post_logout_redirect_uris" IS '允许的退出后回调地址';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."redirect_uris" IS '允许的授权回调地址';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."reference_id" IS '客户端关联标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."require_pkce" IS '是否强制使用 PKCE';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."response_types" IS '允许的响应类型';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."scopes" IS '客户端允许申请的范围';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."skip_consent" IS '是否跳过用户同意';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."software_id" IS '客户端软件标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."software_statement" IS '客户端软件声明';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."software_version" IS '客户端软件版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."subject_type" IS '主体标识类型';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."token_endpoint_auth_method" IS '令牌端点认证方式';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."tos" IS '服务条款地址';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."uri" IS '客户端主页';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client"."user_id" IS '客户端所有者 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client_resource"."client_id" IS 'OAuth 客户端公开标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client_resource"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client_resource"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client_resource"."metadata" IS '关联扩展元数据';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_client_resource"."resource_id" IS '资源标识地址';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_consent"."client_id" IS 'OAuth 客户端公开标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_consent"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_consent"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_consent"."reference_id" IS '授权关联标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_consent"."requested_user_info_claims" IS '请求的用户信息声明列表';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_consent"."resources" IS '授权资源标识列表';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_consent"."scopes" IS '授权范围';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_consent"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_consent"."user_id" IS '授权员工 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."auth_time" IS '原始认证时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."authorization_code_id" IS '来源授权码摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."client_id" IS 'OAuth 客户端公开标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."confirmation" IS '持有者证明绑定信息';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."expires_at" IS '令牌失效时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."reference_id" IS '授权关联标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."requested_user_info_claims" IS '请求的用户信息声明列表';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."resources" IS '授权资源标识列表';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."revoked" IS '令牌撤销时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."rotated_at" IS '令牌轮换时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."rotation_replay_expires_at" IS '轮换重试响应失效时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."rotation_replay_response" IS '轮换重试响应';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."scopes" IS '授权范围';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."session_id" IS '签发时的登录会话 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."token" IS '令牌存储摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_refresh_token"."user_id" IS '授权员工 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_resource"."access_token_ttl" IS '访问令牌有效秒数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_resource"."allowed_scopes" IS '此资源允许的范围';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_resource"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_resource"."custom_claims" IS '资源自定义声明';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_resource"."disabled" IS '是否停用资源';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_resource"."dpop_bound_access_tokens_required" IS '是否要求访问令牌绑定 DPoP 证明';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_resource"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_resource"."identifier" IS '资源标识地址，对应令牌受众';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_resource"."metadata" IS '资源扩展元数据';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_resource"."name" IS '资源名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_resource"."policy_version" IS '资源策略版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_resource"."refresh_token_ttl" IS '刷新令牌有效秒数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_resource"."signing_algorithm" IS '指定签名算法';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_resource"."signing_key_id" IS '指定签名密钥标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."oauth_resource"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."outbox_events"."attempts" IS '领取次数，同时用作本次投递的回写版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."outbox_events"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."outbox_events"."dedupe_key" IS '同一工作流待投递期间使用的去重键；NULL 表示逐条投递';
--> statement-breakpoint
COMMENT ON COLUMN "public"."outbox_events"."delivered_at" IS '引擎确认接单时间，空值表示待投递';
--> statement-breakpoint
COMMENT ON COLUMN "public"."outbox_events"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."outbox_events"."input" IS '投递给工作流的输入参数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."outbox_events"."last_error" IS '最近一次投递失败的安全摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."outbox_events"."next_attempt_at" IS '下次可领取时间，领取期间为租约到期时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."outbox_events"."subject_id" IS '关联业务对象的主键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."outbox_events"."task_name" IS '已注册的目标工作流名';
--> statement-breakpoint
COMMENT ON COLUMN "public"."outbox_events"."trace_id" IS '原请求的追踪标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."params"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."params"."created_by" IS '创建人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."params"."description" IS '参数说明';
--> statement-breakpoint
COMMENT ON COLUMN "public"."params"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."params"."is_public" IS '是否对前台公开暴露';
--> statement-breakpoint
COMMENT ON COLUMN "public"."params"."is_readonly" IS '是否为系统只读参数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."params"."key" IS '参数唯一键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."params"."name" IS '参数中文名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."params"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."params"."updated_by" IS '最后更新人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."params"."value" IS '参数序列化字符串值（最多 10000 字符）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."params"."value_type" IS '参数声明类型';
--> statement-breakpoint
COMMENT ON COLUMN "public"."passkey"."aaguid" IS '认证器型号标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."passkey"."backed_up" IS '凭证是否已备份';
--> statement-breakpoint
COMMENT ON COLUMN "public"."passkey"."counter" IS '认证器签名计数器';
--> statement-breakpoint
COMMENT ON COLUMN "public"."passkey"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."passkey"."credential_id" IS '认证器生成的凭证 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."passkey"."device_type" IS '凭证设备类型';
--> statement-breakpoint
COMMENT ON COLUMN "public"."passkey"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."passkey"."name" IS '通行密钥名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."passkey"."public_key" IS 'WebAuthn 凭证公钥';
--> statement-breakpoint
COMMENT ON COLUMN "public"."passkey"."transports" IS '认证器支持的传输方式';
--> statement-breakpoint
COMMENT ON COLUMN "public"."passkey"."user_id" IS '关联用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."actor_id" IS '发起人';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."audit_ids" IS '同事务业务审计编号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."authority_hash" IS '发起时任职与授权范围摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."call_id" IS '首次调用关联编号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."change" IS '规范化请求';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."client" IS '客户端标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."created_at" IS '受理时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."decided_at" IS '决定时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."decided_by" IS '最终决定人';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."delegation" IS '外部委托复核信息，不含令牌';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."department_id" IS '发起时主部门快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."diff" IS '冻结的完整差异及目标前置条件';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."digest" IS '绑定来源、差异及期限的摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."expires_at" IS '决定截止时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."id" IS '稳定业务操作编号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."result" IS '原子写入的业务回执';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."retry_key" IS '主体、入口、客户端、能力与稳定请求键的可逆元组';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."reviewer_id" IS '指定的独立审批人';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."revision" IS '能力和风险规则版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."source" IS '发起入口';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."state" IS '等待、决定或失效状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."submitted_at" IS '本人提交审批时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."proposals"."version" IS '状态版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."checksum_sha256" IS '文件 SHA-256 校验摘要';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."created_by" IS '创建人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."deleted_at" IS '软删除时间（UTC，NULL 表示未删除）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."department_id" IS '创建资源时的归属部门 ID 快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."etag" IS '对象存储返回的 ETag';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."extra" IS '所属模块写入的文件扩展属性，仅保存描述性元数据';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."mime_type" IS '文件 MIME 类型';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."object_key" IS '服务端随机生成的对象存储 Key';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."original_name" IS '原始展示文件名';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."owner_id" IS '上传人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."purpose" IS '文件的内置用途或模块用途（模块名.用途名）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."size_bytes" IS '文件大小（字节）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."status" IS '上传确认状态（pending / uploaded）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."updated_by" IS '最后更新人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."version_id" IS '对象存储不可变版本标识（S3 VersionId）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."resources"."visibility" IS '访问可见性（private / public）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."rls_opt_in_records"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."rls_opt_in_records"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."rls_opt_in_records"."label" IS '测试记录标签';
--> statement-breakpoint
COMMENT ON COLUMN "public"."rls_opt_in_records"."tenant_id" IS '所属租户 ID（用于 PostgreSQL RLS 行级隔离）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."role_departments"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."role_departments"."department_id" IS '关联部门 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."role_departments"."role_id" IS '角色 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."roles"."code" IS '角色唯一编码';
--> statement-breakpoint
COMMENT ON COLUMN "public"."roles"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."roles"."created_by" IS '创建人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."roles"."data_scope" IS '角色配置的行级数据权限范围，未安装部门模块时仅可设置 SELF_ONLY 或 ALL，已有部门范围按仅本人执行';
--> statement-breakpoint
COMMENT ON COLUMN "public"."roles"."deleted_at" IS '软删除时间（UTC，NULL 表示未删除）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."roles"."description" IS '角色说明';
--> statement-breakpoint
COMMENT ON COLUMN "public"."roles"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."roles"."is_system" IS '是否为系统内置角色（禁止删除，且锁定权限/数据范围/启停状态，仅允许修改名称与说明）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."roles"."name" IS '角色名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."roles"."permissions" IS '授权的 Cedar 权限动作键数组';
--> statement-breakpoint
COMMENT ON COLUMN "public"."roles"."scope_overrides" IS '逐权限点覆盖角色默认范围，未覆盖的权限点继承默认范围';
--> statement-breakpoint
COMMENT ON COLUMN "public"."roles"."status" IS '启停状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."roles"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."roles"."updated_by" IS '最后更新人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."session"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."session"."device_bound" IS '是否已绑定设备';
--> statement-breakpoint
COMMENT ON COLUMN "public"."session"."expires_at" IS '会话及设备绑定的失效时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."session"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."session"."ip_address" IS '登录来源 IP 地址';
--> statement-breakpoint
COMMENT ON COLUMN "public"."session"."last_active_at" IS '最近一次用户主动交互时间，为空时按会话签发时间计算闲置期限';
--> statement-breakpoint
COMMENT ON COLUMN "public"."session"."public_key" IS '已绑定设备的验证公钥';
--> statement-breakpoint
COMMENT ON COLUMN "public"."session"."refresh_slot" IS '最近一次设备证明刷新时间片';
--> statement-breakpoint
COMMENT ON COLUMN "public"."session"."token" IS '登录会话令牌';
--> statement-breakpoint
COMMENT ON COLUMN "public"."session"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."session"."user_agent" IS '登录客户端标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."session"."user_id" IS '关联用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_entries"."expires_at" IS '读取截止时间，空值表示持久版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_entries"."key" IS '带用途和作用域的唯一键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_entries"."value" IS '序列化状态或十进制计数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_events"."channel" IS '广播频道';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_events"."expires_at" IS '补读截止时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_events"."id" IS '广播编号，也是数据库通知的唯一载荷';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_events"."message" IS '序列化事件';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_leases"."expires_at" IS '续租截止时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_leases"."owner" IS '本次获取的唯一持有凭证';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_leases"."resource" IS '独占资源标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_sessions"."expires_at" IS '会话与绑定的共同截止时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_sessions"."id" IS '会话编号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_sessions"."payload" IS '认证会话与用户快照';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_sessions"."public_key" IS '绑定设备公钥';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_sessions"."refresh_slot" IS '最近使用的设备刷新时间片';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_sessions"."token" IS '登录令牌';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_sessions"."user_id" IS '认证用户编号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_usage"."expires_at" IS '占用失效或结算留存截止时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_usage"."key" IS '请求或步骤幂等键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_usage"."kind" IS '并发、限频、预留或结算';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_usage"."subject" IS '流通道或自然日配额主体';
--> statement-breakpoint
COMMENT ON COLUMN "public"."state_usage"."units" IS '占用数量或实际用量';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_delete_queue"."attempts" IS '累计删除重试次数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_delete_queue"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_delete_queue"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_delete_queue"."last_error" IS '最近一次删除失败的脱敏错误说明';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_delete_queue"."next_retry_at" IS '下一次允许重试删除的时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_delete_queue"."object_key" IS '待删除的 S3 对象存储键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_delete_queue"."reason" IS '入队回收原因标识（如 resource_deleted / import_source_cleanup / orphan_pending）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_delete_queue"."resource_id" IS '关联的文件资源 ID（不设外键，允许资源行先行物理删除）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_delete_queue"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_multipart_uploads"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_multipart_uploads"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_multipart_uploads"."next_retry_at" IS '允许尝试中止上传的时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_multipart_uploads"."object_key" IS '受控暂存对象键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."storage_multipart_uploads"."upload_id" IS '对象存储返回的分段上传标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."two_factor"."backup_codes" IS '一次性备用恢复码集合';
--> statement-breakpoint
COMMENT ON COLUMN "public"."two_factor"."failed_verification_count" IS '连续校验失败次数（用于锁定阈值判断）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."two_factor"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."two_factor"."locked_until" IS '两步验证锁定到期时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."two_factor"."secret" IS 'TOTP 共享密钥';
--> statement-breakpoint
COMMENT ON COLUMN "public"."two_factor"."user_id" IS '关联用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."two_factor"."verified" IS '当前两步验证是否已激活';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user"."deleted_at" IS '软删除时间（UTC，NULL 表示未删除）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user"."deleted_by" IS '执行软删除的操作人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user"."display_username" IS '用户名展示值（保留原始大小写）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user"."email" IS '联系邮箱（选填）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user"."email_verified" IS '邮箱是否已验证';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user"."enterprise_managed" IS '是否为企业同步创建的无密码托管账号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user"."image" IS '头像地址';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user"."is_super_admin" IS '是否为超级管理员';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user"."must_change_password" IS '是否要求下次登录强制修改密码';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user"."name" IS '用户显示名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user"."session_epoch" IS '登录会话代次，撤销用户会话时递增，防止旧凭据校验结果迟到写入';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user"."status" IS '账号启停状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user"."two_factor_enabled" IS '是否已开启两步验证（2FA）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user"."username" IS '登录用户名（全局唯一，必填）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_departments"."department_id" IS '任职部门 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_departments"."is_primary" IS '是否为主部门，每人最多一个';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_departments"."user_id" IS '用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_notifications"."action_url" IS '关联前端跳转路由路径';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_notifications"."category" IS '站内信业务分类';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_notifications"."content" IS '站内信正文内容';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_notifications"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_notifications"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_notifications"."meta" IS '业务扩展元数据';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_notifications"."read_at" IS '已读时间（UTC，NULL 表示未读）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_notifications"."recipient_id" IS '接收人用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_notifications"."title" IS '站内信标题';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_roles"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_roles"."department_id" IS '适用任职部门 ID，账号级授权为空';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_roles"."expires_at" IS '外部授权最晚有效时间，手动授权为空';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_roles"."id" IS '授权 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_roles"."role_id" IS '角色 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_roles"."source" IS '授权来源，手动授权为 manual';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_roles"."source_id" IS '来源记录标识，手动授权为 manual';
--> statement-breakpoint
COMMENT ON COLUMN "public"."user_roles"."user_id" IS '用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."verification"."created_at" IS '创建时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."verification"."expires_at" IS '过期时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."verification"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."verification"."identifier" IS '验证目标标识（邮箱/手机号等）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."verification"."updated_at" IS '最后更新时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."verification"."value" IS '验证码或令牌密文';
--> statement-breakpoint
COMMENT ON COLUMN "public"."webhook_event_dedups"."event_id" IS '服务商侧全局事件 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."webhook_event_dedups"."merchant_account" IS '商户账号标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."webhook_event_dedups"."provider" IS '回调渠道标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."webhook_event_dedups"."received_at" IS '首次验签落库时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."webhook_events"."attempts" IS '累计投递/重试次数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."webhook_events"."event_id" IS '服务商侧全局事件 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."webhook_events"."failure_retryable" IS '本次失败是否允许自动重试，仅失败状态下的明确许可生效';
--> statement-breakpoint
COMMENT ON COLUMN "public"."webhook_events"."id" IS '主键（PostgreSQL 18 原生 UUIDv7）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."webhook_events"."last_error" IS '最近一次消费失败原因';
--> statement-breakpoint
COMMENT ON COLUMN "public"."webhook_events"."merchant_account" IS '商户账号标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."webhook_events"."payload" IS '验签通过后的原始事件载荷';
--> statement-breakpoint
COMMENT ON COLUMN "public"."webhook_events"."processed_at" IS '最终消费完成时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."webhook_events"."processing_started_at" IS '最近一次抢占开始消费时间（UTC，用于僵尸任务超时判定）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."webhook_events"."provider" IS '回调渠道标识（与 /webhooks/:provider 路径段一致）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."webhook_events"."received_at" IS '首次验签落库时间（UTC）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."webhook_events"."status" IS '消费处理状态';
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
