CREATE TABLE "vehicle_alert_prefs" (
	"customer_id" uuid PRIMARY KEY NOT NULL,
	"postal_code" text,
	"postal_set_at" timestamp with time zone,
	"mail_off_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "vehicle_recall_campaigns" (
	"car_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"campaign" text NOT NULL,
	"reported_on" date,
	"park_warning" boolean NOT NULL,
	"found_first" boolean NOT NULL,
	"news" text NOT NULL,
	"seen_at" timestamp with time zone NOT NULL,
	"told_at" timestamp with time zone,
	CONSTRAINT "vehicle_recall_campaigns_car_id_campaign_pk" PRIMARY KEY("car_id","campaign")
);
--> statement-breakpoint
CREATE TABLE "vehicle_renewals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"car_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"due_on" date NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	"set_key" text,
	"told_days" integer,
	"told_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "vehicle_watch" (
	"car_id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"recalls_checked_at" timestamp with time zone,
	"recalls_matched" boolean,
	"recalls_listed" integer,
	"value_checked_at" timestamp with time zone,
	"value_median" integer,
	"value_count" integer,
	"value_postal" text,
	"value_radius" integer,
	"value_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vehicle_alert_prefs" ADD CONSTRAINT "vehicle_alert_prefs_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_recall_campaigns" ADD CONSTRAINT "vehicle_recall_campaigns_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_renewals" ADD CONSTRAINT "vehicle_renewals_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_watch" ADD CONSTRAINT "vehicle_watch_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "vehicle_recall_campaigns_pending" ON "vehicle_recall_campaigns" USING btree ("customer_id") WHERE "vehicle_recall_campaigns"."news" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "vehicle_renewals_car_kind" ON "vehicle_renewals" USING btree ("car_id","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "vehicle_renewals_customer_set_key" ON "vehicle_renewals" USING btree ("customer_id","set_key") WHERE "vehicle_renewals"."set_key" is not null;--> statement-breakpoint
CREATE INDEX "vehicle_renewals_due" ON "vehicle_renewals" USING btree ("due_on");