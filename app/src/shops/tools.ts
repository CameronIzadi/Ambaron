// The owner's two tools for repair shops (docs/shops.md, "The tools"): find_shops and
// ask_to_call_shops, for a run the owner's own message started (trust "customer"). Registered by
// this list alone (ALL_TOOLS in src/agent/tools.ts); this folder imports only types from there
// (AGENTS.md, "New tool").
//
// The model proposes and code decides (AGENTS.md, rule 1). find_shops takes a saved vehicle by the
// id list_cars gave, the job as the owner wrote it (checked against their own recent messages) and
// a ZIP code only when their own words hold it; code builds the search from stored fields, checks
// every shop, stores them and texts the cards. ask_to_call_shops takes shop ids from the last
// search's cards and a purpose, and records the one fixed question; the calls are approved only by
// the owner's whole-message YES to it (src/shops/call-gate.ts), never by the model. Neither is
// marked `acts`: neither reaches a shop or spends on the owner's behalf. Placing a call does, and
// only the gate does that, on the owner's own YES.

import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { ToolContext, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { idempotencyKey } from "../core/ids.js";
import { searches } from "../db/schema.js";
// Step 4: owner agent.
import { BOOK_WHEN_MAX, cleanWhen, timeInOwnersWords } from "../owner-agent/booking.js";
import type { ShopCallPurpose } from "./caller.js";
import { zipPlace } from "./distance.js";

/** The words a job's check passes over: too common to say what the job is. */
const COMMON_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "my",
  "car",
  "its",
  "it's",
  "this",
  "that",
  "get",
  "got",
  "need",
  "needs",
  "want",
  "some",
  "new",
  "done",
  "fix",
  "fixed",
  "check",
  "checked",
  "replace",
  "replaced",
]);

/**
 * Whether a job stands in the owner's own recent messages: every word of it of three letters or
 * more, but the most common, is a whole word of one of them. So "brake pads" passes for "the brake
 * pads are squealing", and a job the model made up ("transmission flush") does not.
 */
export function jobInOwnersWords(words: readonly string[], job: string): boolean {
  const said = new Set(words.flatMap((message) => message.toLowerCase().match(/[a-z0-9]+/g) ?? []));
  const wanted = (job.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(
    (word) => word.length >= 3 && !COMMON_WORDS.has(word),
  );
  return wanted.length > 0 && wanted.every((word) => said.has(word));
}

/** Whether a five-digit ZIP code stands in the owner's own recent messages as a number of its own. */
export function zipInOwnersWords(words: readonly string[], zip: string): boolean {
  return words.some((message) => new RegExp(`(^|\\D)${zip}(\\D|$)`).test(message));
}

const NOT_CONNECTED: ToolOutput = {
  ok: false,
  error:
    "repair shops cannot be searched from here. Nothing was searched. Tell the owner you can't look for shops right now.",
};

const NOT_ONE_OF_THEIRS: ToolOutput = {
  ok: false,
  error:
    "that is not one of the owner's saved vehicles. Use a car_id from list_cars, or ask them to add the vehicle first with add_car.",
};

const NOT_A_MEMBER: ToolOutput = {
  ok: false,
  status: "not_a_member",
  error:
    "looking for shops and calling them comes with a paid plan, which this owner does not have. Nothing was searched. Tell them, and offer the plans.",
};

const NOT_COVERED: ToolOutput = {
  ok: false,
  status: "vehicle_not_covered",
  error:
    "the owner's plan does not cover this vehicle for shop calls. Nothing was searched. Tell them their plan covers fewer vehicles than they've saved, and that they can choose which ones on the Vehicles page or move to a plan that covers more.",
};

const JOB_NOT_THEIRS: ToolOutput = {
  ok: false,
  status: "job_not_in_owners_words",
  error:
    'the job is not in the owner\'s own words. Nothing was searched. Pass the job in a few of the words they used (for example "brake pads"), or ask them what the vehicle needs.',
};

const NO_ZIP: ToolOutput = {
  ok: false,
  status: "zip_needed",
  error:
    "no ZIP code to search near: the owner has not given one in their messages and has no saved search with one. Nothing was searched. Ask them for the ZIP code to search near.",
};

const ZIP_NOT_THEIRS: ToolOutput = {
  ok: false,
  status: "zip_not_in_owners_words",
  error:
    "that ZIP code is not in the owner's own messages. Nothing was searched. Leave zip empty to use the one on file, or ask them for it.",
};

const CANNOT_TEXT: ToolOutput = {
  ok: false,
  error: "no more texts can go to the owner in this run. Nothing was searched. Stop here.",
};

/** A text's answer to the model after code sent it. */
function sentNote(status: string, note: string, extra: ToolOutput = {}): ToolOutput {
  return status === "failed"
    ? { ok: false, status: "text_failed", error: "the text could not be sent. Stop here." }
    : { ok: true, status: "sent_to_owner", note, ...extra };
}

type FindArgs = { car_id: string; job: string; zip?: string | undefined };
type AskArgs = {
  shop_ids: string[];
  purpose: ShopCallPurpose;
  // Step 4: owner agent. The owner's own time for a booking (src/owner-agent/booking.ts).
  when?: string | undefined;
};

/** The owner's ZIP code on file: the newest of their saved searches. Read in their own scope. */
async function zipOnFile(ctx: ToolContext): Promise<string | undefined> {
  return ctx.scope.run(async (tx) => {
    const [row] = await tx
      .select({ zip: searches.postalCode })
      .from(searches)
      .where(and(eq(searches.customerId, ctx.scope.customerId)))
      .orderBy(desc(searches.createdAt))
      .limit(1);
    return row?.zip;
  });
}

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function shopTools(kit: ToolKit): ToolDef<any>[] {
  const findShops: ToolDef<FindArgs> = {
    name: "find_shops",
    description:
      "Look for car repair shops near the owner for one of their saved vehicles and a job, and text them the shops as cards, each with its link. Code builds the search, checks every shop's number, keeps the nearest few, and sends the text itself, ending with a question about calling them. Use it only when the owner asks for a shop or a mechanic for a repair or service. After it, say nothing more: the text is sent.",
    args: z.strictObject({
      car_id: z.uuid().describe("The saved vehicle, from list_cars."),
      job: z
        .string()
        .max(120)
        .describe("The repair or service in a few of the owner's own words, e.g. brake pads."),
      zip: z
        .string()
        .max(10)
        .optional()
        .describe(
          "A five-digit ZIP code only when the owner wrote one to search near. Null to use the one on file.",
        ),
    }),
    trust: ["customer"],
    label: "cars",
    endsRun: true,
    async run(ctx, args) {
      const shops = ctx.shops;
      const cars = ctx.cars;
      if (!shops || !cars) {
        return NOT_CONNECTED;
      }
      if (!kit.mayText(ctx)) {
        return CANNOT_TEXT;
      }
      const job = args.job
        .replace(/[\p{Cc}\p{Cf}]/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (job.length < 3 || !jobInOwnersWords(ctx.buyerWords, job)) {
        return JOB_NOT_THEIRS;
      }
      const car = (await cars.list(ctx.scope)).find((one) => one.id === args.car_id);
      if (!car) {
        return NOT_ONE_OF_THEIRS;
      }
      const customerId = ctx.scope.customerId;
      const allowed = await ctx.scope.run(async (tx) => ({
        member: await shops.mayUse(tx, customerId),
        covered: await shops.coveredCar(tx, customerId, car.id),
      }));
      if (!allowed.member) {
        return NOT_A_MEMBER;
      }
      if (!allowed.covered) {
        return NOT_COVERED;
      }
      const given =
        typeof args.zip === "string" && args.zip.trim() !== "" ? args.zip.trim() : undefined;
      if (
        given !== undefined &&
        (!/^\d{5}$/.test(given) || !zipInOwnersWords(ctx.buyerWords, given))
      ) {
        return ZIP_NOT_THEIRS;
      }
      const zip = given ?? (await zipOnFile(ctx));
      if (!zip || !zipPlace(zip)) {
        return NO_ZIP;
      }
      const found = await shops.findShops({
        customerId,
        claim: ctx.scope.claim,
        // One search for this text, this vehicle, this job and this ZIP: a second try asks nobody.
        searchKey: idempotencyKey("shop.search", ctx.eventId, car.id, job.toLowerCase(), zip),
        carId: car.id,
        vehicle: { modelYear: car.modelYear, make: car.make, model: car.model, trim: car.trim },
        job,
        zip,
        text: { conversationId: ctx.conversationId, runId: ctx.runId },
      });
      if (found.kind === "no_zip") {
        return NO_ZIP;
      }
      if (found.kind === "capped") {
        return {
          ok: false,
          status: "search_limit_reached",
          error:
            found.which === "customer"
              ? "the owner has searched for shops as often as they can today. Nothing was searched. Tell them they can ask again tomorrow."
              : "shop searches are paused for today. Nothing was searched. Tell the owner you can't look for shops right now and to ask again later.",
        };
      }
      const status = found.text ? await kit.dispatchText(ctx, found.text) : "failed";
      if (found.kind === "failed") {
        return sentNote(status, "The owner was told the search did not work. Say nothing more.", {
          searched: false,
        });
      }
      return sentNote(
        status,
        found.shown.length > 0
          ? "The owner has the shops' cards and a question about calling them. Say nothing more. When they name shops to call, use ask_to_call_shops with these shop_ids."
          : "The owner was told no shop could be checked. Say nothing more.",
        {
          shops: found.shown.map((shop) => ({
            shop_id: shop.shopId,
            place: shop.place,
            name: shop.name,
          })),
        },
      );
    },
  };

  const askToCall: ToolDef<AskArgs> = {
    name: "ask_to_call_shops",
    description:
      "Ask the owner to approve calls to shops from the last cards they were sent, for a price or to book a time. Code texts one fixed question naming each shop and its number, what the call is for, and what will be shared; only the owner's reply YES to it lets any call be made. Use it only when the owner says which shops to call. After it, say nothing more: the question is sent.",
    args: z.strictObject({
      shop_ids: z
        .array(z.uuid())
        .min(1)
        .max(5)
        .describe(
          "The shops to call, by shop_id from find_shops or from last_shop_search in the note, in the owner's order.",
        ),
      purpose: z
        .enum(["quote", "book", "confirm_open"])
        .describe(
          "quote to ask for a price, book to book a time, confirm_open to check they are open and take the job.",
        ),
      // Step 4: owner agent.
      when: z
        .string()
        .max(80)
        .optional()
        .describe(
          "For book only: the day or time the owner asked for, in their own words, e.g. Tuesday morning. Null for quote and confirm_open.",
        ),
    }),
    trust: ["customer"],
    label: "cars",
    endsRun: true,
    async run(ctx, args) {
      const shops = ctx.shops;
      if (!shops) {
        return NOT_CONNECTED;
      }
      if (!kit.mayText(ctx)) {
        return CANNOT_TEXT;
      }
      const customerId = ctx.scope.customerId;
      if (!(await ctx.scope.run((tx) => shops.mayUse(tx, customerId)))) {
        return NOT_A_MEMBER;
      }
      const shopIds = [...new Set(args.shop_ids)];
      // Step 4: owner agent. A booking names the owner's own time, which code's question shows
      // them before their YES; any other purpose takes none (docs/owner-agent.md, "Booking a time").
      const when =
        typeof args.when === "string" && cleanWhen(args.when) !== "" ? cleanWhen(args.when) : null;
      if (args.purpose === "book") {
        if (when === null) {
          return {
            ok: false,
            status: "book_needs_time",
            error:
              "a booking needs the day or time the owner wants. Nothing was asked. Ask them when they'd like to bring the vehicle in, then call again with when in their words.",
          };
        }
        if (when.length > BOOK_WHEN_MAX || !timeInOwnersWords(ctx.buyerWords, when)) {
          return {
            ok: false,
            status: "time_not_in_owners_words",
            error:
              "that time is not in the owner's own words. Nothing was asked. Pass the day or time as they wrote it, in a few words, or ask them when they'd like to come in.",
          };
        }
      }
      const asked = await shops.askToCall({
        customerId,
        claim: ctx.scope.claim,
        runId: ctx.runId,
        conversationId: ctx.conversationId,
        askKey: idempotencyKey(
          "shop.ask",
          ctx.eventId,
          args.purpose,
          ...shopIds,
          // Step 4: owner agent. A booking's time is part of what is asked.
          ...(args.purpose === "book" && when ? [`when:${when.toLowerCase()}`] : []),
        ),
        shopIds,
        purpose: args.purpose,
        // Step 4: owner agent.
        bookWhen: args.purpose === "book" ? when : null,
      });
      if (asked.kind === "refused") {
        const errors: Record<typeof asked.why, string> = {
          no_search:
            "the owner has no shop cards to call from. Nothing was asked. Use find_shops first.",
          not_shown:
            "those are not shops from the owner's last cards. Nothing was asked. Use shop_ids from the last find_shops.",
          other_question:
            "another question that a YES answers is waiting for the owner. Nothing was asked. Let them answer it first, then offer the calls again.",
          capped:
            "those calls would pass the owner's limit on shop calls for now. Nothing was asked. Tell them they can ask again later.",
          not_callable:
            "one of those shops can't be called (it asked not to be, its number was wrong, or it has closed). Nothing was asked. Offer the others.",
        };
        return { ok: false, status: asked.why, error: errors[asked.why] };
      }
      const status = await kit.dispatchText(ctx, asked.question);
      return sentNote(
        status,
        "The owner has the question. No call is made unless they reply YES. Say nothing more.",
      );
    },
  };

  return [findShops, askToCall];
}
