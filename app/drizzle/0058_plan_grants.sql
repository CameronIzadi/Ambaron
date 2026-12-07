CREATE TABLE "pass_credits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"pass_id" uuid NOT NULL,
	"granted_at" timestamp with time zone NOT NULL,
	"lapses_at" timestamp with time zone NOT NULL,
	"redeem_started_at" timestamp with time zone,
	"redeemed_at" timestamp with time zone,
	"redeemed_as" text,
	"provider_ref" text,
	"reminded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "plan_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"plan" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"source_pass_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pass_credits" ADD CONSTRAINT "pass_credits_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pass_credits" ADD CONSTRAINT "pass_credits_pass_id_passes_id_fk" FOREIGN KEY ("pass_id") REFERENCES "public"."passes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_grants" ADD CONSTRAINT "plan_grants_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_grants" ADD CONSTRAINT "plan_grants_source_pass_id_passes_id_fk" FOREIGN KEY ("source_pass_id") REFERENCES "public"."passes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pass_credits_pass" ON "pass_credits" USING btree ("pass_id");--> statement-breakpoint
CREATE INDEX "pass_credits_customer_lapses" ON "pass_credits" USING btree ("customer_id","lapses_at");--> statement-breakpoint
CREATE UNIQUE INDEX "plan_grants_source_pass" ON "plan_grants" USING btree ("source_pass_id");--> statement-breakpoint
CREATE INDEX "plan_grants_customer_ends" ON "plan_grants" USING btree ("customer_id","ends_at");