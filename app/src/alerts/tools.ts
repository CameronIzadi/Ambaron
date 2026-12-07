// The two tools of an alert run: send_alert and send_nothing. docs/alerts.md is the contract.
//
// Both are for an alert run only (trust ["alert"]): toolsFor("alert") offers exactly the
// tools that list "alert", and no tool of a buyer's run lists it. Neither is marked `acts`:
// each texts the buyer or settles rows, and reaches nobody else. Either ends the run once it
// answers ok (`endsRun`). The model gives listing ids and words; it never names a search or a
// customer, and an id is taken only if it is an item of this run's event as code checked it
// (ToolContext.alert). Nothing here imports the code of src/agent/tools.ts, only its types.

import { z } from "zod";
import { allowAlert } from "../agent/policy.js";
import type { ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { lockCustomer } from "../db/queries.js";
import { customers } from "../db/schema.js";
import { loadListings } from "../listings/store.js";
import { loadSearch } from "../searches/store.js";
import { alertTextKey } from "../timers/unasked.js";
import { heldNow, mailHeldNow, settleLeftOut, standingItems } from "./rows.js";
import { ALERT_MESSAGE_MAX, alertMessage, NOTHING_REASON_MAX } from "./wording.js";

/** The most cars one alert carries. */
export const MOST_ALERT_CARS = 3;

const NOT_AN_ALERT_RUN: ToolOutput = {
  ok: false,
  error: "this tool is for an alert run only.",
};

const ALREADY: ToolOutput = {
  ok: false,
  error: "this check's alert has already been decided. Nothing more is done for it.",
};

const CHANGED: ToolOutput = {
  ok: false,
  error:
    "nothing of this check can be sent now: its search or its cars have changed since it began. Send nothing.",
};

/** What the model is told when an alert was held by the limits: nothing went, and the run is over. */
function heldOutput(why: string): ToolOutput {
  return {
    ok: true,
    status: "held",
    note: `Nothing was sent: ${why}. The cars are offered again by a later check. The run is over.`,
  };
}

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function alertTools(kit: ToolKit): ToolDef<any>[] {
  const sendAlert: ToolDef<{ listing_ids: string[]; message: string }> = {
    name: "send_alert",
    description:
      "Text the buyer about one to three cars from this check, best first. Code writes each car's card, with its photo and every figure, from the stored listing. Your message goes after the cards: short and plain, with no numbers, prices, links or car facts. Ends the run.",
    args: z.object({
      listing_ids: z
        .array(z.uuid())
        .min(1)
        .max(MOST_ALERT_CARS)
        .describe("The listing ids of the cars to send, from this check's note, best first."),
      message: z.string().trim().min(1).max(ALERT_MESSAGE_MAX),
    }),
    trust: ["alert"],
    label: "alerting",
    endsRun: true,
    async run(ctx, args) {
      const facts = ctx.alert;
      const grant = allowAlert(ctx.trust);
      if (!facts || !grant) {
        return NOT_AN_ALERT_RUN;
      }
      if (new Set(args.listing_ids).size !== args.listing_ids.length) {
        return { ok: false, error: "name each car once." };
      }
      if (args.listing_ids.some((id) => !facts.items.some((item) => item.listingId === id))) {
        return {
          ok: false,
          error:
            "a listing id is not one of the cars of this check. Use only the listing ids in this check's note.",
        };
      }
      const now = ctx.clock.now();
      const decided = await ctx.scope.run(async (tx) => {
        await lockCustomer(tx, ctx.scope.customerId);
        if (await ctx.outbox.findByKey(tx, alertTextKey(ctx.eventId))) {
          return { kind: "already" as const };
        }
        // The limits again, at the moment the text would be written.
        const [buyer] = await tx
          .select({ unaskedOffAt: customers.unaskedOffAt, timezone: customers.timezone })
          .from(customers)
          .limit(1);
        if (!buyer || buyer.unaskedOffAt) {
          return { kind: "held" as const, why: "the buyer has turned alerts off" };
        }
        // By email, the email's own limits: quiet hours and pacing are a text's.
        const byEmail = facts.channel === "mail";
        const held = byEmail
          ? await mailHeldNow(
              tx,
              {
                customerId: ctx.scope.customerId,
                searchId: facts.searchId,
                timezone: buyer.timezone,
                now,
              },
              facts.limits,
            )
          : await heldNow(
              tx,
              { customerId: ctx.scope.customerId, timezone: buyer.timezone, now },
              facts.limits,
            );
        if (held) {
          return {
            kind: "held" as const,
            why:
              held === "quiet hours"
                ? "it is the buyer's quiet hours"
                : held === "daily cap"
                  ? "the buyer has had today's alerts"
                  : held === "mail stopped"
                    ? "the buyer has stopped these emails"
                    : "the buyer has not answered recent texts, so alerts are paced",
          };
        }
        const search = await loadSearch(tx, facts.searchId);
        const rows = await loadListings(
          tx,
          facts.items.map((item) => item.listingId),
          now,
        );
        const standing =
          search?.status === "active"
            ? standingItems(facts.items, rows, facts.searchId, facts.limits)
            : [];
        const chosen = args.listing_ids.map((id) => standing.find((item) => item.listingId === id));
        if (chosen.some((item) => item === undefined)) {
          return { kind: "changed" as const };
        }
        const picked = chosen.filter((item) => item !== undefined);
        const message = alertMessage(
          args.message,
          picked.map((item) => item.kind),
        );
        // An email alert (docs/alerts.md, "Alerts by email"): the message is its opening line, and
        // the outbox writes the email and its cards from the stored rows when it is sent, under
        // the same key a text alert has, so an event records one alert whichever way it goes.
        const { action } = byEmail
          ? await ctx.outbox.record(tx, {
              customerId: ctx.scope.customerId,
              runId: ctx.runId,
              kind: "mail.send",
              idempotencyKey: alertTextKey(ctx.eventId),
              payload: {
                kind: "alert",
                searchId: facts.searchId,
                lead: message.body,
                cars: picked.map((item) => item.listingId),
                unasked: true,
              },
              status: "approved",
              grant,
            })
          : await ctx.outbox.record(tx, {
              customerId: ctx.scope.customerId,
              runId: ctx.runId,
              kind: "message.send",
              idempotencyKey: alertTextKey(ctx.eventId),
              payload: {
                // The buyer's thread, as the alert runner found it for this run.
                conversationId: ctx.conversationId,
                body: message.body,
                notice: true,
                // The buyer did not ask for it: the outbox checks the limits again when it sends,
                // and the day's cap counts it.
                unasked: true,
                // The cars by their stored rows, in the model's order. Code writes their cards
                // when the text is sent, and settles them in the step that records it as sent.
                cars: {
                  items: picked.map((item) => ({
                    listing: item.listingId,
                    ...(item.kind === "gone" ? { gone: true } : {}),
                    ...(item.kind === "price_drop" ? { drop: true } : {}),
                  })),
                },
              },
              status: "approved",
              grant,
            });
        // What the model left out is settled now, so it is not offered again for this news.
        await settleLeftOut(
          tx,
          standing.filter((item) => !args.listing_ids.includes(item.listingId)),
        );
        return { kind: "recorded" as const, action, replaced: message.replaced };
      });
      if (decided.kind === "already") {
        return ALREADY;
      }
      if (decided.kind === "held") {
        return heldOutput(decided.why);
      }
      if (decided.kind === "changed") {
        return CHANGED;
      }
      const status = await kit.dispatchText(ctx, decided.action);
      const went = status === "sent" || status === "already_sent" || status === "in_progress";
      return {
        ok: true,
        status: went ? "sent" : status,
        ...(decided.replaced ? { message_replaced: true } : {}),
        note: [
          ...(decided.replaced
            ? [
                "Your message held a number, an amount, a currency sign, a web address or an overlong word, so code sent a fixed line in its place.",
              ]
            : []),
          ...(status === "failed"
            ? [
                `The ${facts.channel === "mail" ? "email" : "text"} did not go out. Its cars are offered again by a later check.`,
              ]
            : []),
          ...(status === "unknown"
            ? [
                `The ${facts.channel === "mail" ? "email" : "text"} could not be confirmed. Do not send it again.`,
              ]
            : []),
          "The run is over.",
        ].join(" "),
      };
    },
  };

  const sendNothing: ToolDef<{ reason: string }> = {
    name: "send_nothing",
    description:
      "Send the buyer nothing about this check, when no car clearly fits what they want. Give a short reason, for the record only: the buyer never sees it. Ends the run.",
    args: z.object({ reason: z.string().trim().min(1).max(NOTHING_REASON_MAX) }),
    trust: ["alert"],
    label: "alerting",
    endsRun: true,
    async run(ctx, args) {
      const facts = ctx.alert;
      if (!facts || ctx.trust !== "alert") {
        return NOT_AN_ALERT_RUN;
      }
      const now = ctx.clock.now();
      const settled = await ctx.scope.run(async (tx) => {
        await lockCustomer(tx, ctx.scope.customerId);
        if (await ctx.outbox.findByKey(tx, alertTextKey(ctx.eventId))) {
          return { kind: "already" as const };
        }
        // What send_alert checks under the lock as well: news the buyer has turned off, or of
        // a search that has stopped, is not the model's to settle. The rows wait as they are.
        const [buyer] = await tx
          .select({ unaskedOffAt: customers.unaskedOffAt })
          .from(customers)
          .limit(1);
        if (!buyer || buyer.unaskedOffAt) {
          return { kind: "held" as const, why: "the buyer has turned alerts off" };
        }
        const search = await loadSearch(tx, facts.searchId);
        if (search?.status !== "active") {
          return { kind: "held" as const, why: "the search is no longer running" };
        }
        const rows = await loadListings(
          tx,
          facts.items.map((item) => item.listingId),
          now,
        );
        await settleLeftOut(tx, standingItems(facts.items, rows, facts.searchId, facts.limits));
        return { kind: "settled" as const };
      });
      if (settled.kind === "already") {
        return ALREADY;
      }
      if (settled.kind === "held") {
        return heldOutput(settled.why);
      }
      return { ok: true, status: "nothing_sent", reason: args.reason };
    },
  };

  return [sendAlert, sendNothing];
}
