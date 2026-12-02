// "delete my data" and "delete my account" as whole messages (docs/account.md, rule 3, and "Delete
// my data"). Nothing is deleted in the chat: the buyer deletes on the account page, after a sign-in
// made in the last minutes, and the answer to these words is code's fixed text with a sealed
// sign-in link to that page. No model is asked, so no model can say anything has been deleted.
//
// A command the allowance gate acts on at every point in the month (src/billing/allowance.ts), so
// a buyer past their month's texts can still reach the page that deletes them. It answers the
// buyer's own text, so it goes whether or not the buyer has said STOP, as the plan's own words do.
// The link is made by the account service through PlanLinks, as "manage plan"'s is, inside the
// chat's own limits on links.
//
// Code always answers these words itself, and the same way for the same event (AGENTS.md, "Gates"):
// every text is keyed from the event's id, and the key is looked up first, so a retried event finds
// the text its first try recorded, in whichever of its three forms, and only sends it. A thread
// with no text of ours yet gets the form with no link (a link is never a chat's first message),
// and a text still in another worker's hands fails the try, so the event is asked again once that
// send has settled.

import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import {
  accountLinkHeld,
  type WholeMessageCommand,
  type WholeMessageCommands,
} from "../billing/allowance.js";
import type { PlanLinks } from "../billing/types.js";
import { MANAGE_PLAN_LIMIT_TEXT } from "../billing/wording.js";
import { idempotencyKey } from "../core/ids.js";
import { lockCustomer, threadHasOurText } from "../db/queries.js";

/**
 * The whole messages, trimmed and lower-cased, that text the buyer a sign-in link to delete their
 * data. Compared whole and never searched inside: "how do I delete my data?" reaches the model,
 * whose rules tell it to say where deleting is done and to never say it is done.
 */
export const DELETE_DATA_WORDS = ["delete my data", "delete my account"] as const;

/**
 * The answer when no text of ours has gone out in the buyer's thread yet, so no link may be sent
 * (the texting provider refuses one in a chat's first message): where deleting is done, and that
 * the same words once more get the link, since by then this text is in the thread. No address.
 * Wording for the owner.
 */
export const DELETE_DATA_NO_LINK_TEXT =
  'You can delete your data on your account page on the Ambaron website. Text "delete my data" once more and I\'ll send you a sign-in link to it.';

/** The fixed words of the error a try fails with while the command's text is in flight. */
export const DELETE_DATA_IN_FLIGHT = "the answer to delete my data is still being sent";

/** The one key the command's text is recorded under for an event, whichever text that is. */
export function deleteDataKey(eventId: string): string {
  return idempotencyKey("delete_data", eventId);
}

export interface DeleteCommandDeps {
  outbox: Outbox;
  plans: Pick<PlanLinks, "accountLink">;
}

/** Registers "delete my data" and "delete my account", acted on at every point in the month. */
export function registerDeleteCommands(
  commands: WholeMessageCommands,
  deps: DeleteCommandDeps,
): void {
  const handler: WholeMessageCommand = async (input) => {
    const key = deleteDataKey(input.eventId);
    const earlier = await input.scope.run(async (tx) => ({
      action: await deps.outbox.findByKey(tx, key),
      linkable: await threadHasOurText(tx, input.message.conversationId),
    }));
    // The event's own text first: a retry answers from what its first try recorded, and never
    // works the answer out again from a thread that may have changed since.
    const action =
      earlier.action ??
      (earlier.linkable
        ? await linkOrLimitLine(deps, input, key)
        : await recordFixed(deps, input, key, DELETE_DATA_NO_LINK_TEXT));
    await deps.outbox.dispatch(input.scope, action.id);
    // Read back from the stored action, as the welcome and opt-out gates do: when another worker
    // (housekeeping's sweep, or an earlier try still running) holds the send, this try fails and
    // the event is asked again once the send has settled.
    const after = await input.scope.run((tx) => deps.outbox.findByKey(tx, key));
    if (after?.status === "approved" || after?.status === "sending") {
      throw new Error(DELETE_DATA_IN_FLIGHT);
    }
    return "done";
  };
  for (const words of DELETE_DATA_WORDS) {
    commands.register(words, handler, { anyTime: true });
  }
}

/** The sign-in link's text, or at the chat's limit on links the plan's own fixed line, under the key. */
async function linkOrLimitLine(
  deps: DeleteCommandDeps,
  input: Parameters<WholeMessageCommand>[0],
  key: string,
): Promise<ActionRow> {
  const link = await accountLinkHeld(
    { accountLink: (asked) => deps.plans.accountLink({ ...asked, text: "delete" }) },
    input.scope,
    { conversationId: input.message.conversationId, key },
  );
  return link.kind === "recorded"
    ? link.action
    : recordFixed(deps, input, key, MANAGE_PLAN_LIMIT_TEXT);
}

/**
 * Records one fixed text under the event's key, under the buyer's lock. Recording a key that is
 * already there returns the first record, so two tries that get here together record one text.
 */
async function recordFixed(
  deps: DeleteCommandDeps,
  input: Parameters<WholeMessageCommand>[0],
  key: string,
  body: string,
): Promise<ActionRow> {
  return input.scope.run(async (tx) => {
    await lockCustomer(tx, input.scope.customerId);
    const { action } = await deps.outbox.record(tx, {
      customerId: input.scope.customerId,
      kind: "message.send",
      idempotencyKey: key,
      payload: {
        conversationId: input.message.conversationId,
        body,
        notice: true,
      },
      status: "approved",
      grant: allowMessageToCustomer("a fixed text about deleting the buyer's data"),
    });
    return action;
  });
}
