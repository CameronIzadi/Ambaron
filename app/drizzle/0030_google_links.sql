CREATE TABLE "google_links" (
	"customer_id" uuid PRIMARY KEY NOT NULL,
	"sub" text NOT NULL,
	"email" text NOT NULL,
	"email_authoritative" boolean NOT NULL,
	"asked_at" timestamp with time zone NOT NULL,
	"allowed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "signups" ADD COLUMN "google_sub" text;--> statement-breakpoint
ALTER TABLE "signups" ADD COLUMN "google_authoritative" boolean;--> statement-breakpoint
ALTER TABLE "google_links" ADD CONSTRAINT "google_links_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "google_links_sub" ON "google_links" USING btree ("sub");