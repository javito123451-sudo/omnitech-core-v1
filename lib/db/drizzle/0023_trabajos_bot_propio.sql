ALTER TABLE "work_notify_settings" ADD COLUMN "bot_token_enc" text;--> statement-breakpoint
ALTER TABLE "work_notify_settings" ADD COLUMN "bot_username" text;--> statement-breakpoint
ALTER TABLE "work_notify_settings" ADD COLUMN "bot_webhook_secret" text;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_work_notify_bot_webhook_secret" ON "work_notify_settings" USING btree ("bot_webhook_secret");