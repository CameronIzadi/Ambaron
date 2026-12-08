CREATE TABLE "covered_cars" (
	"customer_id" uuid NOT NULL,
	"car_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"chosen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "covered_cars_customer_id_car_id_pk" PRIMARY KEY("customer_id","car_id")
);
--> statement-breakpoint
CREATE TABLE "owner_savings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"search_id" uuid NOT NULL,
	"booked_call_id" uuid NOT NULL,
	"quoted_call_id" uuid NOT NULL,
	"baseline_cents" integer NOT NULL,
	"paid_cents" integer NOT NULL,
	"saved_cents" integer NOT NULL,
	"counted_on" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop_estimates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"search_id" uuid NOT NULL,
	"amount_cents" integer NOT NULL,
	"said_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "shop_call_asks" ADD COLUMN "book_when" text;--> statement-breakpoint
ALTER TABLE "covered_cars" ADD CONSTRAINT "covered_cars_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_savings" ADD CONSTRAINT "owner_savings_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_estimates" ADD CONSTRAINT "shop_estimates_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "covered_cars_position" ON "covered_cars" USING btree ("customer_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "owner_savings_search" ON "owner_savings" USING btree ("customer_id","search_id");--> statement-breakpoint
CREATE INDEX "owner_savings_counted" ON "owner_savings" USING btree ("customer_id","counted_on");--> statement-breakpoint
CREATE UNIQUE INDEX "shop_estimates_key" ON "shop_estimates" USING btree ("customer_id","said_key");--> statement-breakpoint
CREATE INDEX "shop_estimates_search" ON "shop_estimates" USING btree ("customer_id","search_id","created_at");