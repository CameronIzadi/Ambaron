// Step 4: owner agent. The member's tools for the car work a paid plan does (docs/owner-agent.md,
// "The tools"), for a run the owner's own message started (trust "customer"). Registered by this
// list alone (ALL_TOOLS in src/agent/tools.ts, after the shops' tools); this folder imports only
// types from there (AGENTS.md, "New tool").
//
// The model proposes and code decides (rule 1). Every tool that texts writes its words from stored
// rows and code's own arithmetic (src/owner-agent/wording.ts); a figure the owner gave is taken
// only when it stands in their own recent messages (add_car's care, src/vehicles/tools.ts). None is
// marked `acts`: none reaches a shop or anyone but the owner, and none spends for them. Calls to
// shops stay the shops' tools' and the owner's YES (docs/shops.md).
//
// Members only: each asks `textingIn` (Plus, Family, a plan granted by a pass, or a live pass) and
// answers anyone else with one fixed refusal. Work on a vehicle (loan arithmetic) asks also that
// the plan covers it (src/owner-agent/coverage.ts), as the shops' tools do through their seam.
// Recalls are answered for every saved vehicle, since the free alerts email them for every one.

import { and, asc, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { z } from "zod";
import type { ToolContext, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { textingIn } from "../billing/standing.js";
import { idempotencyKey } from "../core/ids.js";
import { shopEstimates } from "../db/schema/household.js";
import { vehicleAlertPrefs, vehicleRenewals } from "../db/schema/ownership.js";
import { shopCallAsks, shopCalls, shopSearches, shops } from "../db/schema/shops.js";
import { householdCars } from "../db/schema/vehicles.js";
import { CAMPAIGNS_SHOWN } from "../owner-alerts/store.js";
import { campaignLine, kindName } from "../owner-alerts/wording.js";
import { bookedTime } from "../shops/wording.js";
import { carName } from "../vehicles/cars.js";
import { isCarCovered } from "./coverage.js";
import {
  amountInWords,
  isTerm,
  loanFigures,
  monthsInWords,
  rateInWords,
  readAmount,
  readRate,
  refinanceFigures,
} from "./loan.js";
import { savingsInYear, usableAmount } from "./savings.js";
import { OWNER_AGENT_WORDS as W } from "./wording.js";

/** What the owner agent's tools are handed beyond the run's own context. */
export interface OwnerAgentContext {
  /**
   * The free check's page on this site, which check_estimate texts: PUBLIC_BASE_URL and /check.
   * Undefined while the check is off (CHECK=off), when the page does not exist.
   */
  checkAddress: string | undefined;
}

const NOT_CONNECTED: ToolOutput = {
  ok: false,
  error:
    "this can't be done from here. Nothing was done. Tell the owner you can't do it right now.",
};

const NOT_A_MEMBER: ToolOutput = {
  ok: false,
  status: "not_a_member",
  error:
    "this comes with a paid plan, which this owner does not have. Nothing was done. Tell them, and offer the plans.",
};

const NOT_ONE_OF_THEIRS: ToolOutput = {
  ok: false,
  error:
    "that is not one of the owner's saved vehicles. Nothing was done. Use a car_id from list_cars, or ask them to add the vehicle first with add_car.",
};

const NOT_COVERED: ToolOutput = {
  ok: false,
  status: "vehicle_not_covered",
  error:
    "the owner's plan does not cover this vehicle for car work. Nothing was done. Tell them their plan covers fewer vehicles than they've saved, and that they can choose which ones on the Vehicles page or move to a plan that covers more.",
};

const CANNOT_TEXT: ToolOutput = {
  ok: false,
  error: "no more texts can go to the owner in this run. Nothing was sent. Stop here.",
};

const NO_SHOP_SEARCH: ToolOutput = {
  ok: false,
  status: "no_shop_search",
  error:
    "the owner has no shop search yet. Nothing was done. Use find_shops first when they want shops for a repair.",
};

/** A text's answer to the model after code sent it. */
function sentNote(status: string, note: string, extra: ToolOutput = {}): ToolOutput {
  return status === "failed"
    ? { ok: false, status: "text_failed", error: "the text could not be sent. Stop here." }
    : { ok: true, status: "sent_to_owner", note, ...extra };
}

/** Whether the owner may use the member's tools now, read in their own scope. */
async function isMember(ctx: ToolContext): Promise<boolean | undefined> {
  const settings = ctx.planSettings;
  if (!settings) {
    return undefined;
  }
  return ctx.scope.run((tx) => textingIn(tx, ctx.scope.customerId, settings));
}

/** "2018 Toyota Camry", as a shop search stored the vehicle. */
function searchVehicle(row: {
  modelYear: number;
  make: string;
  model: string;
  trim: string | null;
}): string {
  return carName(row);
}

/** The owner's newest shop search that was answered, read in their own scope. */
async function lastShopSearch(ctx: ToolContext) {
  return ctx.scope.run(async (tx) => {
    const [row] = await tx
      .select()
      .from(shopSearches)
      .where(and(eq(shopSearches.customerId, ctx.scope.customerId), eq(shopSearches.state, "done")))
      .orderBy(desc(shopSearches.createdAt))
      .limit(1);
    return row;
  });
}

/**
 * The ZIP codes the owner has given: the Vehicles view's and their shop searches'. A loan's amount
 * is never one of them written bare (src/owner-agent/loan.ts, amountInWords).
 */
async function ownersZips(ctx: ToolContext): Promise<string[]> {
  return ctx.scope.run(async (tx) => {
    const prefs = await tx
      .select({ zip: vehicleAlertPrefs.postalCode })
      .from(vehicleAlertPrefs)
      .where(eq(vehicleAlertPrefs.customerId, ctx.scope.customerId));
    const searched = await tx
      .selectDistinct({ zip: shopSearches.zip })
      .from(shopSearches)
      .where(eq(shopSearches.customerId, ctx.scope.customerId));
    return [...prefs, ...searched]
      .map((row) => row.zip)
      .filter((zip): zip is string => typeof zip === "string");
  });
}

type CarArgs = { car_id: string };
type NoArgs = Record<string, never>;
type EstimateArgs = { amount: string };
type LoanArgs = {
  car_id: string;
  amount: string;
  rate: string;
  months: number;
  new_rate?: string | undefined;
  new_months?: number | undefined;
  fees?: string | undefined;
};

/** Records one text of code's words to the owner under its key, and sends it. */
async function textOwner(
  kit: ToolKit,
  ctx: ToolContext,
  key: string,
  body: string,
): Promise<string> {
  const { action } = await ctx.scope.run((tx) => kit.recordText(ctx, tx, key, body));
  return kit.dispatchText(ctx, action);
}

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function ownerAgentTools(kit: ToolKit): ToolDef<any>[] {
  /** The checks every tool here starts with: a member, and a text that may still go. */
  const start = async (ctx: ToolContext): Promise<ToolOutput | undefined> => {
    const member = await isMember(ctx);
    if (member === undefined) {
      return NOT_CONNECTED;
    }
    if (!member) {
      return NOT_A_MEMBER;
    }
    if (!kit.mayText(ctx)) {
      return CANNOT_TEXT;
    }
    return undefined;
  };

  const checkEstimate: ToolDef<NoArgs> = {
    name: "check_estimate",
    description:
      "Text the owner the link to Ambaron's free check, where they upload a photo of a repair estimate or a dealer quote and code checks the math, tax, and fees. Use it when the owner wants an estimate or a quote checked, or sends one as a picture. Code writes and sends the text. After it, say nothing more.",
    args: z.strictObject({}),
    trust: ["customer"],
    label: "cars",
    endsRun: true,
    async run(ctx) {
      const address = ctx.ownerAgent?.checkAddress;
      if (!address) {
        return NOT_CONNECTED;
      }
      const refused = await start(ctx);
      if (refused) {
        return refused;
      }
      const status = await textOwner(
        kit,
        ctx,
        idempotencyKey("owner.check_link", ctx.eventId),
        W.checkLink(address),
      );
      return sentNote(status, "The owner has the link to the check. Say nothing more.");
    },
  };

  const showShopQuotes: ToolDef<NoArgs> = {
    name: "show_shop_quotes",
    description:
      "Text the owner what the shops Ambaron called for their last shop search have said so far: each price quoted and each booking, in code's words, and how many calls are still in progress. Use it when the owner asks what the shops said or how the calls are going. After it, say nothing more.",
    args: z.strictObject({}),
    trust: ["customer"],
    label: "cars",
    endsRun: true,
    async run(ctx) {
      const refused = await start(ctx);
      if (refused) {
        return refused;
      }
      const search = await lastShopSearch(ctx);
      const key = idempotencyKey("owner.shop_quotes", ctx.eventId);
      if (!search) {
        const status = await textOwner(kit, ctx, key, W.noCalls);
        return sentNote(status, "The owner was told no shop has been called. Say nothing more.");
      }
      const found = await ctx.scope.run(async (tx) => {
        const calls = await tx
          .select({
            state: shopCalls.state,
            outcomeKind: shopCalls.outcomeKind,
            outcome: shopCalls.outcome,
            name: shops.name,
            timeZone: shops.timeZone,
          })
          .from(shopCalls)
          .innerJoin(shopCallAsks, eq(shopCallAsks.id, shopCalls.askId))
          .innerJoin(shops, eq(shops.id, shopCalls.shopId))
          .where(
            and(
              eq(shopCalls.customerId, ctx.scope.customerId),
              eq(shopCallAsks.customerId, ctx.scope.customerId),
              eq(shopCallAsks.searchId, search.id),
            ),
          )
          .orderBy(asc(shopCalls.createdAt), asc(shopCalls.id));
        const [estimate] = await tx
          .select({ amountCents: shopEstimates.amountCents })
          .from(shopEstimates)
          .where(
            and(
              eq(shopEstimates.customerId, ctx.scope.customerId),
              eq(shopEstimates.searchId, search.id),
            ),
          )
          .orderBy(desc(shopEstimates.createdAt), desc(shopEstimates.id))
          .limit(1);
        return { calls, estimate };
      });
      const vehicle = searchVehicle(search);
      if (found.calls.length === 0) {
        const status = await textOwner(kit, ctx, key, W.noCalls);
        return sentNote(status, "The owner was told no shop has been called. Say nothing more.");
      }
      const lines: string[] = [];
      for (const call of found.calls) {
        const outcome = (call.outcome ?? {}) as { amountCents?: unknown; when?: unknown };
        if (call.outcomeKind === "quoted") {
          lines.push(W.quotedLine(call.name, usableAmount(outcome.amountCents)));
        } else if (call.outcomeKind === "booked" && typeof outcome.when === "string") {
          const when = Date.parse(outcome.when);
          if (Number.isFinite(when)) {
            lines.push(W.bookedLine(call.name, bookedTime(new Date(when), call.timeZone)));
          }
        }
      }
      const pending = found.calls.filter(
        (call) => call.state === "approved" || call.state === "placing" || call.state === "placed",
      ).length;
      const body = [
        ...(lines.length > 0
          ? [W.quotesHead(vehicle, search.job), ...lines]
          : [W.noQuotesYet(vehicle, search.job)]),
        ...(found.estimate ? [W.yourEstimate(found.estimate.amountCents)] : []),
        ...(pending > 0 ? [W.stillCalling(pending)] : []),
      ].join("\n");
      const status = await textOwner(kit, ctx, key, body);
      return sentNote(status, "The owner has what the shops said so far. Say nothing more.", {
        quotes: lines.length,
        calls_under_way: pending,
      });
    },
  };

  const noteEstimate: ToolDef<EstimateArgs> = {
    name: "note_estimate",
    description:
      "Note the price the owner says they were quoted elsewhere for the job of their last shop search, so that a cheaper shop Ambaron books for them counts toward their savings. Use it only when the owner says what another shop or a dealer quoted them for that job. Pass the amount exactly as they wrote it. Code checks it against their own words and texts the owner what it noted. After it, say nothing more.",
    args: z.strictObject({
      amount: z.string().max(20).describe("The amount as the owner wrote it, e.g. $480 or 1,250."),
    }),
    trust: ["customer"],
    label: "cars",
    endsRun: true,
    async run(ctx, args) {
      const refused = await start(ctx);
      if (refused) {
        return refused;
      }
      const cents = readAmount(args.amount);
      if (cents === undefined || cents >= 10_000_000) {
        return {
          ok: false,
          status: "amount_unreadable",
          error:
            "that is not one amount in dollars. Nothing was noted. Pass it as the owner wrote it, e.g. $480.",
        };
      }
      if (!amountInWords(ctx.buyerWords, cents)) {
        return {
          ok: false,
          status: "amount_not_in_owners_words",
          error:
            "that amount is not in the owner's own messages. Nothing was noted. Ask them what they were quoted, and pass it as they wrote it.",
        };
      }
      const search = await lastShopSearch(ctx);
      if (!search) {
        return NO_SHOP_SEARCH;
      }
      const saidKey = idempotencyKey("owner.estimate", ctx.eventId, search.id, cents);
      await ctx.scope.run((tx) =>
        tx
          .insert(shopEstimates)
          .values({
            customerId: ctx.scope.customerId,
            searchId: search.id,
            amountCents: cents,
            saidKey,
            createdAt: ctx.clock.now(),
          })
          .onConflictDoNothing(),
      );
      const status = await textOwner(
        kit,
        ctx,
        idempotencyKey("owner.estimate_noted", ctx.eventId, search.id, cents),
        W.estimateNoted(cents, searchVehicle(search), search.job),
      );
      return sentNote(status, "The owner was told what was noted. Say nothing more.");
    },
  };

  const carRecalls: ToolDef<CarArgs> = {
    name: "car_recalls",
    description:
      "Text the owner what NHTSA, the federal safety agency, lists as safety recalls for one saved vehicle's model year, make, and model, in code's words, with NHTSA's VIN lookup. It never says whether their own vehicle has a recall open. Use it when the owner asks about recalls on one of their vehicles. After it, say nothing more.",
    args: z.strictObject({
      car_id: z.uuid().describe("The saved vehicle, from list_cars."),
    }),
    trust: ["customer"],
    label: "cars",
    endsRun: true,
    async run(ctx, args) {
      const cars = ctx.cars;
      const recalls = ctx.recalls;
      if (!cars || !recalls) {
        return NOT_CONNECTED;
      }
      const refused = await start(ctx);
      if (refused) {
        return refused;
      }
      const car = (await cars.list(ctx.scope)).find((one) => one.id === args.car_id);
      if (!car) {
        return NOT_ONE_OF_THEIRS;
      }
      const name = kindName(car);
      const found = await recalls.lookUpCampaigns({
        year: car.modelYear,
        make: car.make,
        model: car.model,
      });
      let lines: string[];
      let listed: number | null = null;
      if (found.outcome === "listed" && found.facts.campaigns > 0) {
        listed = found.facts.campaigns;
        const shown = found.list.slice(0, CAMPAIGNS_SHOWN);
        const more = found.list.length - shown.length;
        const warned = found.list.filter((campaign) => campaign.parkWarning).length;
        lines = [
          W.recallsListed(name, found.facts.campaigns),
          W.recallsNewest,
          ...shown.map((campaign) => `- ${campaignLine(campaign)}`),
          ...(more > 0 ? [`- ${W.recallsMore(more)}`] : []),
          ...(warned > 0 ? [W.recallWarning(found.facts.campaigns, warned)] : []),
          W.recallCaveat,
        ];
      } else if (found.outcome === "listed") {
        listed = 0;
        lines = [W.recallsNoneListed(name), W.recallsLookup];
      } else if (found.outcome === "not_matched") {
        lines = [W.recallsNotMatched(name), W.recallsLookup];
      } else {
        lines = [W.recallsNotAsked, W.recallsLookup];
      }
      const status = await textOwner(
        kit,
        ctx,
        idempotencyKey("owner.recalls", ctx.eventId, car.id),
        lines.join("\n"),
      );
      return sentNote(
        status,
        "The owner has what NHTSA lists, in code's words. Say nothing more, and never say whether their own vehicle has a recall.",
        { outcome: found.outcome, listed_for_model_year: listed },
      );
    },
  };

  const loanMath: ToolDef<LoanArgs> = {
    name: "loan_math",
    description:
      "Work out a car loan's monthly payment and total from the owner's own figures, or what refinancing it would change, and text the owner code's figures. Pass each figure exactly as the owner wrote it: the amount (or the balance left), the APR, the months (or months left), and for a refinance the new APR and months and any fees. Code refuses a figure that is not in their own messages. Never a lender's offer. After it, you may add one short sentence in words, with no figure.",
    args: z.strictObject({
      car_id: z.uuid().describe("The saved vehicle the loan is for, from list_cars."),
      amount: z
        .string()
        .max(20)
        .describe(
          "The amount borrowed, or the balance left for a refinance, as the owner wrote it.",
        ),
      rate: z.string().max(10).describe("The APR as the owner wrote it, e.g. 6.9."),
      months: z.number().int().describe("The term in months, or the months left for a refinance."),
      new_rate: z
        .string()
        .max(10)
        .optional()
        .describe("For a refinance only: the new APR as the owner wrote it. Null otherwise."),
      new_months: z
        .number()
        .int()
        .optional()
        .describe("For a refinance only: the new term in months. Null otherwise."),
      fees: z
        .string()
        .max(20)
        .optional()
        .describe(
          "For a refinance only: fees the owner said they'd pay to refinance. Null otherwise.",
        ),
    }),
    trust: ["customer"],
    label: "cars",
    async run(ctx, args) {
      const cars = ctx.cars;
      const settings = ctx.planSettings;
      if (!cars || !settings) {
        return NOT_CONNECTED;
      }
      const refused = await start(ctx);
      if (refused) {
        return refused;
      }
      const car = (await cars.list(ctx.scope)).find((one) => one.id === args.car_id);
      if (!car) {
        return NOT_ONE_OF_THEIRS;
      }
      const covered = await ctx.scope.run((tx) =>
        isCarCovered(tx, ctx.scope.customerId, car.id, settings),
      );
      if (!covered) {
        return NOT_COVERED;
      }
      const notTheirs = (what: string): ToolOutput => ({
        ok: false,
        status: "figure_not_in_owners_words",
        error: `the ${what} is not in the owner's own messages with its unit. Nothing was worked out. Code takes a rate only with a % sign or "APR" beside it, a term only in months or years, and never a ZIP code as an amount. Ask them for it with its unit, and pass it as they wrote it; never work a figure out yourself.`,
      });
      const amount = readAmount(args.amount);
      if (amount === undefined) {
        return notTheirs("amount");
      }
      const zips = await ownersZips(ctx);
      if (!amountInWords(ctx.buyerWords, amount, zips)) {
        return notTheirs("amount");
      }
      const rate = readRate(args.rate);
      if (rate === undefined || !rateInWords(ctx.buyerWords, rate)) {
        return notTheirs("APR");
      }
      if (!isTerm(args.months) || !monthsInWords(ctx.buyerWords, args.months)) {
        return notTheirs("term");
      }
      const refinance = args.new_rate !== undefined || args.new_months !== undefined;
      let body: string;
      if (!refinance) {
        if (args.fees !== undefined) {
          return {
            ok: false,
            status: "fees_only_for_refinance",
            error: "fees go with a refinance only. Nothing was worked out. Leave fees null.",
          };
        }
        const loan = loanFigures(amount, rate, args.months);
        body = [W.loanOne(loan), W.loanCaveat].join("\n");
      } else {
        const newRate = args.new_rate === undefined ? undefined : readRate(args.new_rate);
        if (newRate === undefined || !rateInWords(ctx.buyerWords, newRate)) {
          return notTheirs("new APR");
        }
        const newMonths = args.new_months;
        if (
          newMonths === undefined ||
          !isTerm(newMonths) ||
          !monthsInWords(ctx.buyerWords, newMonths)
        ) {
          return notTheirs("new term");
        }
        let fees = 0;
        if (args.fees !== undefined) {
          const read = readAmount(args.fees);
          if (read === undefined || !amountInWords(ctx.buyerWords, read, zips)) {
            return notTheirs("fees");
          }
          fees = read;
        }
        const figures = refinanceFigures({
          balanceCents: amount,
          aprBp: rate,
          months: args.months,
          newAprBp: newRate,
          newMonths,
          feesCents: fees,
        });
        body = [
          W.loanNow({
            paymentCents: figures.now.paymentCents,
            months: figures.now.months,
            totalCents: figures.now.totalCents,
          }),
          W.loanNew({
            aprBp: newRate,
            months: newMonths,
            paymentCents: figures.next.paymentCents,
            totalCents: figures.nextTotalCents,
            feesCents: fees,
          }),
          W.loanChange(figures.monthlyChangeCents, figures.totalChangeCents),
          ...(figures.longer ? [W.loanLonger] : []),
          ...(figures.breakEvenMonths === "never"
            ? [W.loanNeverBack(fees)]
            : figures.breakEvenMonths === "after_current_loan"
              ? [W.loanPaidOffFirst(fees)]
              : figures.breakEvenMonths !== null
                ? [W.loanBreakEven(fees, figures.breakEvenMonths)]
                : []),
          W.loanCaveat,
        ].join("\n");
      }
      const status = await textOwner(
        kit,
        ctx,
        idempotencyKey(
          "owner.loan",
          ctx.eventId,
          car.id,
          amount,
          rate,
          args.months,
          args.new_rate ?? "",
          args.new_months ?? "",
          args.fees ?? "",
        ),
        body,
      );
      return sentNote(
        status,
        "The owner has code's figures. You may add one short sentence in words, with no figure, and never advise taking a loan or name a lender.",
      );
    },
  };

  const renewalDates: ToolDef<NoArgs> = {
    name: "renewal_dates",
    description:
      "Text the owner the registration and insurance renewal dates they have saved for their vehicles, in code's words. Use it when the owner asks when a renewal is due or what dates they saved. After it, say nothing more.",
    args: z.strictObject({}),
    trust: ["customer"],
    label: "cars",
    endsRun: true,
    async run(ctx) {
      const refused = await start(ctx);
      if (refused) {
        return refused;
      }
      const rows = await ctx.scope.run((tx) =>
        tx
          .select({
            kind: vehicleRenewals.kind,
            dueOn: vehicleRenewals.dueOn,
            modelYear: householdCars.modelYear,
            make: householdCars.make,
            model: householdCars.model,
            trim: householdCars.trim,
          })
          .from(vehicleRenewals)
          .innerJoin(
            householdCars,
            and(
              eq(householdCars.id, vehicleRenewals.carId),
              eq(householdCars.customerId, vehicleRenewals.customerId),
            ),
          )
          .where(
            and(
              eq(vehicleRenewals.customerId, ctx.scope.customerId),
              isNotNull(vehicleRenewals.dueOn),
              inArray(vehicleRenewals.kind, ["registration", "insurance"]),
            ),
          )
          .orderBy(asc(vehicleRenewals.dueOn)),
      );
      const body =
        rows.length === 0
          ? W.renewalsNone
          : [
              W.renewalsHead,
              ...rows.map((row) => `- ${W.renewalLine(carName(row), row.kind, row.dueOn)}`),
              W.renewalsMore,
            ].join("\n");
      const status = await textOwner(kit, ctx, idempotencyKey("owner.renewals", ctx.eventId), body);
      return sentNote(status, "The owner has their saved dates. Say nothing more.", {
        dates: rows.length,
      });
    },
  };

  const savingsTally: ToolDef<NoArgs> = {
    name: "savings_tally",
    description:
      "Text the owner what Ambaron has saved them this calendar year, in code's words: each savings amount code worked out based on a price they told Ambaron and a cheaper shop quote they booked through Ambaron. Use it when the owner asks how much Ambaron has saved them. After it, say nothing more.",
    args: z.strictObject({}),
    trust: ["customer"],
    label: "cars",
    endsRun: true,
    async run(ctx) {
      const refused = await start(ctx);
      if (refused) {
        return refused;
      }
      const year = ctx.clock.now().getUTCFullYear();
      const savings = await ctx.scope.run((tx) => savingsInYear(tx, ctx.scope.customerId, year));
      const total = savings.reduce((sum, one) => sum + one.savedCents, 0);
      const body =
        savings.length === 0
          ? W.savingsNone(year)
          : [
              W.savingsHead(year, total, savings.length),
              ...savings.map(
                (one) =>
                  `- ${W.savingsLine({
                    job: one.job,
                    vehicle: carName(one.vehicle),
                    baselineCents: one.baselineCents,
                    shop: one.shop,
                    paidCents: one.paidCents,
                    savedCents: one.savedCents,
                  })}`,
              ),
              W.savingsHow,
            ].join("\n");
      const status = await textOwner(kit, ctx, idempotencyKey("owner.savings", ctx.eventId), body);
      return sentNote(status, "The owner has the year's savings. Say nothing more.", {
        savings: savings.length,
      });
    },
  };

  return [
    checkEstimate,
    showShopQuotes,
    noteEstimate,
    carRecalls,
    loanMath,
    renewalDates,
    savingsTally,
  ];
}
