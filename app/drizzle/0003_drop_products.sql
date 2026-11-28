DROP TABLE "products" CASCADE;--> statement-breakpoint
-- Written by hand under the generated line: the trigger went with the table, but the function
-- it ran (drizzle/0001_row_security.sql) belongs to no table and would be left behind.
DROP FUNCTION products_lifecycle();
