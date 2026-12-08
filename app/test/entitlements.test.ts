// What each plan allows: one function, read by the tools, the check and the allowance
// (docs/billing.md, "What each plan allows"), over the plan a buyer has: the higher of the stored
// plan and a live grant (src/billing/standing.ts).

import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type BuyerGrant,
  type BuyerPass,
  effectivePlan,
  entitlementsFor,
  NO_GRANT,
  NO_PASS,
  planRank,
} from "../src/billing/entitlements.js";
import { ownerPlanNames, PLAN_NAMES, planName } from "../src/billing/plan-names.js";
import { carsMaxFor, readStanding, textingIn } from "../src/billing/standing.js";
import { backToFreeText, nowPaidText, type SearchesAtFree } from "../src/billing/wording.js";
import { loadConfig, SETTING_NAMES } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { passes, planGrants } from "../src/db/schema/pass.js";
import { customers, type PaidPlan, PLANS, type Plan } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { freshDatabase } from "./helpers.js";

const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;

const FREE = {
  searchesMax: 1,
  checkTimes: [{ hour: 9, minute: 0 }],
  texting: false,
  textsPerMonth: 150,
  textsGrace: 20,
  comparisons: false,
  redFlags: false,
  carsMax: 5,
  carsCovered: 0,
  outreach: "none",
};

const PAYING = {
  searchesMax: 5,
  checkTimes: [
    { hour: 9, minute: 0 },
    { hour: 18, minute: 0 },
  ],
  texting: true,
  textsPerMonth: 150,
  textsGrace: 20,
  comparisons: true,
  redFlags: true,
  outreach: "none",
};

describe("what a plan allows", () => {
  it("gives each of the four plans the limits the contract's table gives, by default", () => {
    const settings = loadConfig(env({}));
    expect(entitlementsFor("free", settings)).toEqual(FREE);
    expect(entitlementsFor("owner_small", settings)).toEqual({
      ...PAYING,
      // A free account keeps five cars: the plan for fewer cars covers two and keeps the five.
      carsMax: 5,
      carsCovered: 2,
    });
    expect(entitlementsFor("owner_household", settings)).toEqual({
      ...PAYING,
      carsMax: 5,
      carsCovered: 5,
    });
    expect(entitlementsFor("fleet", settings)).toEqual({
      ...PAYING,
      carsMax: 40,
      carsCovered: 40,
    });
  });

  it("takes every limit from the settings", () => {
    const settings = loadConfig(
      env({
        SEARCHES_MAX_FREE: "2",
        SEARCHES_MAX_PAID: "9",
        CHECK_TIMES_FREE: "07:30",
        CHECK_TIMES_PAID: "20:00,07:30,12:15",
        TEXTS_PER_MONTH_PAID: "500",
        TEXTS_GRACE_PAID: "40",
        CARS_MAX_FREE: "1",
        CARS_MAX_OWNER_SMALL: "3",
        CARS_MAX_OWNER_HOUSEHOLD: "8",
        FLEET_VEHICLES_MAX: "25",
      }),
    );
    expect(entitlementsFor("free", settings)).toEqual({
      searchesMax: 2,
      checkTimes: [{ hour: 7, minute: 30 }],
      texting: false,
      textsPerMonth: 500,
      textsGrace: 40,
      comparisons: false,
      redFlags: false,
      carsMax: 1,
      carsCovered: 0,
      outreach: "none",
    });
    const paid = {
      searchesMax: 9,
      checkTimes: [
        { hour: 7, minute: 30 },
        { hour: 12, minute: 15 },
        { hour: 20, minute: 0 },
      ],
      texting: true,
      textsPerMonth: 500,
      textsGrace: 40,
      comparisons: true,
      redFlags: true,
      outreach: "none",
    };
    expect(entitlementsFor("owner_small", settings)).toEqual({
      ...paid,
      carsMax: 3,
      carsCovered: 3,
    });
    expect(entitlementsFor("owner_household", settings)).toEqual({
      ...paid,
      carsMax: 8,
      carsCovered: 8,
    });
    expect(entitlementsFor("fleet", settings)).toEqual({ ...paid, carsMax: 25, carsCovered: 25 });
  });

  it("gives anything that is not one of the paid plans the free plan's limits", () => {
    const settings = loadConfig(env({}));
    for (const plan of ["", "plus", "PLUS", "OWNER_SMALL", "premium", "__proto__", "toString"]) {
      expect(entitlementsFor(plan as Plan, settings), plan).toEqual(
        entitlementsFor("free", settings),
      );
    }
  });

  it("states the plans in their texts from the same settings, so a changed setting cannot make a text false", () => {
    const defaults = loadConfig(env({}));
    // The welcome names the plan from the one constant and says what texting is for.
    expect(nowPaidText("owner_small")).toBe(
      "Welcome to Plus. Text me anytime about your vehicles, a quote, a repair, or your car search.",
    );
    expect(nowPaidText("owner_household")).toBe(
      "Welcome to Family. Text me anytime about your vehicles, a quote, a repair, or your car search.",
    );
    expect(nowPaidText("fleet")).toMatch(/^Welcome to Business\. /);

    // The facts the store reads, with every active search counted as running unless said.
    const facts = (
      active: number,
      paused: number,
      alertsBy: SearchesAtFree["alertsBy"],
      more: Partial<SearchesAtFree> = {},
    ): SearchesAtFree => ({
      active,
      paused,
      running: active,
      alertsBy,
      stillTexts: undefined,
      ended: true,
      ...more,
    });
    const ended = "Your plan has ended, so you're on Free, which doesn't include texting.";
    // No search: only that texting has ended.
    expect(backToFreeText(defaults, facts(0, 0, "mail"))).toBe(ended);
    // One running search and an address: it keeps running, as Free checks, by email.
    expect(backToFreeText(defaults, facts(1, 0, "mail"))).toBe(
      `${ended} Your first search keeps running once a day, with alerts by email.`,
    );
    // More than Free runs, and a paused one: the rest are saved.
    expect(backToFreeText(defaults, facts(3, 1, "mail"))).toBe(
      `${ended} Your first search keeps running once a day, with alerts by email. Your other searches are saved for when you choose a plan again on your account page.`,
    );
    expect(backToFreeText(defaults, facts(2, 0, "mail"))).toMatch(
      / Your other search is saved for when/,
    );
    // No address to email: nothing is promised to run, and every search is saved.
    expect(backToFreeText(defaults, facts(1, 0, "none"))).toBe(
      `${ended} Your search is saved for when you choose a plan again on your account page.`,
    );
    expect(backToFreeText(defaults, facts(2, 1, "none"))).toMatch(
      / Your searches are saved for when/,
    );
    // The oldest search's emails were stopped: the check holds it, so nothing is promised to run.
    expect(backToFreeText(defaults, facts(1, 0, "mail", { running: 0 }))).toBe(
      `${ended} Your search is saved for when you choose a plan again on your account page.`,
    );
    // A live Buying Pass still lets the buyer text, and their alerts go by text.
    expect(backToFreeText(defaults, facts(1, 0, "text", { stillTexts: "pass" }))).toBe(
      "Your plan has ended, so you're on Free. Your Buying Pass still lets you text me. Your first search keeps running once a day, with alerts by text.",
    );
    // A running 90 days of Plus: nothing changes until they end.
    expect(backToFreeText(defaults, facts(3, 1, "text", { stillTexts: "grant" }))).toBe(
      "Your plan has ended. Your 90 days of Plus are still on, and you'll be on Free when they end.",
    );
    // Stripe stopped retrying a failed payment: the subscription is open, so it has not ended.
    expect(backToFreeText(defaults, facts(0, 0, "mail", { ended: false }))).toBe(
      "You're now on Free, which doesn't include texting.",
    );

    const changed = loadConfig(env({ SEARCHES_MAX_FREE: "2", CHECK_TIMES_FREE: "08:00,17:00" }));
    expect(backToFreeText(changed, facts(3, 0, "mail"))).toBe(
      `${ended} Your first two searches keep running twice a day, with alerts by email. Your other search is saved for when you choose a plan again on your account page.`,
    );
    // None of these speaks of the $20-a-month Plus retired on 6 December.
    for (const text of [
      nowPaidText("owner_small"),
      nowPaidText("fleet"),
      backToFreeText(changed, facts(3, 2, "mail")),
    ]) {
      expect(text).not.toMatch(/\$20|a month/);
    }
    expect(backToFreeText(changed, facts(3, 2, "mail"))).not.toMatch(/plus/i);
  });
  it("names each plan from one place", () => {
    expect(PLANS.map(planName)).toEqual(["Free", "Plus", "Family", "Business"]);
    expect(PLANS.map((plan) => PLAN_NAMES.plans[plan])).toEqual(PLANS.map(planName));
    expect(ownerPlanNames("or")).toBe("Plus or Family");
    expect(ownerPlanNames("and")).toBe("Plus and Family");
  });

  it("takes the four owner prices as whole numbers of dollars, by name, with the plan's defaults", () => {
    const defaults = loadConfig(env({}));
    expect([
      defaults.OWNER_SMALL_QUARTER_DOLLARS,
      defaults.OWNER_SMALL_YEAR_DOLLARS,
      defaults.OWNER_HOUSEHOLD_QUARTER_DOLLARS,
      defaults.OWNER_HOUSEHOLD_YEAR_DOLLARS,
    ]).toEqual([30, 90, 50, 150]);
    for (const name of [
      "OWNER_SMALL_QUARTER_DOLLARS",
      "OWNER_SMALL_YEAR_DOLLARS",
      "OWNER_HOUSEHOLD_QUARTER_DOLLARS",
      "OWNER_HOUSEHOLD_YEAR_DOLLARS",
    ] as const) {
      expect(loadConfig(env({ [name]: "199" }))[name]).toBe(199);
      for (const value of ["0", "19.99", "-5", "twenty", "10001"]) {
        expect(() => loadConfig(env({ [name]: value })), `${name}=${value}`).toThrow(
          `these settings are not valid: ${name}`,
        );
      }
      expect(SETTING_NAMES).toContain(name);
    }
    expect(SETTING_NAMES).not.toContain("PLUS_PRICE_DOLLARS");
  });

  it("hands out check times that cannot change the settings", () => {
    const settings = loadConfig(env({}));
    const times = entitlementsFor("owner_small", settings).checkTimes;
    expect(Object.isFrozen(times)).toBe(true);
    expect(() => {
      (times as { hour: number; minute: number }[]).push({ hour: 1, minute: 0 });
    }).toThrow();
    expect(() => {
      (times[0] as { hour: number }).hour = 3;
    }).toThrow();
    expect(settings.CHECK_TIMES_PAID).toEqual([
      { hour: 9, minute: 0 },
      { hour: 18, minute: 0 },
    ]);
    expect(entitlementsFor("owner_small", settings).checkTimes).toHaveLength(2);
  });
});

describe("the plan a buyer has, with a grant", () => {
  const settings = loadConfig(env({}));
  const endsAt = new Date("2027-03-01T00:00:00Z");
  const live = (plan: PaidPlan): BuyerGrant => ({ kind: "live", plan, endsAt });

  it("ranks the four plans from free to fleet, and anything else as free", () => {
    expect(PLANS.map(planRank)).toEqual([0, 1, 2, 3]);
    for (const word of ["plus", "", "__proto__", "hasOwnProperty"]) {
      expect(planRank(word as Plan), word).toBe(0);
    }
  });

  it("is the higher of the stored plan and a live grant's", () => {
    expect(effectivePlan("free")).toBe("free");
    expect(effectivePlan("free", NO_GRANT)).toBe("free");
    expect(effectivePlan("owner_household")).toBe("owner_household");
    expect(effectivePlan("free", live("owner_small"))).toBe("owner_small");
    expect(effectivePlan("owner_small", live("owner_household"))).toBe("owner_household");
    // A grant lower than the stored plan takes nothing away.
    expect(effectivePlan("owner_household", live("owner_small"))).toBe("owner_household");
    expect(effectivePlan("fleet", live("owner_household"))).toBe("fleet");
    expect(effectivePlan("owner_small", live("owner_small"))).toBe("owner_small");
  });

  it("reads a stored word that is no plan as free, and a grant of no plan as none", () => {
    expect(effectivePlan("plus" as Plan)).toBe("free");
    expect(effectivePlan("__proto__" as Plan, live("owner_small"))).toBe("owner_small");
    expect(effectivePlan("free", live("plus" as PaidPlan))).toBe("free");
    expect(effectivePlan("owner_small", live("__proto__" as PaidPlan))).toBe("owner_small");
    expect(effectivePlan("free", { kind: "ended" } as never)).toBe("free");
  });

  it("gives a free buyer with a live grant the granted plan's texting and cars", () => {
    const granted = entitlementsFor(effectivePlan("free", live("owner_small")), settings);
    expect(granted.texting).toBe(true);
    expect(granted.carsCovered).toBe(2);
    expect(granted.carsMax).toBe(5);
    expect(granted).toEqual(entitlementsFor("owner_small", settings));
    const household = entitlementsFor(effectivePlan("free", live("owner_household")), settings);
    expect([household.texting, household.carsCovered]).toEqual([true, 5]);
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

  it("lets Ambaron contact dealers only while a pass is live, on any plan", () => {
    for (const plan of PLANS) {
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
    for (const plan of ["free", "owner_small"] as const) {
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

  it("gives a free buyer with a live pass what a paying buyer has, and covers no car", () => {
    for (const [what, pass, outreach] of passes) {
      const allowed = entitlementsFor("free", settings, pass);
      if (outreach === "pass") {
        expect(allowed, `free, pass ${what}`).toEqual({
          ...PAYING,
          carsMax: 5,
          carsCovered: 0,
          outreach: "pass",
        });
      } else {
        expect(allowed, `free, pass ${what}`).toEqual(FREE);
      }
    }
    for (const plan of ["", "plus", "__proto__"]) {
      const allowed = entitlementsFor(plan as Plan, settings, {
        kind: "live",
        endsAt: later,
        asOf: now,
      });
      expect(
        [
          allowed.texting,
          allowed.comparisons,
          allowed.redFlags,
          allowed.outreach,
          allowed.carsCovered,
        ],
        plan,
      ).toEqual([true, true, true, "pass", 0]);
    }
  });

  it("changes nothing but outreach for a buyer on a paid plan", () => {
    for (const plan of ["owner_small", "owner_household", "fleet"] as const) {
      const { outreach: _none, ...without } = entitlementsFor(plan, settings);
      for (const [what, pass] of passes) {
        const { outreach: _outreach, ...rest } = entitlementsFor(plan, settings, pass);
        expect(rest, `${plan}, pass ${what}`).toEqual(without);
      }
    }
  });
});

describe("what a buyer has, read from the database", () => {
  let database: Database;
  const settings = loadConfig(env({}));

  beforeAll(async () => {
    database = await freshDatabase();
  });

  afterAll(async () => {
    await database.close();
  });

  /** A customer on this stored plan, with a pass row a grant can name. */
  async function buyer(plan: Plan): Promise<{ customerId: string; passId: string }> {
    return systemRun(database.db, async (tx) => {
      const [customer] = await tx
        .insert(customers)
        .values({ plan })
        .returning({ id: customers.id });
      if (!customer) {
        throw new Error("no customer");
      }
      const [pass] = await tx
        .insert(passes)
        .values({
          customerId: customer.id,
          provider: "stand-in",
          providerSessionId: `cs_grant_${randomUUID().replaceAll("-", "")}`,
          offeredAt: new Date(),
        })
        .returning({ id: passes.id });
      if (!pass) {
        throw new Error("no pass");
      }
      return { customerId: customer.id, passId: pass.id };
    });
  }

  async function grant(
    who: { customerId: string; passId: string },
    plan: PaidPlan,
    when: "live" | "ended" | "later",
  ): Promise<void> {
    const [startsAt, endsAt] =
      when === "live"
        ? [sql`now() - interval '1 hour'`, sql`now() + interval '89 days'`]
        : when === "ended"
          ? [sql`now() - interval '100 days'`, sql`now() - interval '10 days'`]
          : [sql`now() + interval '10 days'`, sql`now() + interval '100 days'`];
    await systemRun(database.db, (tx) =>
      tx.insert(planGrants).values({
        customerId: who.customerId,
        plan,
        sourcePassId: who.passId,
        startsAt,
        endsAt,
      }),
    );
  }

  const ask = (customerId: string) =>
    systemRun(database.db, async (tx) => ({
      texting: await textingIn(tx, customerId, settings),
      carsMax: await carsMaxFor(tx, customerId, settings),
      standing: await readStanding(tx, customerId),
    }));

  it("lets a free buyer neither text nor keep more than the free plan's cars", async () => {
    const who = await buyer("free");
    const { texting, carsMax, standing } = await ask(who.customerId);
    expect([texting, carsMax]).toEqual([false, 5]);
    expect(standing).toMatchObject({ stored: "free", plan: "free", grant: NO_GRANT });
  });

  it("lets a buyer on each paid plan text, with the plan's cars", async () => {
    for (const [plan, cars] of [
      ["owner_small", 5],
      ["owner_household", 5],
      ["fleet", 40],
    ] as const) {
      const who = await buyer(plan);
      const { texting, carsMax } = await ask(who.customerId);
      expect([texting, carsMax], plan).toEqual([true, cars]);
    }
  });

  it("gives a free buyer the plan of a live grant, and nothing for a grant ended or not begun", async () => {
    const granted = await buyer("free");
    await grant(granted, "owner_small", "live");
    const now = await ask(granted.customerId);
    expect(now.texting).toBe(true);
    expect(now.carsMax).toBe(5);
    expect(now.standing).toMatchObject({
      stored: "free",
      plan: "owner_small",
      grant: { kind: "live", plan: "owner_small" },
    });

    const ended = await buyer("free");
    await grant(ended, "owner_household", "ended");
    expect(await ask(ended.customerId)).toMatchObject({
      texting: false,
      carsMax: 5,
      standing: { plan: "free", grant: NO_GRANT },
    });

    const later = await buyer("free");
    await grant(later, "owner_household", "later");
    expect(await ask(later.customerId)).toMatchObject({
      texting: false,
      standing: { plan: "free", grant: NO_GRANT },
    });
  });

  it("takes the higher of the stored plan and a live grant for the cars", async () => {
    const settingsMore = loadConfig(env({ CARS_MAX_FREE: "1" }));
    const small = await buyer("owner_small");
    await systemRun(database.db, async (tx) => {
      expect(await carsMaxFor(tx, small.customerId, settingsMore)).toBe(2);
    });
    // A household grant over a stored plan for fewer cars: the grant's five.
    const lifted = await buyer("owner_small");
    await grant(lifted, "owner_household", "live");
    await systemRun(database.db, async (tx) => {
      expect(await carsMaxFor(tx, lifted.customerId, settingsMore)).toBe(5);
    });
    // A grant for fewer cars over a stored household plan takes nothing away.
    const kept = await buyer("owner_household");
    await grant(kept, "owner_small", "live");
    await systemRun(database.db, async (tx) => {
      expect(await carsMaxFor(tx, kept.customerId, settingsMore)).toBe(5);
      expect((await readStanding(tx, kept.customerId))?.plan).toBe("owner_household");
    });
  });

  it("answers the free plan for a customer that is not there", async () => {
    await systemRun(database.db, async (tx) => {
      expect(await textingIn(tx, randomUUID(), settings)).toBe(false);
      expect(await carsMaxFor(tx, randomUUID(), settings)).toBe(5);
      expect(await readStanding(tx, randomUUID())).toBeUndefined();
    });
  });
});
