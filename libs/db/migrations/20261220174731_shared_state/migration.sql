CREATE TABLE "state_entries" (
	"key" text PRIMARY KEY,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "state_events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"channel" text NOT NULL,
	"message" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "state_leases" (
	"resource" text PRIMARY KEY,
	"owner" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "state_sessions" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"token" text NOT NULL UNIQUE,
	"payload" text NOT NULL,
	"public_key" text,
	"refresh_slot" bigint DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "state_usage" (
	"key" text PRIMARY KEY,
	"subject" text NOT NULL,
	"kind" text NOT NULL,
	"units" bigint NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "state_entries_expiry_idx" ON "state_entries" ("expires_at");--> statement-breakpoint
CREATE INDEX "state_events_expiry_idx" ON "state_events" ("expires_at");--> statement-breakpoint
CREATE INDEX "state_leases_expiry_idx" ON "state_leases" ("expires_at");--> statement-breakpoint
CREATE INDEX "state_sessions_user_idx" ON "state_sessions" ("user_id","expires_at");--> statement-breakpoint
CREATE INDEX "state_sessions_expiry_idx" ON "state_sessions" ("expires_at");--> statement-breakpoint
CREATE INDEX "state_usage_subject_idx" ON "state_usage" ("subject","kind","expires_at");--> statement-breakpoint
CREATE INDEX "state_usage_expiry_idx" ON "state_usage" ("expires_at");