ALTER TABLE "vehicle_alert_prefs" ADD COLUMN "cover_chosen_at" timestamp with time zone;--> statement-breakpoint
-- Hand-written: the owner chooses the covered vehicles on the Vehicles view, in their own scope,
-- and the time of that choice is kept on their own row here, since a choice's rows in
-- covered_cars go with a removed vehicle (src/owner-agent/coverage.ts). The run role may add the
-- row already; it may now set this one column too, as it may set covered_cars' rows.
GRANT UPDATE (cover_chosen_at) ON vehicle_alert_prefs TO ambaron_app;
