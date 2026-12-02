// turn_off_texts: the buyer's own run turns their unasked texts off, for a stop in words the
// opt-out gate does not read ("hey can you guys quit blowing up my phone"). docs/alerts.md, rule
// 11, is the contract.
//
// It does exactly what the gate does for `stop`, through the narrow switch the app hands the run
// (ToolContext.unaskedTexts, unaskedTextsSwitch in src/alerts/store.ts): the run role cannot write
// customers.unasked_off_at, and no tool is handed the database or the owner's role. The same
// write, the same fixed confirmation under the same key (optOutTextKey), the same added line for a
// Plus buyer, and the same silence when the buyer's texts are already off. One difference: its
// confirmation never asks the texting provider to override its block. Every keyword after which
// the provider blocks a number is read by the gate before any model run, so a message that reached
// the model made no block there.
//
// Offered only to a run the buyer's own message started (trust "customer"). Not marked `acts`: it
// texts the buyer and reaches nobody else. It takes no argument, so the model names nothing: the
// customer, the event, the conversation and the claim are the run's own. It ends the run once it
// answers ok (`endsRun`): code's confirmation, or nothing, is the whole answer. It cannot turn texts
// on: only the buyer's own START does. Nothing here imports the code of src/agent/tools.ts, only its
// types.

import { z } from "zod";
import type { TextStatus, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { ClaimLost } from "../db/scope.js";

/**
 * What the run's record keeps when the confirmation's send threw after the switch was turned off.
 * Fixed words: no error text, which could hold a provider's or the database's own words.
 */
export const CONFIRMATION_DISPATCH_FAILED =
  "turn_off_texts: the confirmation's send threw after texts were turned off; it is left written down for housekeeping to send";

/**
 * What the model is told when no switch is wired (a test, or an app that hands none): nothing was
 * turned off, so the buyer is given the word that does it. The run goes on.
 */
export const TEXTS_NOT_TURNED_OFF: ToolOutput = {
  ok: false,
  error:
    "nothing was turned off: texts cannot be turned off from here. Tell the buyer that texting the one word STOP turns off every text Ambaron sends first, and that START turns them back on. Do not say it is done.",
};

/** What the model is told when the buyer's texts were already off: nothing was sent. */
export const TEXTS_ALREADY_OFF: ToolOutput = {
  ok: true,
  status: "already_off",
  note: "The texts Ambaron sends the buyer first were already off, and the buyer was told so when they were turned off, so nothing was sent. The run is over: add nothing.",
};

/**
 * What the model is told once the switch is off, by what became of code's confirmation. Always
 * ok: the switch is off whatever became of the text, as the gate answers `handled` in each case,
 * and a confirmation that failed or could not be confirmed raises no second text. A send still
 * in another worker's hands, or left written down for housekeeping, may yet fail, so it is not
 * called sent.
 */
export function textsTurnedOff(status: TextStatus): ToolOutput {
  switch (status) {
    case "sent":
    case "already_sent":
      return {
        ok: true,
        status: "turned_off",
        note: "Code has turned off every text Ambaron sends the buyer first and texted them its own confirmation, which says START turns them back on. The run is over: add nothing to it.",
      };
    case "in_progress":
      return {
        ok: true,
        status: "turned_off",
        text: "being_sent",
        note: "Code has turned off every text Ambaron sends the buyer first, and its confirmation is being sent. The run is over: add nothing.",
      };
    case "unknown":
      return {
        ok: true,
        status: "turned_off",
        text: "unknown",
        note: "Code has turned off every text Ambaron sends the buyer first. Its confirmation could not be confirmed and is not sent again. The run is over: add nothing.",
      };
    default:
      return {
        ok: true,
        status: "turned_off",
        text: "not_sent",
        note: "Code has turned off every text Ambaron sends the buyer first. Its confirmation did not go out and is not sent again. The run is over: add nothing.",
      };
  }
}

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function stopTools(kit: ToolKit): ToolDef<any>[] {
  const turnOffTexts: ToolDef<Record<string, never>> = {
    name: "turn_off_texts",
    description:
      "Turn off every text Ambaron sends the buyer first, exactly as the buyer's own STOP does, and text them code's one fixed confirmation. Takes no argument. Use it only when the buyer asks, in whatever words, to stop getting texts from Ambaron altogether. It cannot turn them back on: only the buyer's own START does. It ends the run: code's confirmation is the whole answer. Not for less of something (some cars, one search): change, pause or end the search instead. Not for a complaint about a car, a price or a dealer.",
    args: z.strictObject({}),
    trust: ["customer"],
    // The switch is the alerts' own: what it turns off is every alert and every other text
    // Ambaron sends first, and the opt-out's code lives with the alerts (src/alerts/).
    label: "alerting",
    // Code's confirmation, or nothing, is the whole answer: the run adds no word of its own.
    endsRun: true,
    async run(ctx) {
      const unasked = ctx.unaskedTexts;
      if (!unasked) {
        return TEXTS_NOT_TURNED_OFF;
      }
      // Whether or not the run may still text (mayText): the buyer asked to stop, and that must
      // not wait on a cap on replies. The claim is the run's own, so a replaced run writes nothing
      // (ClaimLost goes up through executeTool and stops the run).
      const done = await unasked.turnOff({
        customerId: ctx.scope.customerId,
        eventId: ctx.eventId,
        conversationId: ctx.conversationId,
        now: ctx.clock.now(),
        claim: ctx.scope.claim,
      });
      // From here the switch is off and its confirmation, if any, is written down: whatever
      // happens next, this run owes the buyer nothing more and must not go on to the model.
      ctx.owedNoLine = true;
      if (done.turned === "already_off") {
        // Answered in silence, as the gate answers a second STOP: the buyer was told once.
        return TEXTS_ALREADY_OFF;
      }
      // Through the kit, so the run's own bookkeeping of texts is kept as for any text. A second
      // call for the same event (a retry of the event, or a call after one that failed) finds
      // the first text by its key and sends nothing twice.
      try {
        return textsTurnedOff(await kit.dispatchText(ctx, done.text));
      } catch (error) {
        if (error instanceof ClaimLost) {
          // Another run owns the event now: the whole run stops, as executeTool lets it.
          throw error;
        }
        // A throw here (the database failing while the send is marked) would otherwise reach
        // executeTool as a tool failure, and the model would be asked again after texts were
        // turned off. The confirmation is written down as approved, and housekeeping sends what
        // was written down and not sent, so the run answers as for a send still on its way.
        ctx.toolErrors.push(CONFIRMATION_DISPATCH_FAILED);
        return textsTurnedOff("in_progress");
      }
    },
  };
  return [turnOffTexts];
}
