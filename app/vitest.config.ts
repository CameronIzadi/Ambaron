import { configDefaults, defineConfig } from "vitest/config";
import { type LEFT_OUT_ON_SERVER, leftOutLine, testFilesLeftOut } from "./test/left-out.js";

// On a real server (TEST_DATABASE_URL) every test file's migration takes its turn behind a
// lock, and a test that makes a database of its own waits in that line inside its own time
// limit. On a busy machine, or a small hosted test branch, thirty seconds is not always enough.
const onServer = Boolean(process.env.TEST_DATABASE_URL);

// A run on a real server leaves out the files test/left-out.ts names, and says so, once for each,
// whoever started it: npm run test:postgres and both server jobs of the workflow come through here.
const leftOut = testFilesLeftOut(process.env);
for (const file of leftOut) {
  console.log(leftOutLine(file as keyof typeof LEFT_OUT_ON_SERVER));
}

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: [...configDefaults.exclude, ...leftOut],
    environment: "node",
    // Each test file starts its own in-process Postgres, which takes a moment.
    testTimeout: onServer ? 120_000 : 30_000,
    hookTimeout: onServer ? 180_000 : 60_000,
  },
});
