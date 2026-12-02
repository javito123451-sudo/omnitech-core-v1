CREATE TABLE IF NOT EXISTS "backup_jobs" (
	"id" serial PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"status" text NOT NULL,
	"org_id" integer,
	"file_path" text,
	"file_name" text,
	"size_bytes" bigint,
	"checksum" text,
	"row_count" integer,
	"error" text,
	"triggered_by" text,
	"metadata" jsonb,
	"started_at" timestamp DEFAULT now() NOT NULL,
	"completed_at" timestamp,
	"expires_at" timestamp
);
