// Step 4: owner agent (docs/owner-agent.md). The member's tools through the app, end to end: the
// scripted model calls each one in a run the owner's own text started, and code writes every text
// from stored rows and its own arithmetic. Membership and coverage are the app's own answers
// (mayTextFor "wired"): the owner is put on a plan the way billing would leave them. The shop
// search, the caller and the recalls provider are the stand-ins; nothing reaches the network.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import { ownerSavings, shopEstimates } from "../src/db/schema/household.js";
import { vehicleRenewals } from "../src/db/schema/ownership.js";
import { shopCallAsks, shopCalls, shopSearches } from "../src/db/schema/shops.js";
import { householdCars } from "../src/db/schema/vehicles.js";
import type { Plan } from "../src/db/schema.js";
import { customers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { loanFigures, refinanceFigures } from "../src/owner-agent/loan.js";
import { OWNER_AGENT_WORDS as W } from "../src/owner-agent/wording.js";
import { NHTSA_RECALLS_URL } from "../src/owner-alerts/wording.js";
import { bookedTime, SHOP_WORDS } from "../src/shops/wording.js";
import {
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  type TestDatabase,
  toolOutputs,
} from "./helpers.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

type Calls = ReturnType<typeof call>[];
type Step = (outputs: Record<string, unknown>[]) => Calls | undefined;

/**
 * An app whose scripted model makes the calls the test sets for the next text, one a turn, and
 * remembers what each tool answered, so a refusal (which does not end the run) can be read.
 */
function ownerHarness(
  settings: Record<string, string> = {},
  mayTextFor: "wired" | ((customerId: string) => Promise<boolean>) = "wired",
) {
  let step: Step | undefined;
  const answers: Record<string, unknown>[] = [];
  const h = harness(database, {
    settings: { SHOPS: "stand-in", SHOPS_CALLER: "stand-in", CHECK: "stand-in", ...settings },
    mayTextFor,
    script: (request) => {
      const outputs = toolOutputs(request);
      answers.splice(0, answers.length, ...outputs);
      return { toolCalls: step?.(outputs) ?? [] };
    },
  });
  return {
    h,
    answers,
    /** Texts `body`, and has the model make `calls` in order in that run. */
    async say(phone: string, body: string, calls: Calls | (() => Calls) = []): Promise<void> {
      answers.splice(0, answers.length);
      step = (outputs) => {
        const list = typeof calls === "function" ? calls() : calls;
        const next = list[outputs.length];
        return next ? [next] : undefined;
      };
      await h.text(phone, body);
      step = undefined;
    },
  };
}

async function setPlan(h: Harness, customerId: string, plan: Plan): Promise<void> {
  await systemRun(h.ambaron.db, (tx) =>
    tx.update(customers).set({ plan }).where(eq(customers.id, customerId)),
  );
}

/** A member on `plan` with the vehicles given, saved one minute apart in that order. */
async function member(
  h: Harness,
  plan: Plan,
  cars: { modelYear: number; make: string; model: string }[] = [
    { modelYear: 2019, make: "Honda", model: "CR-V" },
  ],
): Promise<{ phone: string; customerId: string; carIds: string[] }> {
  const phone = newPhone();
  await h.text(phone, "hello");
  const scope = await h.scopeFor(phone);
  await setPlan(h, scope.customerId, plan);
  const carIds: string[] = [];
  for (const [index, car] of cars.entries()) {
    const [row] = await scope.run((tx) =>
      tx
        .insert(householdCars)
        .values({
          customerId: scope.customerId,
          ...car,
          entered: "typed",
          createdAt: new Date(h.clock.now().getTime() + index * 60_000),
        })
        .returning({ id: householdCars.id }),
    );
    carIds.push(row?.id ?? "");
  }
  return { phone, customerId: scope.customerId, carIds };
}

const lastText = (h: Harness, phone: string) => h.messaging.bodies(phone).at(-1) ?? "";

describe("members only", () => {
  it("lets no customer on the free plan reach a tool: the members gate answers before any run", async () => {
    const { h, answers, say } = ownerHarness();
    const owner = await member(h, "free");
    await say(owner.phone, "how much have you saved me", [call("savings_tally", {})]);
    expect(answers).toEqual([]);
    expect(h.messaging.bodies(owner.phone).join("\n")).not.toContain("saved you");
  });

  it("refuses each tool in fixed words when the plan is not a member's, and texts nothing", async () => {
    // A test answer lets the run start; the tools read the plan themselves, and it is free.
    const { h, answers, say } = ownerHarness({}, async () => true);
    const owner = await member(h, "free");
    const sent = h.messaging.bodies(owner.phone).length;
    for (const tool of [
      call("check_estimate", {}),
      call("show_shop_quotes", {}),
      call("renewal_dates", {}),
      call("savings_tally", {}),
      call("car_recalls", { car_id: owner.carIds[0] }),
    ]) {
      await say(owner.phone, "help with my car", [tool]);
      expect(answers[0], tool.name).toMatchObject({ ok: false, status: "not_a_member" });
    }
    expect(h.messaging.bodies(owner.phone).length).toBe(sent);
  });
});

describe("check_estimate", () => {
  it("texts the free check's own page on this site", async () => {
    const { h, say } = ownerHarness();
    const owner = await member(h, "owner_small");
    await say(owner.phone, "can you check this estimate the shop gave me", [
      call("check_estimate", {}),
    ]);
    expect(lastText(h, owner.phone)).toBe(W.checkLink("https://ambaron.test/check"));
  });

  it("says it cannot be done while the check is off, and texts nothing", async () => {
    const { h, answers, say } = ownerHarness({ CHECK: "off" });
    const owner = await member(h, "owner_small");
    const sent = h.messaging.bodies(owner.phone).length;
    await say(owner.phone, "check my estimate", [call("check_estimate", {})]);
    expect(answers[0]).toMatchObject({ ok: false });
    expect(h.messaging.bodies(owner.phone).length).toBe(sent);
  });
});

describe("car_recalls", () => {
  it("texts what NHTSA lists for the vehicle's model year, with the lookup, and never says it is clear", async () => {
    const { h, say } = ownerHarness();
    const owner = await member(h, "owner_small");
    h.ambaron.fakeRecalls?.setAnswer({ year: 2019, make: "Honda", model: "CR-V" }, [
      {
        NHTSACampaignNumber: "21V000002",
        ReportReceivedDate: "01/02/2021",
        parkIt: true,
        parkOutSide: false,
      },
      {
        NHTSACampaignNumber: "19V000001",
        ReportReceivedDate: "05/12/2019",
        parkIt: false,
        parkOutSide: false,
      },
    ]);
    await say(owner.phone, "any recalls on my cr-v?", () => [
      call("car_recalls", { car_id: owner.carIds[0] }),
    ]);
    const text = lastText(h, owner.phone);
    expect(text).toContain(W.recallsListed("2019 Honda CR-V", 2));
    expect(text).toContain("21V000002");
    // The warning and the caveat with the lookup's address, each said once, as the last two lines.
    expect(text.split("\n").slice(-2)).toEqual([
      "One of these has a do-not-drive or park-outside warning, so check your VIN soon.",
      `A recall can apply to only some vehicles of a model year. Check your VIN here: ${NHTSA_RECALLS_URL}`,
    ]);
    expect(text.split(NHTSA_RECALLS_URL)).toHaveLength(2);
    expect(text).not.toContain("NHTSA's recall lookup");
    expect(text).not.toMatch(/your (vehicle|car) (has|is affected|is clear)/i);
  });

  it("never reads 'not matched' or no answer as no recalls", async () => {
    const { h, say } = ownerHarness();
    const owner = await member(h, "owner_small", [
      { modelYear: 2017, make: "Madeup", model: "Roadster" },
    ]);
    h.ambaron.fakeRecalls?.setAnswer(
      { year: 2017, make: "Madeup", model: "Roadster" },
      "not_matched",
    );
    await say(owner.phone, "recalls?", () => [call("car_recalls", { car_id: owner.carIds[0] })]);
    expect(lastText(h, owner.phone)).toBe(
      [W.recallsNotMatched("2017 Madeup Roadster"), W.recallsLookup].join("\n"),
    );
  });

  it("answers for every saved vehicle, covered or not", async () => {
    const { h, say } = ownerHarness();
    const owner = await member(h, "owner_small", [
      { modelYear: 2019, make: "Honda", model: "CR-V" },
      { modelYear: 2018, make: "Toyota", model: "Camry" },
      { modelYear: 2016, make: "Ford", model: "F-150" },
    ]);
    // Plus covers two; the third saved is not covered and still gets its recalls.
    await say(owner.phone, "recalls on the ford?", () => [
      call("car_recalls", { car_id: owner.carIds[2] }),
    ]);
    expect(lastText(h, owner.phone)).toContain("2016 Ford F-150");
  });
});

describe("loan_math", () => {
  it("texts code's payment and totals from the owner's own figures", async () => {
    const { h, say } = ownerHarness();
    const owner = await member(h, "owner_small");
    await say(owner.phone, "what would $18,500 at 6.9% for 60 months cost me a month?", () => [
      call("loan_math", {
        car_id: owner.carIds[0],
        amount: "$18,500",
        rate: "6.9",
        months: 60,
        new_rate: null,
        new_months: null,
        fees: null,
      }),
    ]);
    expect(lastText(h, owner.phone)).toBe(
      [W.loanOne(loanFigures(1_850_000, 690, 60)), W.loanCaveat].join("\n"),
    );
  });

  it("texts a refinance beside the loan now, with the longer term and the fees' payback said", async () => {
    const { h, say } = ownerHarness();
    const owner = await member(h, "owner_small");
    await say(
      owner.phone,
      "I owe 14,000 at 9.5% with 36 months left. Would refinancing to 6.4% for 48 months with $300 in fees help?",
      () => [
        call("loan_math", {
          car_id: owner.carIds[0],
          amount: "14,000",
          rate: "9.5",
          months: 36,
          new_rate: "6.4",
          new_months: 48,
          fees: "$300",
        }),
      ],
    );
    const figures = refinanceFigures({
      balanceCents: 1_400_000,
      aprBp: 950,
      months: 36,
      newAprBp: 640,
      newMonths: 48,
      feesCents: 30_000,
    });
    const text = lastText(h, owner.phone);
    expect(text).toContain(W.loanChange(figures.monthlyChangeCents, figures.totalChangeCents));
    expect(text).toContain(W.loanLonger);
    expect(text).toContain(W.loanCaveat);
    expect(figures.breakEvenMonths).not.toBeNull();
  });

  it("refuses a figure that is not in the owner's own messages, and texts nothing", async () => {
    const { h, answers, say } = ownerHarness();
    const owner = await member(h, "owner_small");
    const sent = h.messaging.bodies(owner.phone).length;
    await say(owner.phone, "what would my car loan cost at 6.9% for 60 months?", () => [
      call("loan_math", {
        car_id: owner.carIds[0],
        amount: "$20,000",
        rate: "6.9",
        months: 60,
        new_rate: null,
        new_months: null,
        fees: null,
      }),
    ]);
    expect(answers[0]).toMatchObject({ ok: false, status: "figure_not_in_owners_words" });
    expect(h.messaging.bodies(owner.phone).length).toBe(sent);
  });

  it("refuses a vehicle the plan does not cover", async () => {
    const { h, answers, say } = ownerHarness();
    const owner = await member(h, "owner_small", [
      { modelYear: 2019, make: "Honda", model: "CR-V" },
      { modelYear: 2018, make: "Toyota", model: "Camry" },
      { modelYear: 2016, make: "Ford", model: "F-150" },
    ]);
    await say(owner.phone, "loan on the ford: $9,000 at 7% for 36 months?", () => [
      call("loan_math", {
        car_id: owner.carIds[2],
        amount: "$9,000",
        rate: "7",
        months: 36,
        new_rate: null,
        new_months: null,
        fees: null,
      }),
    ]);
    expect(answers[0]).toMatchObject({ ok: false, status: "vehicle_not_covered" });
  });
});

describe("renewal_dates", () => {
  it("texts the registration and insurance dates the owner saved, soonest first", async () => {
    const { h, say } = ownerHarness();
    const owner = await member(h, "owner_small");
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(vehicleRenewals).values([
        {
          customerId: owner.customerId,
          carId: owner.carIds[0] ?? "",
          kind: "insurance",
          dueOn: "2027-03-01",
        },
        {
          customerId: owner.customerId,
          carId: owner.carIds[0] ?? "",
          kind: "registration",
          dueOn: "2027-01-15",
        },
      ]),
    );
    await say(owner.phone, "when is my insurance due?", [call("renewal_dates", {})]);
    expect(lastText(h, owner.phone)).toBe(
      [
        W.renewalsHead,
        `- ${W.renewalLine("2019 Honda CR-V", "registration", "2027-01-15")}`,
        `- ${W.renewalLine("2019 Honda CR-V", "insurance", "2027-03-01")}`,
        W.renewalsMore,
      ].join("\n"),
    );
  });

  it("says none are saved when there are none", async () => {
    const { h, say } = ownerHarness();
    const owner = await member(h, "owner_small");
    await say(owner.phone, "what renewal dates do you have", [call("renewal_dates", {})]);
    expect(lastText(h, owner.phone)).toBe(W.renewalsNone);
  });
});

describe("the shops' tools and the vehicles a plan covers", () => {
  it("finds shops only for a covered vehicle, by the app's own coverage", async () => {
    const { h, answers, say } = ownerHarness();
    const owner = await member(h, "owner_small", [
      { modelYear: 2019, make: "Honda", model: "CR-V" },
      { modelYear: 2018, make: "Toyota", model: "Camry" },
      { modelYear: 2016, make: "Ford", model: "F-150" },
    ]);
    await say(owner.phone, "find a shop for brakes near 33130", () => [
      call("find_shops", { car_id: owner.carIds[2], job: "brakes", zip: "33130" }),
    ]);
    expect(answers[0]).toMatchObject({ ok: false });
    expect(String(answers[0]?.error)).toMatch(/cover/);
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(shopSearches).where(eq(shopSearches.customerId, owner.customerId)),
      ),
    ).toEqual([]);
    await say(owner.phone, "find a shop for brakes near 33130", () => [
      call("find_shops", { car_id: owner.carIds[0], job: "brakes", zip: "33130" }),
    ]);
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(shopSearches).where(eq(shopSearches.customerId, owner.customerId)),
      ),
    ).toHaveLength(1);
  });
});

describe("quotes, a booking and the year's savings", () => {
  it("shows what shops quoted, books a time in the owner's words, and counts the saving", async () => {
    const { h, answers, say } = ownerHarness();
    const owner = await member(h, "owner_small");
    const shopIds = async () => {
      const [search] = await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(shopSearches).where(eq(shopSearches.customerId, owner.customerId)),
      );
      return (search?.shown ?? []).map((shown) => shown.shopId);
    };
    await say(owner.phone, "find a shop for brake pads near 33130", () => [
      call("find_shops", { car_id: owner.carIds[0], job: "brake pads", zip: "33130" }),
    ]);
    const shown = await shopIds();
    expect(shown).toHaveLength(3);

    // Nothing quoted yet: the owner is told no shop has been called.
    await say(owner.phone, "what did the shops say?", [call("show_shop_quotes", {})]);
    expect(lastText(h, owner.phone)).toBe(W.noCalls);

    await say(owner.phone, "call the first two for a price", () => [
      call("ask_to_call_shops", { shop_ids: shown.slice(0, 2), purpose: "quote", when: null }),
    ]);
    await h.text(owner.phone, "YES");
    const calls = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(shopCalls).where(eq(shopCalls.customerId, owner.customerId)),
    );
    const first = calls.find((one) => one.shopId === shown[0]);
    const results = h.ambaron.shopResults;
    if (!first || !results) {
      throw new Error("no call to the first shop");
    }
    await results.record(first.id, {
      kind: "quoted",
      amountCents: 24_950,
      summary: "Front pads",
      transcriptId: "t-1",
    });

    // The owner's own price elsewhere, taken only from their words.
    await say(owner.phone, "the dealer wanted $400 for that", [
      call("note_estimate", { amount: "$500" }),
    ]);
    expect(answers[0]).toMatchObject({ ok: false, status: "amount_not_in_owners_words" });
    await say(owner.phone, "the dealer wanted $400 for that", [
      call("note_estimate", { amount: "$400" }),
    ]);
    expect(lastText(h, owner.phone)).toBe(W.estimateNoted(40_000, "2019 Honda CR-V", "brake pads"));

    await say(owner.phone, "what did the shops say?", [call("show_shop_quotes", {})]);
    expect(lastText(h, owner.phone)).toBe(
      [
        W.quotesHead("2019 Honda CR-V", "brake pads"),
        W.quotedLine("Example Auto Care", 24_950),
        W.yourEstimate(40_000),
        W.stillCalling(1),
      ].join("\n"),
    );

    // A booking needs a time in the owner's own words.
    await say(owner.phone, "book the first one", () => [
      call("ask_to_call_shops", { shop_ids: [shown[0]], purpose: "book", when: null }),
    ]);
    expect(answers[0]).toMatchObject({ ok: false, status: "book_needs_time" });
    await say(owner.phone, "book the first one", () => [
      call("ask_to_call_shops", { shop_ids: [shown[0]], purpose: "book", when: "Monday at 9" }),
    ]);
    expect(answers[0]).toMatchObject({ ok: false, status: "time_not_in_owners_words" });
    await say(owner.phone, "book the first one for tuesday morning please", () => [
      call("ask_to_call_shops", {
        shop_ids: [shown[0]],
        purpose: "book",
        when: "Tuesday morning",
      }),
    ]);
    const question = lastText(h, owner.phone);
    expect(question).toBe(
      SHOP_WORDS.callQuestion({
        shops: [{ name: "Example Auto Care", phone: "+13055550141" }],
        purpose: "book",
        vehicle: "2019 Honda CR-V",
        job: "brake pads",
        when: "Tuesday morning",
      }),
    );
    expect(question).toContain("Tuesday morning");
    await h.text(owner.phone, "YES");
    const [booking] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(shopCalls)
        .innerJoin(shopCallAsks, eq(shopCallAsks.id, shopCalls.askId))
        .where(eq(shopCallAsks.purpose, "book")),
    );
    expect(booking?.shop_call_asks.bookWhen).toBe("Tuesday morning");
    expect(booking?.shop_calls.job).toBe("brake pads. Preferred time: Tuesday morning");
    const when = "2026-11-17T14:00:00.000Z";
    await results.record(booking?.shop_calls.id ?? "", {
      kind: "booked",
      when,
      summary: "Tuesday at nine",
      transcriptId: "t-2",
    });
    expect(lastText(h, owner.phone)).toContain(
      SHOP_WORDS.booked("Example Auto Care", bookedTime(new Date(when), "America/New_York")),
    );

    // The saving is counted with the booking, once.
    const savings = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(ownerSavings).where(eq(ownerSavings.customerId, owner.customerId)),
    );
    expect(savings).toHaveLength(1);
    expect(savings[0]).toMatchObject({
      baselineCents: 40_000,
      paidCents: 24_950,
      savedCents: 15_050,
    });
    await results.record(booking?.shop_calls.id ?? "", {
      kind: "booked",
      when,
      summary: "Tuesday at nine",
      transcriptId: "t-2",
    });
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(ownerSavings).where(eq(ownerSavings.customerId, owner.customerId)),
      ),
    ).toHaveLength(1);

    await say(owner.phone, "how much have you saved me this year?", [call("savings_tally", {})]);
    expect(lastText(h, owner.phone)).toBe(
      [
        W.savingsHead(2026, 15_050, 1),
        `- ${W.savingsLine({
          job: "brake pads",
          vehicle: "2019 Honda CR-V",
          baselineCents: 40_000,
          shop: "Example Auto Care",
          paidCents: 24_950,
          savedCents: 15_050,
        })}`,
        W.savingsHow,
      ].join("\n"),
    );
    // The estimate is kept as a row of its own, keyed to its text.
    const estimates = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(shopEstimates).where(eq(shopEstimates.customerId, owner.customerId)),
    );
    expect(estimates.map((row) => row.amountCents)).toEqual([40_000]);
  });

  it("counts no saving when the shop booked quoted more than the owner's own price", async () => {
    const { h, say } = ownerHarness();
    const owner = await member(h, "owner_small");
    await say(owner.phone, "find a shop for an oil change near 33130", () => [
      call("find_shops", { car_id: owner.carIds[0], job: "oil change", zip: "33130" }),
    ]);
    const [search] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(shopSearches).where(eq(shopSearches.customerId, owner.customerId)),
    );
    const shopId = search?.shown[0]?.shopId ?? "";
    await say(owner.phone, "call the first for a price", [
      call("ask_to_call_shops", { shop_ids: [shopId], purpose: "quote", when: null }),
    ]);
    await h.text(owner.phone, "YES");
    const results = h.ambaron.shopResults;
    const [quote] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(shopCalls).where(eq(shopCalls.customerId, owner.customerId)),
    );
    await results?.record(quote?.id ?? "", {
      kind: "quoted",
      amountCents: 9_000,
      summary: "Oil change",
      transcriptId: "t-3",
    });
    await say(owner.phone, "jiffy said $80", [call("note_estimate", { amount: "$80" })]);
    await say(owner.phone, "book it for friday afternoon", [
      call("ask_to_call_shops", { shop_ids: [shopId], purpose: "book", when: "friday afternoon" }),
    ]);
    await h.text(owner.phone, "YES");
    const booking = (
      await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(shopCalls).where(eq(shopCalls.customerId, owner.customerId)),
      )
    ).find((one) => one.id !== quote?.id);
    await results?.record(booking?.id ?? "", {
      kind: "booked",
      when: "2026-11-20T19:00:00.000Z",
      summary: "Friday",
      transcriptId: "t-4",
    });
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(ownerSavings).where(eq(ownerSavings.customerId, owner.customerId)),
      ),
    ).toEqual([]);
    await say(owner.phone, "what have you saved me?", [call("savings_tally", {})]);
    expect(lastText(h, owner.phone)).toBe(W.savingsNone(2026));
  });
});
