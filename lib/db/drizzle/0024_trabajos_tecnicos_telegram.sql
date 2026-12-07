CREATE TABLE "work_team_technicians" (
	"team_id" integer NOT NULL,
	"technician_id" integer NOT NULL,
	CONSTRAINT "work_team_technicians_team_id_technician_id_pk" PRIMARY KEY("team_id","technician_id")
);
--> statement-breakpoint
CREATE TABLE "work_technicians" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" integer NOT NULL,
	"name" text NOT NULL,
	"phone" text,
	"telegram_user_id" text,
	"telegram_username" text,
	"telegram_linked_at" timestamp with time zone,
	"link_code" text,
	"link_code_expires_at" timestamp with time zone,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "work_order_activity" ADD COLUMN "actor_technician_id" integer;--> statement-breakpoint
ALTER TABLE "work_order_attachments" ADD COLUMN "uploaded_by_technician_id" integer;--> statement-breakpoint
ALTER TABLE "work_order_checklist_items" ADD COLUMN "done_by_technician_id" integer;--> statement-breakpoint
ALTER TABLE "work_team_technicians" ADD CONSTRAINT "work_team_technicians_team_id_work_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."work_teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_team_technicians" ADD CONSTRAINT "work_team_technicians_technician_id_work_technicians_id_fk" FOREIGN KEY ("technician_id") REFERENCES "public"."work_technicians"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_technicians" ADD CONSTRAINT "work_technicians_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_work_team_technicians_tech" ON "work_team_technicians" USING btree ("technician_id");--> statement-breakpoint
CREATE INDEX "idx_work_technicians_org" ON "work_technicians" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_work_technicians_link_code" ON "work_technicians" USING btree ("link_code");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_work_technicians_org_tg_user" ON "work_technicians" USING btree ("org_id","telegram_user_id");--> statement-breakpoint
ALTER TABLE "work_order_activity" ADD CONSTRAINT "work_order_activity_actor_technician_id_work_technicians_id_fk" FOREIGN KEY ("actor_technician_id") REFERENCES "public"."work_technicians"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_order_attachments" ADD CONSTRAINT "work_order_attachments_uploaded_by_technician_id_work_technicians_id_fk" FOREIGN KEY ("uploaded_by_technician_id") REFERENCES "public"."work_technicians"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_order_checklist_items" ADD CONSTRAINT "work_order_checklist_items_done_by_technician_id_work_technicians_id_fk" FOREIGN KEY ("done_by_technician_id") REFERENCES "public"."work_technicians"("id") ON DELETE set null ON UPDATE no action;