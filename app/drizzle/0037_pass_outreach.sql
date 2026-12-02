CREATE TABLE "pass_plan_dealers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"pass_id" uuid NOT NULL,
	"dealer_id" uuid NOT NULL,
	"listing_id" uuid,
	"wave" integer NOT NULL,
	"position" integer NOT NULL,
	"state" text DEFAULT 'planned' NOT NULL,
	"reason" text,
	"thread_id" uuid,
	"first_email_action_id" uuid,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "pass_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"pass_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"search_id" uuid,
	"state" text DEFAULT 'waiting' NOT NULL,
	"made_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "dealer_news" ALTER COLUMN "email_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "stock_number" text;--> statement-breakpoint
ALTER TABLE "pass_plan_dealers" ADD CONSTRAINT "pass_plan_dealers_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pass_plan_dealers" ADD CONSTRAINT "pass_plan_dealers_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pass_plans" ADD CONSTRAINT "pass_plans_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pass_plan_dealers_plan_dealer" ON "pass_plan_dealers" USING btree ("plan_id","dealer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pass_plan_dealers_plan_position" ON "pass_plan_dealers" USING btree ("plan_id","position");--> statement-breakpoint
CREATE INDEX "pass_plan_dealers_customer" ON "pass_plan_dealers" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "pass_plan_dealers_pass" ON "pass_plan_dealers" USING btree ("pass_id");--> statement-breakpoint
CREATE INDEX "pass_plan_dealers_thread" ON "pass_plan_dealers" USING btree ("thread_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pass_plans_one_in_force" ON "pass_plans" USING btree ("pass_id") WHERE "pass_plans"."state" in ('waiting', 'released');--> statement-breakpoint
CREATE UNIQUE INDEX "pass_plans_action" ON "pass_plans" USING btree ("action_id");--> statement-breakpoint
CREATE INDEX "pass_plans_customer" ON "pass_plans" USING btree ("customer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_news_second_wave_thread" ON "dealer_news" USING btree ("thread_id") WHERE "dealer_news"."kind" = 'second_wave';