CREATE TABLE "household_cars" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"vin" text,
	"model_year" integer NOT NULL,
	"make" text NOT NULL,
	"model" text NOT NULL,
	"trim" text,
	"body_class" text,
	"fuel" text,
	"entered" text NOT NULL,
	"decode_codes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decoded_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "household_cars" ADD CONSTRAINT "household_cars_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "household_cars_customer_vin" ON "household_cars" USING btree ("customer_id","vin") WHERE "household_cars"."vin" is not null;--> statement-breakpoint
CREATE INDEX "household_cars_customer" ON "household_cars" USING btree ("customer_id","created_at");