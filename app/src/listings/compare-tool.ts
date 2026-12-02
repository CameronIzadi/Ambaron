// The tool of the side-by-side comparison (docs/listings.md, "The side-by-side comparison"):
// compare_cars, which texts the buyer two or three of their cars side by side. A tool added here
// is registered by this list alone (ALL_TOOLS in src/agent/tools.ts), and follows AGENTS.md, "New
// tool": this file imports only types from src/agent/tools.ts.
//
// It is a factory of its own, beside the estimate's, because the comparison is about the cars'
// cards (src/listings/compare.ts) and the estimate is one of its lines: so neither file needs the
// other's edits.
//
// Code writes every word and every figure the buyer reads, from the stored rows by the card's own
// functions, and only where entitlementsFor(...).comparisons is true. A buyer whose plan has none
// is texted the Plus offer instead, by billing's own functions, and no car of theirs is read. The
// model is told which cars went out, by id and name, and never a figure of them.

import { inArray } from "drizzle-orm";
import { z } from "zod";
import type { ActionRow } from "../actions/outbox.js";
import type { TextStatus, ToolContext, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { entitlementsFor, type PlanSettings } from "../billing/entitlements.js";
import { LINK_REPLY_FIRST, reportSent, whyNoLink } from "../billing/tools.js";
import { comparisonOfferText, PLAN_LINK } from "../billing/wording.js";
import { idempotencyKey } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { lockCustomer, threadHasOurText } from "../db/queries.js";
import { type ActionStatus, searches } from "../db/schema.js";
import {
  type StoredCarOptions,
  storedCarCardLines,
  storedCarEstimate,
} from "../estimate/listing.js";
import { isKnownDistance } from "../estimate/shipping.js";
import { isForSale } from "../searches/check.js";
import { planOf } from "../searches/store.js";
import { REPLY_FIRST } from "../searches/tools.js";
import { COMPARE_FEWEST, COMPARE_MOST, type ComparedCar, comparisonText } from "./compare.js";
import { type FlagSettings, flagsLine, redFlags } from "./flags.js";
import { type ListingRow, loadListings, numberStillCarries } from "./store.js";
import { carName, comparisonLine } from "./wording.js";

type Args = { listing_ids: string[] };

const NO_TEXTS_LEFT: ToolOutput = {
  ok: false,
  error: "no more texts can go to the buyer in this run. Stop here.",
};
// The same words car_details gives for a car that is not the buyer's, so the model learns one
// answer for one mistake. They name no id.
const NOT_THE_BUYERS: ToolOutput = {
  ok: false,
  error:
    "that is not one of the buyer's cars, or it is no longer kept. Use a listing_id from cars_shown_recently.",
};
const NO_LONGER_LISTED: ToolOutput = {
  ok: false,
  status: "no_longer_listed",
  error:
    "one of those cars is no longer listed, so nothing was compared and nothing was sent. Tell the buyer it is no longer for sale; its status in cars_shown_recently says which.",
};
// send_alert's words for a car named twice. Two rows of the one car (a changed search keeps a
// row of its own) are the same car too.
const NAMED_TWICE: ToolOutput = { ok: false, error: "name each car once." };
const NOT_SET_UP: ToolOutput = {
  ok: false,
  error:
    "the plan's settings are not known in this run, so nothing can be compared. Tell the buyer you cannot do this just now.",
};

const NOT_A_FIGURE =
  "Do not repeat it, and do not type any figure of these cars yourself: no price, no mileage, no estimate and no fee.";

/** On the free plan: why nothing was compared, before what became of the offer. */
const ON_FREE =
  "Side-by-side comparisons are part of Plus, and the buyer is on the free plan, so nothing was compared.";
/** What the model may still do on the free plan, as the rules allow on any plan. */
const OPINION_ALLOWED =
  "You may still give a one-line opinion on the cars in your own words, with no figure of either.";

/**
 * The key of one comparison in one event: the event and the set of cars by their VINs, whatever
 * their order and whatever the call's place in the run, so that one event sends one comparison
 * of the same cars, as out_the_door's breakdown is keyed (breakdownKey). By VIN and not by row
 * id, because one car can have a row under each of two searches (a changed search keeps a row
 * of its own), and the two rows are one car.
 */
export function comparisonKey(eventId: string, vins: readonly string[]): string {
  return idempotencyKey("compare_cars", eventId, ...[...vins].sort());
}

/**
 * The key of the Plus offer compare_cars texts a free buyer: the event alone, so that one event
 * sends the offer once, whichever cars and however many calls.
 */
export function comparisonOfferKey(eventId: string): string {
  return idempotencyKey("compare_cars_plus", eventId);
}

/** The ZIP code of each row's own search, which its card's estimate is made with. */
async function searchZips(tx: Tx, rows: readonly ListingRow[]): Promise<Map<string, string>> {
  const ids = [...new Set(rows.map((row) => row.searchId))];
  const found = await tx
    .select({ id: searches.id, postalCode: searches.postalCode })
    .from(searches)
    .where(inArray(searches.id, ids));
  return new Map(found.map((search) => [search.id, search.postalCode]));
}

/**
 * The totals of the car's full estimate, or null when it has none: worked out by the function the
 * card's line is (storedCarEstimate), and like the card, none rather than a failed text when a
 * stored amount is one the estimator refuses.
 */
function fullEstimateOf(
  row: ListingRow,
  zip: string | undefined,
  now: Date,
  options: StoredCarOptions,
): ComparedCar["fullEstimate"] {
  if (zip === undefined) {
    return null;
  }
  try {
    const estimate = storedCarEstimate(row, zip, now, undefined, options);
    return estimate.available && estimate.coverage === "full"
      ? {
          low: estimate.low,
          high: estimate.high,
          withShipping: estimate.lines.some((line) => line.kind === "shipping"),
          // Shipping is counted for this comparison and this car's distance is not stored: its
          // total may lack a shipping line it should have, so it is not held against another's.
          shippingUnknown:
            options.shippingFromMiles !== undefined && !isKnownDistance(row.distanceMiles),
        }
      : null;
  } catch (error) {
    if (error instanceof RangeError) {
      return null;
    }
    throw error;
  }
}

/**
 * One stored car as the comparison is given it: each line by the function that writes it on the
 * car's card, from the row as stored, the ZIP code of its own search and the moment now. Nothing
 * of it is stored. `options` carries SHIPPING_FROM_MILES as the outbox and out_the_door get it,
 * so for the same stored row and settings a far-away car's block and its card agree about
 * shipping; left out, no block counts shipping, as no card does.
 */
export function comparedCar(
  row: ListingRow,
  zip: string | undefined,
  now: Date,
  flags: FlagSettings | undefined,
  options: StoredCarOptions = {},
): ComparedCar {
  return {
    year: row.year,
    make: row.make,
    model: row.model,
    trim: row.trim,
    // The number the buyer last read on its card, while it still names this car.
    number:
      row.shownSeq !== null && numberStillCarries(row.shownAt, now) ? row.shownSeq : undefined,
    price: row.price,
    miles: row.miles,
    estimateLines: storedCarCardLines(row, zip, now, options),
    fullEstimate: fullEstimateOf(row, zip, now, options),
    similarLine: comparisonLine(row),
    dealerName: row.dealerName,
    distanceMiles: row.distanceMiles,
    flagsLine: flags ? flagsLine(redFlags(row, flags, now)) : null,
  };
}

/** What the model is told after the comparison went out, or did not. */
function reported(status: TextStatus, sent: ToolOutput): ToolOutput {
  switch (status) {
    case "sent":
    case "already_sent":
      return { ok: true, status: "texted", ...sent };
    case "in_progress":
      return { ok: true, status: "in_progress", note: "The text is going out. Do not repeat it." };
    case "unknown":
      return {
        ok: false,
        status: "unknown",
        note: "The text could not be confirmed. The buyer may or may not have it. Do not send it again.",
      };
    default:
      return { ok: false, status: "not_sent", note: "The text did not go out." };
  }
}

/**
 * What the model is told when this comparison is already recorded for the event. It names no
 * car: the text was worked out by an earlier call or try, and only the stored text says what it
 * holds.
 */
const ALREADY_TEXTED: ToolOutput = {
  status: "already_texted",
  note: "Code has already texted the buyer the comparison of these cars in this turn. Do not repeat it, do not type any figure of these cars yourself, and do not call compare_cars again for them now.",
};

/** Makes sure a comparison already recorded is sent, as a retry does, and tells the model so. */
async function alreadyTexted(
  ctx: ToolContext,
  kit: ToolKit,
  earlier: ActionRow,
): Promise<ToolOutput> {
  if (earlier.status === "sent") {
    return { ok: true, ...ALREADY_TEXTED };
  }
  if (!kit.mayText(ctx)) {
    return NO_TEXTS_LEFT;
  }
  return reported(await kit.dispatchText(ctx, earlier), ALREADY_TEXTED);
}

/** What the model is told once the offer has gone out, now or by an earlier call or try. */
const OFFERED: ToolOutput = {
  ok: true,
  status: "plus_offered",
  note: `${ON_FREE} Code has texted the buyer that, with the Plus offer and its link. Do not repeat it, do not write a web address, and do not call upgrade_to_plus as well. ${OPINION_ALLOWED}`,
};

/** What the model is told of the offer from what became of its text, as upgrade_to_plus is. */
function offerReported(status: TextStatus): ToolOutput {
  const said = reportSent(status);
  if (said.ok === true && said.status === "sent") {
    return OFFERED;
  }
  return { ...said, note: `${ON_FREE} ${String(said.note ?? "")}`.trim() };
}

/**
 * A free buyer's answer: the Plus offer, upgrade_to_plus's own words after one sentence, with a
 * checkout made and sealed as upgrade_to_plus makes one, under a key of the event alone. The key
 * is looked up under the buyer's lock before anything is recorded, and an offer already recorded
 * is answered from its real status. Nothing of the cars is read.
 */
async function offerPlus(
  ctx: ToolContext,
  kit: ToolKit,
  settings: PlanSettings,
): Promise<ToolOutput> {
  const key = comparisonOfferKey(ctx.eventId);
  // The offer already recorded in this event is looked up first, under the buyer's lock, and
  // answered from what became of it: the gates below are for a new send only, so a later call in
  // a run that has used up its texts does not say that no offer went out.
  const found = await ctx.scope.run(async (tx) => {
    await lockCustomer(tx, ctx.scope.customerId);
    return {
      earlier: await ctx.outbox.findByKey(tx, key),
      linkable: await threadHasOurText(tx, ctx.conversationId),
    };
  });
  if (found.earlier) {
    return answerFor(ctx, kit, key, found.earlier);
  }
  const refused = await whyNoLink(ctx, kit);
  if (refused) {
    return { ok: false, error: `${ON_FREE} No offer was texted: ${String(refused.error)}` };
  }
  if (!found.linkable) {
    return LINK_REPLY_FIRST;
  }
  // Made before the text is recorded, as upgrade_to_plus makes it: billing answers with the
  // buyer's one payable checkout while it can still be paid, so a second try makes no second one.
  const sealed = await ctx.plans?.sealedCheckout(ctx.scope.customerId, key);
  if (!sealed) {
    return { ok: false, error: `${ON_FREE} No offer was texted: payments are not connected.` };
  }
  const action = await ctx.scope.run(async (tx) => {
    await lockCustomer(tx, ctx.scope.customerId);
    const recorded = await ctx.outbox.findByKey(tx, key);
    return (
      recorded ??
      (
        await kit.recordText(ctx, tx, key, comparisonOfferText(settings), {
          sealed: { [PLAN_LINK]: sealed },
        })
      ).action
    );
  });
  return answerFor(ctx, kit, key, action);
}

/** What a recorded text's stored status says became of it, as a send would report it. */
function textStatusOf(status: ActionStatus): TextStatus {
  switch (status) {
    case "sent":
      return "sent";
    case "unknown":
      return "unknown";
    case "failed":
    case "cancelled":
      return "failed";
    default:
      return "in_progress";
  }
}

/**
 * The model's answer about a recorded offer. One that is settled is answered from its status;
 * one still waiting is sent when the run may still text, and is otherwise left to housekeeping.
 * After a send the action's status is read again, so that a send skipped because another worker
 * holds the text is answered from where the text is now, not from what was read before.
 */
async function answerFor(
  ctx: ToolContext,
  kit: ToolKit,
  key: string,
  action: ActionRow,
): Promise<ToolOutput> {
  if (action.status !== "approved" || !kit.mayText(ctx)) {
    return offerReported(textStatusOf(action.status));
  }
  await kit.dispatchText(ctx, action);
  const now = await ctx.scope.run((tx) => ctx.outbox.findByKey(tx, key));
  return offerReported(textStatusOf(now?.status ?? action.status));
}

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function compareTools(kit: ToolKit): ToolDef<any>[] {
  const compareCars: ToolDef<Args> = {
    name: "compare_cars",
    description:
      "Text the buyer two or three of their cars side by side, with how they differ on price, miles, year and the out-the-door estimate. Use it when the buyer asks to compare their cars or which is the better buy on the numbers. Code writes every figure; on the free plan it texts the Plus offer instead.",
    args: z.strictObject({
      listing_ids: z
        .array(z.uuid())
        .min(COMPARE_FEWEST)
        .max(COMPARE_MOST)
        .describe(
          "The cars to compare, from cars_shown_recently or a tool's answer: two or three.",
        ),
    }),
    trust: ["customer"],
    label: "estimating",
    async run(ctx, args) {
      // An id in any letter case names one row; the key and the order are read from one spelling.
      const ids = args.listing_ids.map((id) => id.toLowerCase());
      if (new Set(ids).size !== ids.length) {
        return NAMED_TWICE;
      }
      const settings = ctx.planSettings;
      if (!settings) {
        return NOT_SET_UP;
      }
      // Everything is decided under the buyer's lock, the plan first: before any car is read,
      // anything is recorded, or a comparison found by its key is sent, so that a buyer who
      // has left Plus is never sent one, not even one recorded while they were on it.
      const done = await ctx.scope.run(
        async (
          tx,
        ): Promise<
          | { action: ActionRow; told: ToolOutput }
          | { earlier: ActionRow }
          | { refused: ToolOutput }
          | { free: true }
        > => {
          await lockCustomer(tx, ctx.scope.customerId);
          const allowed = entitlementsFor(await planOf(tx), settings);
          if (!allowed.comparisons) {
            return { free: true };
          }
          const now = ctx.clock.now();
          const rows = await loadListings(tx, ids, now);
          if (rows.length !== ids.length) {
            return { refused: NOT_THE_BUYERS };
          }
          if (new Set(rows.map((row) => row.vin)).size !== rows.length) {
            return { refused: NAMED_TWICE };
          }
          // Keyed by the cars themselves, so two rows of one car under two searches are not a
          // second comparison of the same cars.
          const key = comparisonKey(
            ctx.eventId,
            rows.map((row) => row.vin),
          );
          const earlier = await ctx.outbox.findByKey(tx, key);
          if (earlier) {
            return { earlier };
          }
          // A check stores the provider's "sold" on a shown row before the alert that tells the
          // buyer settles it as gone, so the provider's word is read as the check reads it.
          if (rows.some((row) => row.status === "gone" || !isForSale(row))) {
            return { refused: NO_LONGER_LISTED };
          }
          if (!kit.mayText(ctx)) {
            return { refused: NO_TEXTS_LEFT };
          }
          // A comparison holds the dealers' names, which come from a listings provider, as a
          // card does, and no text with cars is the first of the buyer's thread (rule 9).
          if (!(await threadHasOurText(tx, ctx.conversationId))) {
            return { refused: REPLY_FIRST };
          }
          const flags = allowed.redFlags ? ctx.flagSettings : undefined;
          const zips = await searchZips(tx, rows);
          const body = comparisonText(
            rows.map((row) =>
              comparedCar(row, zips.get(row.searchId), now, flags, {
                shippingFromMiles: ctx.longDistance?.SHIPPING_FROM_MILES,
              }),
            ),
          );
          // The outbox reads the plan again when it sends: the text needs comparisons.
          const { action } = await kit.recordText(ctx, tx, key, body, { needs: "comparisons" });
          return {
            action,
            told: {
              compared: rows.map((row) => ({ listing_id: row.id, name: carName(row) })),
              note: `Code has texted the buyer these cars side by side, with every figure and how they differ, and that it is not a recommendation. ${NOT_A_FIGURE} You may add one short line of your own.`,
            },
          };
        },
      );
      if ("free" in done) {
        return offerPlus(ctx, kit, settings);
      }
      if ("refused" in done) {
        return done.refused;
      }
      if ("earlier" in done) {
        return alreadyTexted(ctx, kit, done.earlier);
      }
      return reported(await kit.dispatchText(ctx, done.action), done.told);
    },
  };
  return [compareCars];
}
