// Prints which settings are set, by name only, and whether the loader accepts them
// (src/settings-check.ts says what it prints and why). Connects to nothing.
// Usage: npm run settings, or on the host: node dist/settings-report.js

import { loadEnvFile, runEntryPoint } from "./config.js";
import { settingsReport } from "./settings-check.js";

// Everything is inside this one call, as in the other two entry points, so that no error
// leaves the process with its own words.
await runEntryPoint("The settings report", async () => {
  // The same file the server reads. What is already in the environment wins.
  loadEnvFile();
  const report = settingsReport(process.env);
  for (const line of report.lines) {
    console.log(line);
  }
  // Not process.exit: the lines above must reach the terminal first.
  process.exitCode = report.exitCode;
});
