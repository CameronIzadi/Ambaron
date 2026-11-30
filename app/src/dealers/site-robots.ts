// A dealer site's robots file, read as RFC 9309 (the robots exclusion protocol, read 2026-11-29)
// says: bounded before it is parsed, its rule paths and the paths asked about written the same
// way (section 2.2.2), and matched by robots-parser, which takes the group that names our product
// token, or the "*" group when none does, alone (section 2.2.1). A file over a bound is not
// parsed at all, so a small file cannot make the parser's work, which copies every rule once for
// each agent its group names, grow out of hand.

import robotsModule from "robots-parser";

// robots-parser is a CommonJS module whose own types call its export a default one: under
// Node's ES modules the default import is the function itself, under some loaders it sits on
// .default. Either way the same function is called.
const robotsParser = ((robotsModule as unknown as { default?: unknown }).default ??
  robotsModule) as unknown as (url: string, text: string) => RobotsRules;

/** What the reader asks of a parsed robots file. */
export interface RobotsRules {
  isAllowed(url: string, ua?: string): boolean | undefined;
}

/** The most of a robots file that is read and parsed. Past any of these it is not read. */
export const ROBOTS_BOUNDS = {
  /** Bytes. RFC 9309 asks a reader to take at least 500 KiB; a longer file is not read at all. */
  bytes: 512 * 1024,
  /** Lines that say something (not blank, not only a comment). */
  lines: 20_000,
  /** Groups: runs of user-agent lines and the rules after them. */
  groups: 2_000,
  /** The characters of one rule's path. */
  ruleLength: 2048,
  /** The characters of all the rule paths of one group: what one match may walk through. */
  groupRuleCharacters: 32_768,
  /** Over the file, each group's agents times its rules: the copies the parser makes. */
  pairs: 50_000,
} as const;

/** The characters RFC 3986 calls unreserved: a percent-encoded one means the same character. */
const UNRESERVED = /^[A-Za-z0-9\-._~]$/;

/**
 * A path written as RFC 9309 section 2.2.2 asks before two paths are compared: a percent-encoded
 * unreserved character is decoded, every other escape is kept with its hex in upper case (so an
 * encoded "/" stays encoded), and characters outside ASCII, or that a URI cannot hold, are
 * percent-encoded. "*" and "$" are kept, as a rule's pattern needs them.
 */
export function normalizePath(path: string): string {
  let out = "";
  const points = Array.from(path);
  for (let index = 0; index < points.length; index += 1) {
    const char = points[index] ?? "";
    if (char === "%") {
      const hex = `${points[index + 1] ?? ""}${points[index + 2] ?? ""}`;
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        const decoded = String.fromCharCode(Number.parseInt(hex, 16));
        out += UNRESERVED.test(decoded) ? decoded : `%${hex.toUpperCase()}`;
        index += 2;
        continue;
      }
      out += "%25";
      continue;
    }
    try {
      // encodeURI leaves every character a path may hold as it is, "*" and "$" among them.
      out += encodeURI(char);
    } catch {
      out += "%EF%BF%BD";
    }
  }
  return out;
}

/** One line of a robots file as the parser reads it: its key, lower case, and its value. */
function splitLine(line: string): { key: string; value: string } | undefined {
  const hash = line.indexOf("#");
  const content = hash < 0 ? line : line.slice(0, hash);
  const colon = content.indexOf(":");
  if (colon < 0) {
    return undefined;
  }
  return {
    key: content.slice(0, colon).trim().toLowerCase(),
    value: content.slice(colon + 1).trim(),
  };
}

/**
 * The rules of a robots file served at `robotsUrl`, or "tooComplex" when it is over a bound. The
 * file is checked line by line first, grouped as the parser groups it, and only then parsed,
 * with every rule path normalized.
 */
export function robotsRules(text: string, robotsUrl: string): RobotsRules | "tooComplex" {
  const lines = text.split(/\r\n|\r|\n/);
  const written: string[] = [];
  let said = 0;
  let groups = 0;
  let pairs = 0;
  let agents = 0;
  let rules = 0;
  let ruleCharacters = 0;
  let afterRule = true;
  const closeGroup = () => {
    pairs += agents * rules;
  };
  for (const line of lines) {
    const parts = splitLine(line);
    if (!parts || parts.key === "") {
      written.push("");
      continue;
    }
    said += 1;
    if (said > ROBOTS_BOUNDS.lines) {
      return "tooComplex";
    }
    if (parts.key === "user-agent") {
      if (afterRule) {
        closeGroup();
        groups += 1;
        agents = 0;
        rules = 0;
        ruleCharacters = 0;
        if (groups > ROBOTS_BOUNDS.groups) {
          return "tooComplex";
        }
      }
      agents += 1;
      afterRule = false;
      written.push(line);
      continue;
    }
    afterRule = true;
    if (parts.key === "allow" || parts.key === "disallow") {
      if (parts.value.length > ROBOTS_BOUNDS.ruleLength) {
        return "tooComplex";
      }
      rules += 1;
      ruleCharacters += parts.value.length;
      if (ruleCharacters > ROBOTS_BOUNDS.groupRuleCharacters) {
        return "tooComplex";
      }
      written.push(`${parts.key}: ${normalizePath(parts.value)}`);
      continue;
    }
    written.push(line);
  }
  closeGroup();
  if (pairs > ROBOTS_BOUNDS.pairs) {
    return "tooComplex";
  }
  try {
    return robotsParser(robotsUrl, written.join("\n"));
  } catch {
    return "tooComplex";
  }
}

/**
 * Whether the rules let the agent named by `token` read `page`. The group that names the token
 * applies alone, and the "*" group only when none does (RFC 9309 section 2.2.1). A page the
 * rules cannot answer for, such as one on another host, is not allowed.
 */
export function robotsAllow(rules: RobotsRules, page: URL, token: string): boolean {
  const candidate = `${page.origin}${normalizePath(`${page.pathname}${page.search}`)}`;
  return rules.isAllowed(candidate, token) === true;
}
