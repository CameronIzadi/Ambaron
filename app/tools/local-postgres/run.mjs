// Runs a command (the test suite, unless another is given) against a real PostgreSQL server
// on this machine, and removes the server afterwards.
//
//   npm run test:postgres                                   the whole suite
//   npm run test:postgres -- npx --no -- vitest run test/postgres.test.ts
//
// The server is the `embedded-postgres` package: PostgreSQL's own release binaries, unpacked
// under this folder's node_modules. Nothing is installed on the machine, no service is
// registered, and the app's own `npm ci` never downloads it, because this folder has a
// package.json of its own. Install it once with `npm ci` in this folder, which takes the exact versions its lockfile names.
//
// What the command is given is TEST_DATABASE_URL (test/helpers.ts), for a login that is NOT
// a superuser and has CREATEDB and CREATEROLE: the rights a hosted database's owner has. A
// superuser hides the faults a hosted server shows, which is how the run role's migration
// came to fail only there. The address holds a password made for this one run and is never
// printed.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Ports this must never take: PostgreSQL's usual one and the app's own. */
const NEVER = new Set([3000, 5432]);
/** The suite opens a pool for each test file, and files run side by side. */
const MAX_CONNECTIONS = 500;
const OWNER = "ambaron_owner";

/** A port nothing is listening on, chosen by the operating system. */
async function freePort() {
  for (let tries = 0; tries < 10; tries += 1) {
    const port = await new Promise((resolve, reject) => {
      const probe = createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const { port: taken } = probe.address();
        probe.close(() => resolve(taken));
      });
    });
    if (!NEVER.has(port)) {
      return port;
    }
  }
  throw new Error("could not find a free port");
}

async function loadServer() {
  try {
    return (await import("embedded-postgres")).default;
  } catch {
    console.error(
      "The local PostgreSQL server is not installed. Run `npm ci` in tools/local-postgres once, then try again.",
    );
    process.exit(1);
  }
}

/** The command while it runs, so that a stop signal can end it too. */
let child;

/** The runner's last line: how the run ended, in words, and the exit code it returns. */
function outcomeLine(code, { signalled, tests }) {
  const what = tests ? "The tests" : "The command";
  if (signalled) {
    return `${what} ${tests ? "were" : "was"} stopped by a signal (exit ${code}).`;
  }
  return code === 0 ? `${what} passed (exit 0).` : `${what} failed (exit ${code}).`;
}

/** Runs the command with the tests' address in its environment, and resolves with its exit code. */
function run(command, args, url) {
  return new Promise((resolve) => {
    const options = {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      env: { ...process.env, TEST_DATABASE_URL: url },
      stdio: "inherit",
    };
    // npx is a script on Windows, which only a shell can start, and a shell takes one line:
    // the words are the developer's own, so they are joined as typed, quoted where one holds
    // a space. The shell still reads its own characters in them (& and %NAME%) there.
    child =
      process.platform === "win32"
        ? spawn(
            [command, ...args].map((word) => (/\s/.test(word) ? `"${word}"` : word)).join(" "),
            { ...options, shell: true },
          )
        : spawn(command, args, options);
    child.once("error", () => resolve(1));
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

const EmbeddedPostgres = await loadServer();
const [command = "npx", ...args] = process.argv.slice(2);
// "--no" keeps npx from fetching anything: only the project's own installed vitest is run.
const commandArgs = process.argv.length > 2 ? args : ["--no", "--", "vitest", "run"];

const adminPassword = randomBytes(18).toString("hex");
const ownerPassword = randomBytes(18).toString("hex");

let exitCode = 1;
let signalled = false;
let dataDir;
let server;
let started = false;
let stopping;
/** How long the runner may live after its command has ended and the server has been stopped. */
const EXIT_WITHIN_MS = 5_000;

/**
 * Ends the server's whole process tree on Windows. The gentle stop ends the server's main
 * process, and PostgreSQL 18 can leave one of its I/O workers alive behind it: that worker
 * has no parent any more, holds the pipes this runner reads the server's output from, and so
 * kept the runner from ever exiting after a suite that had passed. The data is thrown away
 * anyway, so nothing is lost by ending the tree at once.
 */
function endTree(pid) {
  return new Promise((resolve) => {
    const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    killer.once("error", () => resolve());
    killer.once("exit", () => resolve());
  });
}

/** Stops the server if it started, and removes its files whether it did or not. Once. */
function stop() {
  stopping ??= (async () => {
    if (started) {
      // The package keeps the server's process to itself; its pid is all that is read here.
      const pid = server.process?.pid;
      if (process.platform === "win32" && pid) {
        await endTree(pid);
      }
      // The package's stop waits to hear that the server has gone. Bounded, so that a server
      // that died by itself, or was ended just above, cannot hold the rest up.
      await Promise.race([
        server.stop().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 3_000).unref()),
      ]);
    }
    if (dataDir) {
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
        () => {},
      );
    }
  })();
  return stopping;
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    signalled = true;
    child?.kill();
    void stop();
  });
}

try {
  const port = await freePort();
  dataDir = await mkdtemp(join(tmpdir(), "ambaron-postgres-"));
  server = new EmbeddedPostgres({
    databaseDir: dataDir,
    port,
    user: "postgres",
    password: adminPassword,
    authMethod: "scram-sha-256",
    // Stopping the server deletes its files.
    persistent: false,
    // UTF-8 whatever this machine's own locale is: a buyer's text can hold any character.
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    // PostgreSQL refuses to run as root, and a cloud session's machine runs everything as root.
    // There, and only there, the server runs as the machine's postgres user (made if it is
    // missing) and its data folder is handed to that user. A throwaway machine is the only
    // place this is right: it adds a user to the system. On Windows there is no uid at all.
    createPostgresUser: process.getuid?.() === 0,
    postgresFlags: ["-c", "listen_addresses=127.0.0.1", "-c", `max_connections=${MAX_CONNECTIONS}`],
    // The server's own log is noise here. A failure to start is reported below.
    onLog: () => {},
    onError: () => {},
  });
  await server.initialise();
  await server.start();
  started = true;
  const admin = server.getPgClient("postgres", "127.0.0.1");
  await admin.connect();
  try {
    // The password is hexadecimal, made above: nothing in it needs quoting.
    await admin.query(`create role ${OWNER} login createdb createrole password '${ownerPassword}'`);
    const version = await admin.query("show server_version");
    console.log(
      `PostgreSQL ${version.rows[0].server_version} on 127.0.0.1:${port}, as ${OWNER} (not a superuser; CREATEDB and CREATEROLE).`,
    );
  } finally {
    await admin.end();
  }
  const url = `postgres://${OWNER}:${ownerPassword}@127.0.0.1:${port}/postgres`;
  exitCode = await run(command, commandArgs, url);
} catch (error) {
  // Only the kind of failure: a driver's error can quote the address, which holds a password.
  const kind = error instanceof Error ? error.constructor.name : typeof error;
  console.error(`The local PostgreSQL server could not be started or prepared (${kind}).`);
} finally {
  await stop();
}
// Set, not called at once: the package's own exit hook is asynchronous and is let finish.
process.exitCode = signalled ? 130 : exitCode;
// The last line the runner prints, after the server has stopped: the result in words and the
// exit code it returns, so the tail of a long log always says how the run ended.
console.log(outcomeLine(process.exitCode, { signalled, tests: process.argv.length <= 2 }));
// And whatever the server or the package left behind, the runner ends by itself, with the
// command's own result. The timer does not keep a process alive that is ready to end.
setTimeout(() => process.exit(process.exitCode), EXIT_WITHIN_MS).unref();
