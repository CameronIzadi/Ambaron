// The test files a run on a real server (TEST_DATABASE_URL) leaves out, read by vitest.config.ts.
// In a file of its own so that test/test-runs.test.ts can check it without loading the config,
// whose loading prints the line below.

/**
 * Each file left out, with why, in a sentence. The eval's own tests make in-process databases of
 * their own and never ask the server, so a server run proves nothing more by them; on GitHub they
 * took nine minutes there. They still run in every `npm run check`.
 */
export const LEFT_OUT_ON_SERVER = {
  "test/eval.test.ts":
    "it makes its own in-process databases and never asks the server, and it still runs in npm run check",
} as const;

/** The files left out for a run with these settings. */
export function testFilesLeftOut(env: Readonly<Record<string, string | undefined>>): string[] {
  return env.TEST_DATABASE_URL ? Object.keys(LEFT_OUT_ON_SERVER) : [];
}

/** The one line a run on a real server prints for each file it leaves out. */
export function leftOutLine(file: keyof typeof LEFT_OUT_ON_SERVER): string {
  return `Left out on a real server: ${file}, because ${LEFT_OUT_ON_SERVER[file]}.`;
}
