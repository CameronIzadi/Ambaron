// A robots file as the reader of dealers' sites reads it (src/dealers/site-robots.ts): paths
// written as RFC 9309 section 2.2.2 asks, the group that names our token applied alone, and the
// bounds checked before anything is parsed. Files and names here are invented.

import { describe, expect, it } from "vitest";
import {
  normalizePath,
  ROBOTS_BOUNDS,
  robotsAllow,
  robotsRules,
} from "../src/dealers/site-robots.js";

const ROBOTS = "https://northside-motors.example/robots.txt";
const page = (path: string) => new URL(`https://northside-motors.example${path}`);

describe("a path written for comparison", () => {
  it("decodes escaped unreserved characters, upper-cases other escapes and keeps an escaped slash", () => {
    expect(normalizePath("/%63ontact/")).toBe("/contact/");
    expect(normalizePath("/%7estaff/%2D%2e%5F")).toBe("/~staff/-._");
    expect(normalizePath("/a%2fb/")).toBe("/a%2Fb/");
    expect(normalizePath("/a%3f%3D%26")).toBe("/a%3F%3D%26");
  });

  it("encodes what a URI cannot hold, keeps a rule's * and $, and a lone % is encoded", () => {
    expect(normalizePath("/café/")).toBe("/caf%C3%A9/");
    expect(normalizePath("/a b")).toBe("/a%20b");
    expect(normalizePath("/*.pdf$")).toBe("/*.pdf$");
    expect(normalizePath("/100%")).toBe("/100%25");
    expect(normalizePath("/%zz")).toBe("/%25zz");
  });
});

describe("the rules of a robots file", () => {
  it("apply the group naming our token alone, else the * group, whatever their order", () => {
    const rules = robotsRules(
      "User-agent: *\nDisallow: /a/\n\nUser-agent: ambaronbot\nDisallow: /b/\n",
      ROBOTS,
    );
    if (rules === "tooComplex") {
      throw new Error("the file is small");
    }
    expect(robotsAllow(rules, page("/a/"), "AmbaronBot")).toBe(true);
    expect(robotsAllow(rules, page("/b/"), "AmbaronBot")).toBe(false);
    expect(robotsAllow(rules, page("/a/"), "OtherBot")).toBe(false);
    // A page on another host is never answered for, so never allowed.
    expect(robotsAllow(rules, new URL("https://other.example/"), "AmbaronBot")).toBe(false);
  });

  it("match a rule written with escapes against the same path written plainly, both ways", () => {
    const rules = robotsRules("User-agent: *\nDisallow: /%7Estaff/\nDisallow: /contact/\n", ROBOTS);
    if (rules === "tooComplex") {
      throw new Error("the file is small");
    }
    expect(robotsAllow(rules, page("/~staff/"), "AmbaronBot")).toBe(false);
    expect(robotsAllow(rules, page("/%63ontact/"), "AmbaronBot")).toBe(false);
    expect(robotsAllow(rules, page("/about/"), "AmbaronBot")).toBe(true);
  });

  it("are not parsed past any bound", () => {
    const agents = Array.from({ length: 300 }, (_, at) => `User-agent: b${at}`).join("\n");
    const many = Array.from({ length: 200 }, (_, at) => `Disallow: /p${at}`).join("\n");
    // 300 agents times 200 rules: 60,000 copies from a file of about 4 KB.
    expect(300 * 200).toBeGreaterThan(ROBOTS_BOUNDS.pairs);
    expect(robotsRules(`${agents}\n${many}\n`, ROBOTS)).toBe("tooComplex");
    expect(
      robotsRules(`User-agent: *\nDisallow: /${"x".repeat(ROBOTS_BOUNDS.ruleLength)}`, ROBOTS),
    ).toBe("tooComplex");
    // Blank lines and comments say nothing, and are not counted.
    expect(
      robotsRules(
        `${"\n# comment\n".repeat(ROBOTS_BOUNDS.lines)}User-agent: *\nDisallow: /x\n`,
        ROBOTS,
      ),
    ).not.toBe("tooComplex");
  });
});
