// The tools of the out-the-door estimate (docs/estimate.md, "The card and the tool"): today one,
// out_the_door, which texts the buyer the items behind the line on a card. A tool added here is
// registered by this list alone (ALL_TOOLS in src/agent/tools.ts), and follows AGENTS.md, "New
// tool": this folder imports only types from src/agent/tools.ts.
//
// Code works out every figure and writes every word the buyer reads (src/estimate/wording.ts).
// The model is told what kind of estimate went out and what it assumed, as codes, and never an
// amount: it cannot repeat or change a figure it was not given.

import { eq } from "drizzle-orm";
import { z } from "zod";
import type { ActionRow } from "../actions/outbox.js";
import type { TextStatus, ToolContext, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { idempotencyKey } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { searches } from "../db/schema.js";
import { type ListingRow, loadListings } from "../listings/store.js";
import { carName } from "../listings/wording.js";
import { storedCarEstimate } from "./listing.js";
import type { OutTheDoorEstimate } from "./types.js";
import { breakdownText } from "./wording.js";

type Args = { listing_id: string; plate?: "moved" | "none" | undefined };

const NO_TEXTS_LEFT: ToolOutput = {
  ok: false,
  error: "no more texts can go to the buyer in this run. Stop here.",
};
// The same words car_details gives for a car that is not the buyer's, so the model learns one
// answer for one mistake.
const NOT_THE_BUYERS: ToolOutput = {
  ok: false,
  error:
    "that is not one of the buyer's cars, or it is no longer kept. Use a listing_id from cars_shown_recently.",
};
const NO_LONGER_LISTED: ToolOutput = {
  ok: false,
  status: "no_longer_listed",
  error:
    "that car is no longer listed, so there is nothing to estimate and nothing was sent. Tell the buyer it is no longer for sale.",
};

const NOT_A_FIGURE =
  "Do not repeat them, and do not type any figure of it yourself: no total, no tax and no fee.";

/** The car and the ZIP code of its own search, read in the buyer's scope. */
async function carAndZip(
  tx: Tx,
  listingId: string,
  now: Date,
): Promise<{ row: ListingRow; zip: string } | undefined> {
  const [row] = await loadListings(tx, [listingId], now);
  if (!row) {
    return undefined;
  }
  const [search] = await tx
    .select({ postalCode: searches.postalCode })
    .from(searches)
    .where(eq(searches.id, row.searchId))
    .limit(1);
  return search ? { row, zip: search.postalCode } : undefined;
}

/** What the model is told of the estimate code texted: its kind and its assumptions, as codes. */
function whatWentOut(estimate: OutTheDoorEstimate): ToolOutput {
  if (!estimate.available) {
    return {
      coverage: null,
      reason: estimate.reason,
      note: `Code has texted the buyer, in fixed words, why there is no estimate for this car. ${NOT_A_FIGURE}`,
    };
  }
  return {
    coverage: estimate.coverage,
    assumptions: [...estimate.assumptions],
    note: `Code has texted the buyer every item of the estimate and its total, with what it leaves out and that it is not the dealer's quote. ${NOT_A_FIGURE}`,
  };
}

/**
 * The key of a car's breakdown in one event: the event and the car alone, as an alert's text is
 * keyed from its event (alertTextKey), so it is the same for every call and every try of the
 * event, and for any plate.
 */
export function breakdownKey(eventId: string, listingId: string): string {
  return idempotencyKey("out_the_door", eventId, listingId);
}

/**
 * What the model is told when this car's breakdown is already recorded for the event. It names
 * no kind and no assumption: the text was worked out by an earlier call or try, perhaps with
 * another plate or from a row that has since run out, and only the stored text says what it holds.
 */
const ALREADY_TEXTED: ToolOutput = {
  status: "already_texted",
  note: "Code has already texted the buyer this car's estimate in this turn. Do not repeat it, do not type any figure of it yourself, and do not call out_the_door again for this car now.",
};

/** Makes sure a breakdown already recorded is sent, as a retry does, and tells the model so. */
async function alreadyTexted(
  ctx: ToolContext,
  kit: ToolKit,
  earlier: ActionRow,
): Promise<ToolOutput> {
  if (earlier.status === "sent") {
    // Nothing is left to send, so the run's count of texts is not touched.
    return { ok: true, ...ALREADY_TEXTED };
  }
  if (!kit.mayText(ctx)) {
    return NO_TEXTS_LEFT;
  }
  return reported(await kit.dispatchText(ctx, earlier), ALREADY_TEXTED);
}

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

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function estimateTools(kit: ToolKit): ToolDef<any>[] {
  const outTheDoor: ToolDef<Args> = {
    name: "out_the_door",
    description:
      "Text the buyer what one of their cars would cost out the door, item by item: the price, the dealer's fee, each tax, title and registration, and the total, with what it leaves out. Use it when the buyer asks what a car would cost out the door or with tax, or what is in the estimate on its card. Code works out and writes every figure, so do not repeat them afterwards.",
    args: z.strictObject({
      listing_id: z.uuid().describe("The car, from cars_shown_recently or a tool's answer."),
      plate: z
        .enum(["moved", "none"])
        .optional()
        .describe(
          "moved when the buyer has said they have a licence plate to move to the car, none when they have said they have no plate. Null when they have not said.",
        ),
    }),
    trust: ["customer"],
    label: "estimating",
    async run(ctx, args) {
      // One breakdown per car per event, whatever the call's place in the run and whatever the
      // plate: a second call, or a replay of the event with another plate, finds the text by this
      // key and claims nothing about it.
      const key = breakdownKey(ctx.eventId, args.listing_id);
      const early = await ctx.scope.run(async (tx) => {
        const earlier = await ctx.outbox.findByKey(tx, key);
        return earlier
          ? { earlier }
          : { car: await carAndZip(tx, args.listing_id, ctx.clock.now()) };
      });
      if ("earlier" in early && early.earlier) {
        return alreadyTexted(ctx, kit, early.earlier);
      }
      if (!kit.mayText(ctx)) {
        return NO_TEXTS_LEFT;
      }
      if (!("car" in early) || !early.car) {
        return NOT_THE_BUYERS;
      }
      if (early.car.row.status === "gone") {
        return NO_LONGER_LISTED;
      }
      // Under the buyer's lock, as every tool that reads earlier rows before it writes a text.
      const done = await ctx.scope.run(
        async (
          tx,
        ): Promise<
          { action: ActionRow; told: ToolOutput } | { earlier: ActionRow } | { refused: ToolOutput }
        > => {
          await lockCustomer(tx, ctx.scope.customerId);
          const earlier = await ctx.outbox.findByKey(tx, key);
          if (earlier) {
            return { earlier };
          }
          const now = ctx.clock.now();
          const found = await carAndZip(tx, args.listing_id, now);
          if (!found) {
            return { refused: NOT_THE_BUYERS };
          }
          if (found.row.status === "gone") {
            return { refused: NO_LONGER_LISTED };
          }
          // The row's own stored distance and the setting, as the card is worked out, so for the
          // same stored row and settings the breakdown agrees with the card on whether shipping
          // applies and on its band; its total is the card's only with the same plate (a card
          // never knows it) and the same instant's rates. It is the row as stored now: a check
          // that refreshed the car's price, fees or distance since the card was sent can give a
          // breakdown that differs from it, with shipping where the card had none or none where
          // it had some.
          const estimate = storedCarEstimate(found.row, found.zip, now, args.plate, {
            shippingFromMiles: ctx.longDistance?.SHIPPING_FROM_MILES,
          });
          const body = breakdownText(estimate, {
            carName: carName(found.row),
            buyerZip: found.zip,
            asOf: now,
          });
          const { action } = await kit.recordText(ctx, tx, key, body);
          return { action, told: whatWentOut(estimate) };
        },
      );
      if ("refused" in done) {
        return done.refused;
      }
      if ("earlier" in done) {
        return alreadyTexted(ctx, kit, done.earlier);
      }
      return reported(await kit.dispatchText(ctx, done.action), done.told);
    },
  };
  return [outTheDoor];
}
