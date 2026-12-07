CREATE TABLE "user_departments" (
	"user_id" uuid PRIMARY KEY,
	"department_id" uuid NOT NULL
);
--> statement-breakpoint
-- 历史范围快照应在部门删除后保留原值。
-- squawk-ignore ban-drop-constraint
ALTER TABLE "ai_conversations" DROP CONSTRAINT "ai_conversations_department_id_departments_id_fkey";--> statement-breakpoint
-- 历史范围快照应在部门删除后保留原值。
-- squawk-ignore ban-drop-constraint
ALTER TABLE "ai_messages" DROP CONSTRAINT "ai_messages_department_id_departments_id_fkey";--> statement-breakpoint
-- 历史范围快照应在部门删除后保留原值。
-- squawk-ignore ban-drop-constraint
ALTER TABLE "ai_tool_executions" DROP CONSTRAINT "ai_tool_executions_department_id_departments_id_fkey";--> statement-breakpoint
-- 用户当前归属的外键转至关联表。
-- squawk-ignore ban-drop-constraint
ALTER TABLE "user" DROP CONSTRAINT "user_department_id_departments_id_fkey";--> statement-breakpoint
-- 历史范围快照应在部门删除后保留原值。
-- squawk-ignore ban-drop-constraint
ALTER TABLE "audit_logs" DROP CONSTRAINT "audit_logs_department_id_departments_id_fkey";--> statement-breakpoint
-- 历史范围快照应在部门删除后保留原值。
-- squawk-ignore ban-drop-constraint
ALTER TABLE "export_jobs" DROP CONSTRAINT "export_jobs_department_id_departments_id_fkey";--> statement-breakpoint
-- 历史范围快照应在部门删除后保留原值。
-- squawk-ignore ban-drop-constraint
ALTER TABLE "import_jobs" DROP CONSTRAINT "import_jobs_department_id_departments_id_fkey";--> statement-breakpoint
-- 历史范围快照应在部门删除后保留原值。
-- squawk-ignore ban-drop-constraint
ALTER TABLE "login_logs" DROP CONSTRAINT "login_logs_department_id_departments_id_fkey";--> statement-breakpoint
-- 历史范围快照应在部门删除后保留原值。
-- squawk-ignore ban-drop-constraint
ALTER TABLE "resources" DROP CONSTRAINT "resources_department_id_departments_id_fkey";--> statement-breakpoint
CREATE INDEX "user_departments_department_id_idx" ON "user_departments" ("department_id");--> statement-breakpoint
ALTER TABLE "user_departments" ADD CONSTRAINT "user_departments_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_departments" ADD CONSTRAINT "user_departments_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT;
--> statement-breakpoint
INSERT INTO "user_departments" ("user_id", "department_id")
SELECT "id", "department_id" FROM "user" WHERE "department_id" IS NOT NULL;
--> statement-breakpoint
-- 旧归属已在持有用户表锁的同一事务中完整回填，新关联表接管索引与外键。
-- squawk-ignore ban-drop-column
ALTER TABLE "user" DROP COLUMN "department_id";
