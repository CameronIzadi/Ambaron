-- Every account on the website has a customer from the moment it is made (docs/account.md, "Every
-- account has a customer"): "Continue with Google" and a mailed code make the account and its
-- customer in one owner transaction, so a free account can keep a search, a car and a way to delete
-- them with no phone at all. So customer_id is no longer null until a phone is tied, and
-- connected_at no longer goes with it: connected_at is when a phone was tied to the account's
-- customer (the phone's YES, src/account/google-connect.ts), or when the account was tied to a buyer
-- who had a phone already (Connect Google, the account page's Verify). It is null while the
-- account's customer has no phone. A row made before this migration may still have no customer,
-- and then has no connected_at either.
ALTER TABLE google_accounts DROP CONSTRAINT google_accounts_connected_check;
--> statement-breakpoint
ALTER TABLE google_accounts ADD CONSTRAINT google_accounts_connected_check
  CHECK (connected_at IS NULL OR customer_id IS NOT NULL);
