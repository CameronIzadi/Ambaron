import { defineConfig } from "vitest/config";

// On a real server (TEST_DATABASE_URL) every test file's migration takes its turn behind a
// lock, and a test that makes a database of its own waits in that line inside its own time
// limit. On a busy machine, or a small hosted test branch, thirty seconds is not always enough.
const onServer = Boolean(process.env.TEST_DATABASE_URL);

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Each test file starts its own in-process Postgres, which takes a moment.
    testTimeout: onServer ? 120_000 : 30_000,
    hookTimeout: onServer ? 180_000 : 60_000,
  },
});
