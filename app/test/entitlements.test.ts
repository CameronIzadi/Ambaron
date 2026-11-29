// What each plan allows: one function, read by the tools, the check and the allowance
// (docs/billing.md, rule 2).

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type BuyerPass, entitlementsFor, NO_PASS } from "../src/billing/entitlements.js";
import {
  allowanceNoticeFree,
  backToFreeText,
  nowPlusText,
  PLAN_LINK,
  upgradeText,
} from "../src/billing/wording.js";
import { loadConfig, SETTING_NAMES } from "../src/config.js";
import type { Plan } from "../src/db/schema.js";
import { secretPlaceholder } from "../src/secrets/vault.js";

const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;

describe("what a plan allows", () => {
  it("gives the free plan and Plus the limits the contract's table gives, by default", () => {
    const settings = loadConfig(env({}));
    expect(entitlementsFor("free", settings)).toEqual({
      searchesMax: 1,
      checkTimes: [{ hour: 9, minute: 0 }],
      textsPerMonth: 30,
      textsGrace: 5,
      comparisons: false,
      redFlags: false,
      outreach: "none",
    });
    expect(entitlementsFor("plus", settings)).toEqual({
      searchesMax: 5,
      checkTimes: [
        { hour: 9, minute: 0 },
        { hour: 18, minute: 0 },
      ],
      textsPerMonth: 150,
      textsGrace: 20,
      comparisons: true,
      redFlags: true,
      outreach: "none",
    });
  });

  it("takes every limit from the settings", () => {
    const settings = loadConfig(
      env({
        SEARCHES_MAX_FREE: "2",
        SEARCHES_MAX_PLUS: "9",
        CHECK_TIMES_FREE: "07:30",
        CHECK_TIMES_PLUS: "20:00,07:30,12:15",
        TEXTS_PER_MONTH_FREE: "10",
        TEXTS_PER_MONTH_PLUS: "500",
        TEXTS_GRACE_FREE: "0",
        TEXTS_GRACE_PLUS: "40",
      }),
    );
    expect(entitlementsFor("free", settings)).toEqual({
      searchesMax: 2,
      checkTimes: [{ hour: 7, minute: 30 }],
      textsPerMonth: 10,
      textsGrace: 0,
      comparisons: false,
      redFlags: false,
      outreach: "none",
    });
    expect(entitlementsFor("plus", settings)).toEqual({
      searchesMax: 9,
      checkTimes: [
        { hour: 7, minute: 30 },
        { hour: 12, minute: 15 },
        { hour: 20, minute: 0 },
      ],
      textsPerMonth: 500,
      textsGrace: 40,
      comparisons: true,
      redFlags: true,
      outreach: "none",
    });
  });

  it("gives anything that is not plus the free plan's limits", () => {
    const settings = loadConfig(env({}));
    for (const plan of ["", "PLUS", "premium", "__proto__"]) {
      expect(entitlementsFor(plan as Plan, settings), plan).toEqual(
        entitlementsFor("free", settings),
      );
    }
  });

  it("states the plans in their texts from the same settings, so a changed setting cannot make a text false", () => {
    const link = secretPlaceholder(PLAN_LINK);
    const defaults = loadConfig(env({}));
    expect(defaults.PLUS_PRICE_DOLLARS).toBe(20);
    expect(upgradeText(defaults)).toBe(
      `With Plus you get two checks a day instead of one, up to five searches at once, and five times the messages. It's $20 a month, and you can cancel anytime by texting "manage plan". Start here: ${link}`,
    );
    expect(allowanceNoticeFree(defaults)).toBe(
      `That's this month's 30 free messages. I'll keep watching and texting you matches. For more messages and a second daily check, Plus is $20 a month: ${link}`,
    );
    expect(nowPlusText(defaults)).toBe("Welcome to Plus! I now check more often.");
    expect(backToFreeText(defaults)).toBe(
      "Your Plus plan has ended, so you're back on the free plan. I'm still watching your first search once a day. Any other searches are saved, and I'll pick them back up if you return to Plus: just text \"plus\".",
    );

    const changed = loadConfig(
      env({
        PLUS_PRICE_DOLLARS: "25",
        SEARCHES_MAX_FREE: "2",
        SEARCHES_MAX_PLUS: "8",
        CHECK_TIMES_PLUS: "07:00,12:00,18:00",
        TEXTS_PER_MONTH_FREE: "40",
      }),
    );
    // 150 messages against 40 is no whole multiple, so the offer says "more".
    expect(upgradeText(changed)).toBe(
      `With Plus you get three checks a day instead of one, up to eight searches at once, and more messages. It's $25 a month, and you can cancel anytime by texting "manage plan". Start here: ${link}`,
    );
    expect(allowanceNoticeFree(changed)).toBe(
      `That's this month's 40 free messages. I'll keep watching and texting you matches. For more messages and checks three times a day, Plus is $25 a month: ${link}`,
    );
    // No count in the welcome, so three checks a day read the same as two.
    expect(nowPlusText(changed)).toBe("Welcome to Plus! I now check more often.");
    expect(backToFreeText(changed)).toBe(
      "Your Plus plan has ended, so you're back on the free plan. I'm still watching your first two searches once a day. Any other searches are saved, and I'll pick them back up if you return to Plus: just text \"plus\".",
    );

    // Nothing is offered that Plus does not add.
    const same = loadConfig(
      env({
        SEARCHES_MAX_PLUS: "1",
        CHECK_TIMES_PLUS: "09:00",
        TEXTS_PER_MONTH_PLUS: "30",
        TEXTS_PER_MONTH_FREE: "1",
      }),
    );
    expect(upgradeText(same)).toBe(
      `With Plus you get 30 times the messages. It's $20 a month, and you can cancel anytime by texting "manage plan". Start here: ${link}`,
    );
    expect(allowanceNoticeFree(same)).toBe(
      `That's this month's 1 free message. I'll keep watching and texting you matches. For more messages, Plus is $20 a month: ${link}`,
    );
    // Plus checks no more often here, so the welcome does not say it does.
    expect(nowPlusText(same)).toBe("Welcome to Plus!");
    const nothing = loadConfig(
      env({ SEARCHES_MAX_PLUS: "1", CHECK_TIMES_PLUS: "09:00", TEXTS_PER_MONTH_PLUS: "30" }),
    );
    expect(upgradeText(nothing)).toBe(
      `Plus is $20 a month, and you can cancel anytime by texting "manage plan". Start here: ${link}`,
    );
    expect(allowanceNoticeFree(nothing)).toMatch(/ Plus is \$20 a month: /);
  });

  it("takes the price of Plus as a whole number of dollars, by name", () => {
    expect(loadConfig(env({ PLUS_PRICE_DOLLARS: "199" })).PLUS_PRICE_DOLLARS).toBe(199);
    for (const value of ["0", "19.99", "-5", "twenty", "10001"]) {
      expect(() => loadConfig(env({ PLUS_PRICE_DOLLARS: value })), value).toThrow(
        "these settings are not valid: PLUS_PRICE_DOLLARS",
      );
    }
    expect(SETTING_NAMES).toContain("PLUS_PRICE_DOLLARS");
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    expect(example).toMatch(/^PLUS_PRICE_DOLLARS=20$/m);
  });

  it("hands out check times that cannot change the settings", () => {
    const settings = loadConfig(env({}));
    const times = entitlementsFor("plus", settings).checkTimes;
    expect(Object.isFrozen(times)).toBe(true);
    expect(() => {
      (times as { hour: number; minute: number }[]).push({ hour: 1, minute: 0 });
    }).toThrow();
    expect(() => {
      (times[0] as { hour: number }).hour = 3;
    }).toThrow();
    expect(settings.CHECK_TIMES_PLUS).toEqual([
      { hour: 9, minute: 0 },
      { hour: 18, minute: 0 },
    ]);
    expect(entitlementsFor("plus", settings).checkTimes).toHaveLength(2);
  });
});

describe("what a plan and a Buying Pass allow together", () => {
  const settings = loadConfig(env({}));
  const now = new Date("2026-11-29T12:00:00Z");
  const later = new Date("2027-02-27T12:00:00Z");
  const passes: [string, BuyerPass | undefined, "none" | "pass"][] = [
    ["left out", undefined, "none"],
    ["none", { kind: "none" }, "none"],
    ["NO_PASS", NO_PASS, "none"],
    ["live", { kind: "live", endsAt: later, asOf: now }, "pass"],
    [
      "live, read a moment before its end",
      { kind: "live", endsAt: later, asOf: new Date(later.getTime() - 1) },
      "pass",
    ],
    ["live, read at its end", { kind: "live", endsAt: later, asOf: later }, "none"],
    ["live, read after its end", { kind: "live", endsAt: now, asOf: later }, "none"],
    [
      "live, with an end that is no date",
      { kind: "live", endsAt: new Date(Number.NaN), asOf: now },
      "none",
    ],
    ["live, read at no date", { kind: "live", endsAt: later, asOf: new Date(Number.NaN) }, "none"],
    [
      "live, with an end that is a string",
      { kind: "live", endsAt: later.toISOString(), asOf: now } as never,
      "none",
    ],
    ["ended", { kind: "ended" }, "none"],
    ["of a kind it does not know", { kind: "refunded" } as never, "none"],
  ];

  it("lets Ambaron contact dealers only while a pass is live, on either plan", () => {
    for (const plan of ["free", "plus"] as const) {
      for (const [what, pass, outreach] of passes) {
        const allowed =
          pass === undefined
            ? entitlementsFor(plan, settings)
            : entitlementsFor(plan, settings, pass);
        expect(allowed.outreach, `${plan}, pass ${what}`).toBe(outreach);
      }
    }
  });

  it("reads each date's own time, never what a subclass's getTime says", () => {
    // A pass that ended before it was read, whose dates lie about themselves.
    class LateEnd extends Date {
      override getTime() {
        return Number.MAX_SAFE_INTEGER;
      }
    }
    class EarlyRead extends Date {
      override getTime() {
        return 0;
      }
    }
    for (const plan of ["free", "plus"] as const) {
      const ended = new Date(now.getTime() - 1);
      expect(
        entitlementsFor(plan, settings, {
          kind: "live",
          endsAt: new LateEnd(ended.getTime()),
          asOf: now,
        }).outreach,
      ).toBe("none");
      expect(
        entitlementsFor(plan, settings, {
          kind: "live",
          endsAt: ended,
          asOf: new EarlyRead(now.getTime()),
        }).outreach,
      ).toBe("none");
      // A real subclass that does not lie is read as the date it is.
      class Plain extends Date {}
      expect(
        entitlementsFor(plan, settings, {
          kind: "live",
          endsAt: new Plain(later.getTime()),
          asOf: new Plain(now.getTime()),
        }).outreach,
      ).toBe("pass");
      // Something that only claims to be a Date gives no outreach, and does not throw.
      const fake = Object.create(Date.prototype) as Date;
      expect(
        entitlementsFor(plan, settings, { kind: "live", endsAt: fake, asOf: now }).outreach,
      ).toBe("none");
      expect(
        entitlementsFor(plan, settings, { kind: "live", endsAt: later, asOf: fake }).outreach,
      ).toBe("none");
    }
  });

  it("keeps comparisons and red flags to Plus, whatever the pass", () => {
    for (const [what, pass] of passes) {
      const free = entitlementsFor("free", settings, pass);
      const plus = entitlementsFor("plus", settings, pass);
      expect([free.comparisons, free.redFlags], `free, pass ${what}`).toEqual([false, false]);
      expect([plus.comparisons, plus.redFlags], `plus, pass ${what}`).toEqual([true, true]);
    }
    for (const plan of ["", "PLUS", "__proto__"]) {
      const allowed = entitlementsFor(plan as Plan, settings, {
        kind: "live",
        endsAt: later,
        asOf: now,
      });
      expect([allowed.comparisons, allowed.redFlags, allowed.outreach], plan).toEqual([
        false,
        false,
        "pass",
      ]);
    }
  });

  it("changes none of the plan's limits with a pass", () => {
    for (const plan of ["free", "plus"] as const) {
      const without = entitlementsFor(plan, settings);
      for (const [what, pass] of passes) {
        const { outreach: _outreach, ...rest } = entitlementsFor(plan, settings, pass);
        const { outreach: _none, ...plain } = without;
        expect(rest, `${plan}, pass ${what}`).toEqual(plain);
      }
    }
  });
});
