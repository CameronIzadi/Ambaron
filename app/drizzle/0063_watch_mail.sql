-- The free watch by email (docs/alerts.md, "Alerts by email"): a customer's switch for all email
-- but sign-in codes, their last sign of reading their alerts, and a search's switch for its alert
-- email. The kind of action that sends an email to a customer, mail.send, and the rights on these
-- columns are in 0064_watch_mail_rights.sql.
ALTER TABLE "customers" ADD COLUMN "mail_off_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "mail_active_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "mail_off_at" timestamp with time zone;