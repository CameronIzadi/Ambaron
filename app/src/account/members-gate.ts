// Texting is for members (docs/account.md, "Who may text"). Free is the website and email: a
// customer whose plan or pass does not include texting (mayTextFor) gets one fixed line in answer
// to a text, at most once a day, and nothing else; no model is asked. A number that is no
// customer's is turned away by the router before any gate, as before.
//
// The gate is asked after the opt-out, welcome, help, Google, pass-end, reply-ask and plan-command
// gates, so a STOP, HELP, a code's question, a YES, the pass's own questions and "manage plan" are
// still answered, and before the allowance gate and the model (src/app.ts).

import { and, eq, gte, inArray, notInArray, sql } from "drizzle-orm";
import type { ActionRow } from "../actions/outbox.js";
import type { GateAnswer, GateDeps, GateInput, MessageGate } from "../agent/gates.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { idempotencyKey } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { lockCustomer, threadHasOurText } from "../db/queries.js";
import { actions } from "../db/schema.js";

/** The line, with the website's address put in by code. Fixed wording, for the owner to approve. */
export function membersOnlyText(baseUrl: string): string {
  return `Texting with Ambaron is for members. Your account, your searches, and your vehicles are on the website: ${baseUrl.replace(/\/+$/, "")}/account`;
}

/**
 * The line when no text of ours has gone out in the thread yet: the same words with no address,
 * because the texting provider refuses a link in a chat's first message (as HELP_TEXT_FIRST).
 */
export const MEMBERS_ONLY_TEXT_FIRST =
  "Texting with Ambaron is for members. Your account, your searches, and your vehicles are on the Ambaron website.";

/** How often the line may be sent to one customer: once in this long. */
export const MEMBERS_LINE_EVERY_MS = 24 * 60 * 60_000;

/** The key of the line one event is answered with. */
export function membersLineKey(eventId: string): string {
  return idempotencyKey("members-only", eventId);
}

/** The states of a text that surely never reached the buyer: such a line does not use up the day. */
const NEVER_ARRIVED = ["failed", "cancelled"] as const;

export interface MembersGateDeps extends GateDeps {
  /** Whether the customer may text Ambaron: a live pass, an owner or fleet plan, a live grant. */
  mayTextFor(customerId: string): Promise<boolean>;
}

export function membersGate(deps: MembersGateDeps): MessageGate {
  return {
    name: "members_only",
    async check(input): Promise<GateAnswer> {
      if (await deps.mayTextFor(input.scope.customerId)) {
        return "go_on";
      }
      const action = await lineOwed(deps, input);
      if (action) {
        await deps.outbox.dispatch(input.scope, action.id);
      }
      return "handled";
    },
  };
}

/**
 * The line for this event: the one an earlier try recorded, which only needs sending; none when the
 * line was recorded for the customer in the last day and may have reached them; or a new one.
 */
async function lineOwed(deps: MembersGateDeps, input: GateInput): Promise<ActionRow | undefined> {
  const key = membersLineKey(input.eventId);
  const withLink = membersOnlyText(deps.config.PUBLIC_BASE_URL);
  const since = new Date(deps.clock.now().getTime() - MEMBERS_LINE_EVERY_MS);
  return input.scope.run(async (tx) => {
    await lockCustomer(tx, input.scope.customerId);
    const mine = await deps.outbox.findByKey(tx, key);
    if (mine) {
      return mine;
    }
    if (
      await recordedSince(tx, input.scope.customerId, [withLink, MEMBERS_ONLY_TEXT_FIRST], since)
    ) {
      return undefined;
    }
    const body = (await threadHasOurText(tx, input.message.conversationId))
      ? withLink
      : MEMBERS_ONLY_TEXT_FIRST;
    const { action } = await deps.outbox.record(tx, {
      customerId: input.scope.customerId,
      kind: "message.send",
      idempotencyKey: key,
      payload: { conversationId: input.message.conversationId, body, notice: true },
      status: "approved",
      grant: allowMessageToCustomer("the fixed line that texting is for members"),
    });
    return action;
  });
}

/** Whether the line, in either form, was recorded for the customer since a moment, and may have reached them. */
async function recordedSince(
  tx: Tx,
  customerId: string,
  bodies: string[],
  since: Date,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: actions.id })
    .from(actions)
    .where(
      and(
        eq(actions.customerId, customerId),
        eq(actions.kind, "message.send"),
        inArray(sql`${actions.payload}->>'body'`, bodies),
        gte(actions.createdAt, since),
        notInArray(actions.status, [...NEVER_ARRIVED]),
      ),
    )
    .limit(1);
  return row !== undefined;
}
