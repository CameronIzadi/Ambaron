// For the checks on GitHub (.github/workflows/checks.yml): makes the login the tests run as
// on the workflow's own PostgreSQL. It is NOT a superuser and has CREATEDB and CREATEROLE,
// which is what a hosted database's owner has; a superuser hides what a hosted server shows
// (tools/local-postgres/run.mjs does the same on one machine).
//
// Reads ADMIN_DATABASE_URL (the server's own superuser) and OWNER_PASSWORD from the
// environment, and OWNER_NAME when it is given (ambaron_owner otherwise), so that the script
// can be tried on a server where that name is taken. It prints nothing but one fixed line.

import postgres from "postgres";

const admin = process.env.ADMIN_DATABASE_URL;
const password = process.env.OWNER_PASSWORD;
const name = process.env.OWNER_NAME ?? "ambaron_owner";
// The password and the name go into a statement, so only what needs no quoting is taken: a
// short lower-case name that PostgreSQL reads as written, and a password of letters and digits.
if (!admin || !password || !/^[A-Za-z0-9]{8,64}$/.test(password)) {
  console.error("ADMIN_DATABASE_URL and OWNER_PASSWORD (letters and digits) are needed.");
  process.exit(1);
}
if (!/^[a-z_][a-z0-9_]{0,30}$/.test(name)) {
  console.error(
    "OWNER_NAME must be lower-case letters, digits and underscores, at most 31, not starting with a digit.",
  );
  process.exit(1);
}

const sql = postgres(admin, { max: 1, onnotice: () => {} });
try {
  await sql.unsafe(`create role ${name} login createdb createrole password '${password}'`);
  console.log(`Made the login ${name}: not a superuser, with CREATEDB and CREATEROLE.`);
} catch (error) {
  // The class only: a driver's error can quote the address, which holds a password.
  const kind = error instanceof Error ? error.constructor.name : typeof error;
  console.error(`The login could not be made (${kind}).`);
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
