CREATE TYPE "ai_approval_status" AS ENUM('not_required', 'pending', 'approved', 'rejected', 'expired');--> statement-breakpoint
CREATE TYPE "ai_conversation_status" AS ENUM('active', 'archived');--> statement-breakpoint
CREATE TYPE "ai_message_finish_reason" AS ENUM('stop', 'tool_calls', 'length', 'content_filter', 'aborted', 'error');--> statement-breakpoint
CREATE TYPE "ai_message_role" AS ENUM('user', 'assistant', 'system');--> statement-breakpoint
CREATE TYPE "ai_tool_execution_status" AS ENUM('pending', 'running', 'succeeded', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "ai_tool_risk_tier" AS ENUM('read', 'client', 'write');--> statement-breakpoint
CREATE TABLE "ai_conversations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"user_id" uuid NOT NULL,
	"department_id" uuid,
	"title" text NOT NULL,
	"status" "ai_conversation_status" DEFAULT 'active'::"ai_conversation_status" NOT NULL,
	"model_id" text NOT NULL,
	"egress_policy_id" text NOT NULL,
	"entry_route" text,
	"message_count" integer DEFAULT 0 NOT NULL,
	"total_input_tokens" integer DEFAULT 0 NOT NULL,
	"total_output_tokens" integer DEFAULT 0 NOT NULL,
	"last_message_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_conversations_message_count_non_negative" CHECK ("message_count" >= 0),
	CONSTRAINT "ai_conversations_input_tokens_non_negative" CHECK ("total_input_tokens" >= 0),
	CONSTRAINT "ai_conversations_output_tokens_non_negative" CHECK ("total_output_tokens" >= 0)
);
--> statement-breakpoint
CREATE TABLE "ai_messages" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"conversation_id" uuid NOT NULL,
	"department_id" uuid,
	"sequence" integer NOT NULL,
	"role" "ai_message_role" NOT NULL,
	"parts" jsonb NOT NULL,
	"source_execution_ids" uuid[],
	"search_text" text DEFAULT '' NOT NULL,
	"page_context" jsonb,
	"model_id" text,
	"finish_reason" "ai_message_finish_reason",
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"latency_ms" integer,
	"trace_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_messages_conversation_sequence_uq" UNIQUE("conversation_id","sequence"),
	CONSTRAINT "ai_messages_sequence_positive" CHECK ("sequence" >= 1),
	CONSTRAINT "ai_messages_input_tokens_non_negative" CHECK ("input_tokens" >= 0),
	CONSTRAINT "ai_messages_output_tokens_non_negative" CHECK ("output_tokens" >= 0),
	CONSTRAINT "ai_messages_latency_ms_non_negative" CHECK ("latency_ms" >= 0)
);
--> statement-breakpoint
CREATE TABLE "ai_tool_execution_audit_logs" (
	"execution_id" uuid,
	"audit_log_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_tool_execution_audit_logs_pkey" PRIMARY KEY("execution_id","audit_log_id")
);
--> statement-breakpoint
CREATE TABLE "ai_tool_executions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"conversation_id" uuid NOT NULL,
	"message_id" uuid,
	"tool_call_id" text NOT NULL,
	"actor_id" uuid NOT NULL,
	"department_id" uuid,
	"tool_name" text NOT NULL,
	"risk_tier" "ai_tool_risk_tier" NOT NULL,
	"required_permission" text NOT NULL,
	"args_json" jsonb NOT NULL,
	"approval_status" "ai_approval_status" NOT NULL,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"execution_status" "ai_tool_execution_status" NOT NULL,
	"result_summary" jsonb,
	"scope_snapshot" jsonb,
	"snapshot_json" jsonb,
	"proposal_json" jsonb,
	"error_code" text,
	"error_message" text,
	"duration_ms" integer,
	"trace_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_tool_executions_conversation_tool_call_uq" UNIQUE("conversation_id","tool_call_id"),
	CONSTRAINT "ai_tool_executions_duration_ms_non_negative" CHECK ("duration_ms" >= 0)
);
--> statement-breakpoint
CREATE INDEX "ai_conversations_user_active_idx" ON "ai_conversations" ("user_id","last_message_at" DESC NULLS LAST) WHERE "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "ai_conversations_dept_created_idx" ON "ai_conversations" ("department_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_conversations_created_at_idx" ON "ai_conversations" ("created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_messages_trace_id_idx" ON "ai_messages" ("trace_id");--> statement-breakpoint
CREATE INDEX "ai_messages_dept_created_idx" ON "ai_messages" ("department_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_tool_exec_audit_logs_audit_id_idx" ON "ai_tool_execution_audit_logs" ("audit_log_id");--> statement-breakpoint
CREATE INDEX "ai_tool_executions_pending_idx" ON "ai_tool_executions" ("actor_id","approval_status","expires_at") WHERE "approval_status" = 'pending';--> statement-breakpoint
CREATE INDEX "ai_tool_executions_dept_created_idx" ON "ai_tool_executions" ("department_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_tool_executions_tool_created_idx" ON "ai_tool_executions" ("tool_name","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_tool_executions_message_id_idx" ON "ai_tool_executions" ("message_id");--> statement-breakpoint
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_conversation_id_ai_conversations_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "ai_conversations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ai_tool_execution_audit_logs" ADD CONSTRAINT "ai_tool_execution_audit_logs_yK6aiplNYs9T_fkey" FOREIGN KEY ("execution_id") REFERENCES "ai_tool_executions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_tool_execution_audit_logs" ADD CONSTRAINT "ai_tool_execution_audit_logs_audit_log_id_audit_logs_id_fkey" FOREIGN KEY ("audit_log_id") REFERENCES "audit_logs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_tool_executions" ADD CONSTRAINT "ai_tool_executions_conversation_id_ai_conversations_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "ai_conversations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_tool_executions" ADD CONSTRAINT "ai_tool_executions_message_id_ai_messages_id_fkey" FOREIGN KEY ("message_id") REFERENCES "ai_messages"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ai_tool_executions" ADD CONSTRAINT "ai_tool_executions_actor_id_user_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "ai_tool_executions" ADD CONSTRAINT "ai_tool_executions_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ai_tool_executions" ADD CONSTRAINT "ai_tool_executions_approved_by_user_id_fkey" FOREIGN KEY ("approved_by") REFERENCES "user"("id") ON DELETE SET NULL;