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
import type { TextStatus, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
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
      if (!kit.mayText(ctx)) {
        return NO_TEXTS_LEFT;
      }
      const early = await ctx.scope.run((tx) => carAndZip(tx, args.listing_id, ctx.clock.now()));
      if (!early) {
        return NOT_THE_BUYERS;
      }
      if (early.row.status === "gone") {
        return NO_LONGER_LISTED;
      }
      const key = ctx.nextKey("out_the_door");
      // Under the buyer's lock, as every tool that reads earlier rows before it writes a text: a
      // second try of the event finds its text by the key and only sends it.
      const done = await ctx.scope.run(
        async (tx): Promise<{ action: ActionRow; told: ToolOutput } | { refused: ToolOutput }> => {
          await lockCustomer(tx, ctx.scope.customerId);
          const now = ctx.clock.now();
          const earlier = await ctx.outbox.findByKey(tx, key);
          const found = await carAndZip(tx, args.listing_id, now);
          if (earlier) {
            // What went out is the stored text, whatever the row says now. Its kind is told from
            // the row as it is, when it is still kept.
            const told = found
              ? whatWentOut(storedCarEstimate(found.row, found.zip, now, args.plate))
              : { note: `Code has texted the buyer the estimate. ${NOT_A_FIGURE}` };
            return { action: earlier, told };
          }
          if (!found) {
            return { refused: NOT_THE_BUYERS };
          }
          if (found.row.status === "gone") {
            return { refused: NO_LONGER_LISTED };
          }
          const estimate = storedCarEstimate(found.row, found.zip, now, args.plate);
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
      return reported(await kit.dispatchText(ctx, done.action), done.told);
    },
  };
  return [outTheDoor];
}
