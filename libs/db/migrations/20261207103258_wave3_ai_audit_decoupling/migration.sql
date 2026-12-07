-- 改为不可变 execution_id 快照以保留 AI 会话清理后的审计归档追溯，移除该侧级联外键
-- squawk-ignore ban-drop-constraint
ALTER TABLE "ai_tool_execution_audit_logs" DROP CONSTRAINT "ai_tool_execution_audit_logs_yK6aiplNYs9T_fkey";--> statement-breakpoint
-- 全新模板无历史存量库，移除已废弃的内联 page_context 列
-- squawk-ignore ban-drop-column
ALTER TABLE "ai_messages" DROP COLUMN "page_context";--> statement-breakpoint
-- 全新模板无历史存量库，移除 audit_logs 对 AI 的反向列（改由 ai_tool_execution_audit_logs 单向指向并经 auditRetention 归档）
-- squawk-ignore ban-drop-column
ALTER TABLE "audit_logs" DROP COLUMN "ai_execution_ids";
