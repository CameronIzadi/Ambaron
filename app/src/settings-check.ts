// What the settings report prints (src/settings-report.ts, `npm run settings`, and
// `node dist/settings-report.js` on the host): which settings are set, by name, and whether the
// loader accepts them. The deploy runbook has its reader run it after each step that changes a
// setting, so every line is fixed words and names. A setting's value never appears, nor its
// length, a piece of it or anything worked out from it: the reader may paste the output into a
// message, and the values are keys.
//
// It reads the environment it is given and nothing else: no database, no network.

import { environmentOf, failureText, loadConfigForServer, SETTING_NAMES } from "./config.js";

export interface SettingsReport {
  lines: string[];
  exitCode: 0 | 1;
}

const KNOWN: ReadonlySet<string> = new Set(SETTING_NAMES);

/**
 * The first word of every setting's name, the part before its first underscore ("LINQ" of
 * LINQ_API_KEY, "PORT" of PORT). A name in the environment looks like one of ours when it is
 * not a setting the loader knows and, in upper case, either is one of the known names (the same
 * name in other letters, which the loader on the host does not read) or is one of these words,
 * an underscore and nothing but letters, digits and underscores (LINQ_APIKEY, STOP_GRACE_SECS).
 *
 * Why this rule: a misspelt setting nearly always keeps its first word, and the loader never
 * says it ignored a name it does not know. And the first words are our own (AMBARON, LINQ,
 * STRIPE, DEALER and so on), while a machine's own variables (PATH, HOME, RENDER_..., NODE_...,
 * GITHUB_..., Windows' PROCESSOR_...) start with none of them, so they are never printed. A
 * misspelling of the first word itself (LINK_API_KEY) is not caught.
 */
const FIRST_WORDS: ReadonlySet<string> = new Set(
  SETTING_NAMES.map((name) => name.split("_")[0] ?? name),
);

function looksLikeOurs(name: string): boolean {
  const upper = name.toUpperCase();
  if (KNOWN.has(upper)) {
    return true;
  }
  const match = /^([A-Z0-9]+)_[A-Z0-9_]*$/.exec(upper);
  return match?.[1] !== undefined && FIRST_WORDS.has(match[1]);
}

/** The report for these settings: its lines in order, and 0 when the loader accepts them. */
export function settingsReport(env: NodeJS.ProcessEnv): SettingsReport {
  const lines: string[] = [];
  const environment = environmentOf(env);
  if (environment === undefined) {
    lines.push("Environment: none, because AMBARON_ENV is not development, test or production.");
  } else if (env.AMBARON_ENV === undefined) {
    lines.push(`Environment: ${environment}, because AMBARON_ENV is not set.`);
  } else {
    lines.push(`Environment: ${environment}, from AMBARON_ENV.`);
  }

  // Set means present, even when empty: an empty value is the loader's to refuse, by name.
  const set = SETTING_NAMES.filter((name) => env[name] !== undefined);
  if (set.length === 0) {
    lines.push("Settings that are set: none.");
  } else {
    lines.push("Settings that are set (names only, never their values):");
    for (const name of set) {
      lines.push(`  ${name}`);
    }
  }

  // Where the environment does not tell letter cases apart (Windows), a name in other letters
  // is the same variable as the one listed above, and it is not listed twice.
  const setNames = new Set(set);
  const unknown = Object.keys(env)
    .filter((name) => env[name] !== undefined && !KNOWN.has(name) && looksLikeOurs(name))
    .filter((name) => !setNames.has(name.toUpperCase()))
    .sort();
  if (unknown.length === 0) {
    lines.push("Names that look like Ambaron's settings but are not ones it knows: none.");
  } else {
    lines.push(
      "Names that look like Ambaron's settings but are not ones it knows (check their spelling):",
    );
    for (const name of unknown) {
      lines.push(`  ${name}`);
    }
  }

  try {
    // The loader, and what the server itself would refuse at its start, which the loader
    // alone lets by.
    loadConfigForServer(env);
  } catch (error: unknown) {
    // A SettingsError's own sentence names settings and never a value; anything else is shown
    // as its class alone (failureText).
    lines.push(`The settings check failed: ${failureText(error)}`);
    return { lines, exitCode: 1 };
  }
  lines.push(
    `The settings check passed for ${environment ?? "development"}. Nothing was connected to.`,
  );
  return { lines, exitCode: 0 };
}
