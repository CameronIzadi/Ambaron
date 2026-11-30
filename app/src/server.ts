import { serve } from "@hono/node-server";
import { createAmbaron } from "./app.js";
import { failureText, loadConfig, loadEnvFile, runEntryPoint } from "./config.js";
import { handleStopSignals } from "./stop.js";

// Everything the server does at start is inside this one call, so that no error leaves
// the process with its own words: a driver's error can quote the connection address.
await runEntryPoint("Starting the server", async () => {
  // Settings come from .env when there is one. What is already in the environment wins.
  loadEnvFile();
  const config = loadConfig();
  // The server's own queue: a webhook is answered once the event is stored, and the database
  // is polled for work any server left behind (src/workflows/pool.ts).
  const ambaron = createAmbaron(config, { background: true });
  const production = config.AMBARON_ENV === "production";

  if (!production) {
    // Locally the database may be brand new, so bring it up to date on start.
    // In production, run `npm run db:migrate` as a deliberate step instead.
    await ambaron.migrate();
    if (!config.OPENAI_API_KEY) {
      console.log("No OPENAI_API_KEY set: using the scripted demo model.");
    }
    if (!config.AMBARON_VAULT_KEY) {
      console.log("No AMBARON_VAULT_KEY set: sealed values will not survive a restart.");
    }
    console.log(
      config.LINQ_API_KEY
        ? "Texting goes through Linq."
        : "No LINQ_ settings: texting is a stand-in, and nothing is sent.",
    );
  }

  // With QUEUE=inline: the worker pool's poll and housekeeping, each a pass at once and then on
  // its schedule (src/workflows/pool.ts, src/workflows/ticker.ts). With Inngest, nothing:
  // Inngest calls in for each event and runs housekeeping as a scheduled function.
  ambaron.start();

  // Outside production the server has endpoints that can pose as any customer, so it
  // listens on this machine only.
  const hostname = production ? "0.0.0.0" : "127.0.0.1";
  const server = serve({ fetch: ambaron.http.fetch, port: config.PORT, hostname }, (info) => {
    console.log(`Ambaron is listening on http://${hostname}:${info.port} (${config.AMBARON_ENV})`);
  });
  // serve() returns before the port is taken. A port already in use is reported later,
  // as an event, after the call above has finished. With no listener Node would print
  // the raw error.
  server.on("error", (error: unknown) => {
    console.error(`The server failed: ${failureText(error)}`);
    process.exit(1);
  });
  // A deploy sends SIGTERM: running work gets STOP_GRACE_SECONDS to finish, and what does not
  // finish is let go of at once for the next server, instead of waiting ten minutes for its
  // claim to go stale.
  handleStopSignals({
    signals: process,
    server,
    app: ambaron,
    graceSeconds: config.STOP_GRACE_SECONDS,
    exit: (code) => process.exit(code),
  });
});
