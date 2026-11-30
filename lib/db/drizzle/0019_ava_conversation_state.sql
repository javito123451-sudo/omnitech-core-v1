CREATE TABLE "ava_conversation_state" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" integer NOT NULL,
	"channel" text NOT NULL,
	"external_id" text NOT NULL,
	"mode" text DEFAULT 'commercial' NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ava_conversation_state" ADD CONSTRAINT "ava_conversation_state_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ava_conversation_state_org_channel_external_uq" ON "ava_conversation_state" USING btree ("org_id","channel","external_id");