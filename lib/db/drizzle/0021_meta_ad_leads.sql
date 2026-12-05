CREATE TABLE "meta_ad_leads" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" integer NOT NULL,
	"client_id" integer,
	"leadgen_id" text NOT NULL,
	"page_id" text NOT NULL,
	"form_id" text,
	"ad_id" text,
	"ad_name" text,
	"adset_id" text,
	"campaign_id" text,
	"campaign_name" text,
	"full_name" text,
	"phone" text,
	"email" text,
	"answers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"whatsapp_consent" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"whatsapp_status" text DEFAULT 'not_requested' NOT NULL,
	"error_message" text,
	"lead_created_at" timestamp,
	"received_at" timestamp DEFAULT now() NOT NULL,
	"first_contact_at" timestamp,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "meta_ad_leads" ADD CONSTRAINT "meta_ad_leads_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meta_ad_leads" ADD CONSTRAINT "meta_ad_leads_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "meta_ad_leads_leadgen_id_uq" ON "meta_ad_leads" USING btree ("leadgen_id");--> statement-breakpoint
CREATE INDEX "meta_ad_leads_org_id_idx" ON "meta_ad_leads" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "meta_ad_leads_client_id_idx" ON "meta_ad_leads" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "meta_ad_leads_org_received_idx" ON "meta_ad_leads" USING btree ("org_id","received_at");