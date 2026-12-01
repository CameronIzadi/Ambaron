// "delete my data" and "delete my account" as whole messages (docs/account.md, rule 3, and "Delete
// my data"). Nothing is deleted in the chat: the buyer deletes on the account page, after a sign-in
// made in the last minutes, and the answer to these words is code's fixed text with a sealed
// sign-in link to that page. No model is asked, so no model can say anything has been deleted.
//
// A command the allowance gate acts on at every point in the month (src/billing/allowance.ts), so
// a buyer past their month's texts can still reach the page that deletes them. It answers the
// buyer's own text, so it goes whether or not the buyer has said STOP, as the plan's own words do.
// The link is made by the account service through PlanLinks, as "manage plan"'s is, inside the
// chat's own limits on links, and every text is keyed from the event's id, so a retried event
// finds its first text and only sends it.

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
import { threadHasOurText } from "../db/queries.js";

/**
 * The whole messages, trimmed and lower-cased, that text the buyer a sign-in link to delete their
 * data. Compared whole and never searched inside: "how do I delete my data?" reaches the model,
 * whose rules tell it to say where deleting is done and to never say it is done.
 */
export const DELETE_DATA_WORDS = ["delete my data", "delete my account"] as const;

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
    if (earlier.action) {
      await deps.outbox.dispatch(input.scope, earlier.action.id);
      return "done";
    }
    if (!earlier.linkable) {
      // A link is never the first text of a thread: the texting provider refuses it. The model
      // answers, and its rules have it say where deleting is done.
      return "not_for_this_buyer";
    }
    const link = await accountLinkHeld(
      { accountLink: (asked) => deps.plans.accountLink({ ...asked, text: "delete" }) },
      input.scope,
      { conversationId: input.message.conversationId, key },
    );
    const action = link.kind === "recorded" ? link.action : await recordLimitLine(deps, input, key);
    await deps.outbox.dispatch(input.scope, action.id);
    return "done";
  };
  for (const words of DELETE_DATA_WORDS) {
    commands.register(words, handler, { anyTime: true });
  }
}

/** The chat's limit on links is reached: the plan's own fixed line, under the same key. */
async function recordLimitLine(
  deps: DeleteCommandDeps,
  input: Parameters<WholeMessageCommand>[0],
  key: string,
): Promise<ActionRow> {
  return input.scope.run(async (tx) => {
    const { action } = await deps.outbox.record(tx, {
      customerId: input.scope.customerId,
      kind: "message.send",
      idempotencyKey: key,
      payload: {
        conversationId: input.message.conversationId,
        body: MANAGE_PLAN_LIMIT_TEXT,
        notice: true,
      },
      status: "approved",
      grant: allowMessageToCustomer("a fixed text about the buyer's sign-in links"),
    });
    return action;
  });
}
