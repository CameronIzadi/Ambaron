// What the settings report prints (src/settings-report.ts, `npm run settings`, and
// `node dist/settings-report.js` on the host): which settings are set, by name, and whether the
// loader accepts them. The deploy runbook has its reader run it after each step that changes a
// setting, so every line is fixed words and names. A secret's value never appears, nor its
// length, a piece of it or anything worked out from it: the reader may paste the output into a
// message, and the values are keys. Two things that are not secrets can appear: the name of the
// environment (the first line), and, in the loader's own sentence about a model's effort, the
// model's name.
//
// It reads the environment it is given and nothing else: no database, no network.

import { environmentOf, failureText, loadConfigForServer, SETTING_NAMES } from "./config.js";

export interface SettingsReport {
  lines: string[];
  exitCode: 0 | 1;
}

const KNOWN: ReadonlySet<string> = new Set(SETTING_NAMES);

/**
 * A name in the environment "looks like ours" when the loader does not know it and it is very
 * likely a setting of Ambaron's that was misspelt, since the loader never says that it ignored
 * a name. Two ways, both on the name in upper case:
 *
 * - it is within two changed, missing or added characters of a setting's name (LINQ_APIKEY,
 *   STOP_GRACE_SECOND, AMBARON_VAULT_KEYS), which also covers a setting written in other
 *   letters, which the loader on the host does not read;
 * - or it begins with one of the words below and an underscore. Those words are the product's
 *   and its providers' own, so a machine's variables do not begin with them.
 *
 * A name's first word is not enough by itself: PUBLIC, PORT, CLIENT, MODEL and the like begin
 * many settings of ours and many variables of other programs, and the names of those are
 * nobody's business here. A misspelling that is neither close to a setting nor under one of
 * these words (LINK_KEY) is not caught.
 */
const OUR_WORDS: ReadonlySet<string> = new Set([
  "AMBARON",
  "LINQ",
  "STRIPE",
  "VISOR",
  "OPENAI",
  "INNGEST",
  "SES",
  "PGLITE",
]);

/** Whether two names differ by at most two changed, missing or added characters. */
function nearlyTheSame(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 2) {
    return false;
  }
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const change = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      current[j] = Math.min(change, (previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1);
    }
    previous = current;
  }
  return (previous[b.length] ?? 3) <= 2;
}

function looksLikeOurs(name: string): boolean {
  // Only a name made of the characters a setting's name has is ever printed.
  if (!/^[A-Za-z0-9_]+$/.test(name)) {
    return false;
  }
  const upper = name.toUpperCase();
  const firstWord = /^([A-Z0-9]+)_[A-Z0-9_]*$/.exec(upper)?.[1];
  if (firstWord !== undefined && OUR_WORDS.has(firstWord)) {
    return true;
  }
  // Short names are too easily near one another: PORT and PATH differ by two characters.
  return upper.length >= 8 && SETTING_NAMES.some((known) => nearlyTheSame(upper, known));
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
