CREATE TABLE "work_notify_settings" (
	"org_id" integer PRIMARY KEY NOT NULL,
	"admin_chat_id" text,
	"admin_chat_title" text,
	"admin_linked_at" timestamp with time zone,
	"admin_link_code" text,
	"admin_link_code_expires_at" timestamp with time zone,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "work_teams" ADD COLUMN "telegram_chat_id" text;--> statement-breakpoint
ALTER TABLE "work_teams" ADD COLUMN "telegram_chat_title" text;--> statement-breakpoint
ALTER TABLE "work_teams" ADD COLUMN "telegram_linked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "work_teams" ADD COLUMN "telegram_link_code" text;--> statement-breakpoint
ALTER TABLE "work_teams" ADD COLUMN "telegram_link_code_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "work_notify_settings" ADD CONSTRAINT "work_notify_settings_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_work_notify_admin_link_code" ON "work_notify_settings" USING btree ("admin_link_code");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_work_teams_telegram_link_code" ON "work_teams" USING btree ("telegram_link_code");