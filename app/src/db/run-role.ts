/**
 * Prepares and checks the run role, ambaron_app, before Drizzle applies any migration.
 * `Database.migrate()` runs it first, on both drivers, every time.
 *
 * Why it exists: on PostgreSQL 16 or later, a user that is not a superuser and makes a role
 * with CREATEROLE is given that role back with ADMIN but without SET or INHERIT. The block at
 * the top of drizzle/0001_row_security.sql finds that membership, skips its own GRANT, and
 * then fails its test of entering the role. Every hosted Postgres hands the database owner
 * CREATEROLE and not superuser, so the migrations could not run there. The tests did not
 * catch it because they migrate as PGlite's superuser. A committed migration is never
 * edited, and a later one cannot help, because Drizzle applies every pending migration in
 * one transaction and 0001 would fail first. So this step makes, before 0001 runs, a
 * membership that 0001's check finds and that can SET the role.
 *
 * It changes nothing when everything is in order already, so a second run is a no-op that
 * draws no notice from the server. Because it runs at every migration, which is every
 * deploy, the role's rights and memberships are checked again each time, not only on the
 * day 0001 first ran: a role given BYPASSRLS or put in another role later stops the deploy.
 *
 * The message for a role with too many rights is the same, word for word, as the one 0001
 * raises, so that both say one thing.
 */
export const PREPARE_RUN_ROLE = `
DO $$
DECLARE
  existing record;
BEGIN
  -- WITH SET below does not exist before 16, and nothing older is tested.
  IF current_setting('server_version_num')::int < 160000 THEN
    RAISE EXCEPTION 'Ambaron needs PostgreSQL 16 or later';
  END IF;
  SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin
    INTO existing FROM pg_roles WHERE rolname = 'ambaron_app';
  IF NOT FOUND THEN
    CREATE ROLE ambaron_app NOLOGIN;
  ELSIF existing.rolsuper OR existing.rolbypassrls OR existing.rolcreaterole
     OR existing.rolcreatedb OR existing.rolreplication OR existing.rolcanlogin THEN
    RAISE EXCEPTION 'the role ambaron_app already exists with rights a run must not have: it must not be a superuser or have LOGIN, BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION';
  END IF;
  -- Roles belong to the whole server, and a membership would hand a run the rights of
  -- another role, which no migration names.
  IF EXISTS (
    SELECT FROM pg_auth_members m
    WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = 'ambaron_app')
  ) THEN
    RAISE EXCEPTION 'the role ambaron_app is a member of another role: a run must have only the rights the migrations grant it';
  END IF;
  -- Asked of pg_auth_members and not pg_has_role, which says yes to a superuser that is not
  -- a member. Only a membership that can SET the role counts: the owner enters it with SET
  -- ROLE. INHERIT is not needed, since the owner owns every table already.
  IF NOT EXISTS (
    SELECT FROM pg_auth_members m
    WHERE m.roleid = (SELECT oid FROM pg_roles WHERE rolname = 'ambaron_app')
      AND m.member = (SELECT oid FROM pg_roles WHERE rolname = CURRENT_USER)
      AND m.set_option
  ) THEN
    BEGIN
      GRANT ambaron_app TO CURRENT_USER WITH SET TRUE, INHERIT FALSE;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'the user that runs the migrations cannot enter the role ambaron_app: its membership must allow SET';
    END;
  END IF;
END
$$;
`;
