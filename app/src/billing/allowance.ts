// The monthly allowance of texts (docs/billing.md, rule 4). The limit is soft: the text that
// reaches the allowance and the texts of the grace are answered; past the grace a buyer's text
// starts no model run, and code answers alone. Texting is for buyers who pay (a plan, a grant or
// a live Buying Pass) since 2026-12-06; the free plan's own allowance, its notice and its offer
// of Plus went with Plus. A short fixed list of whole messages is acted on by code there,
// so that a buyer can always stop, leave or pay; anything else gets one fixed line, at most
// once in 24 hours, and nothing more inside that window.
//
// A gate is asked again when its event is retried, so every text it records is keyed from the
// event's id: a second try finds the first record and only sends it.

import { and, eq, gte, inArray, notInArray, sql } from "drizzle-orm";
import type { ActionRow } from "../actions/outbox.js";
import type { GateAnswer, GateDeps, GateInput, MessageGate } from "../agent/gates.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { idempotencyKey } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { lockCustomer, threadHasOurText } from "../db/queries.js";
import { actions, customers, type Plan } from "../db/schema.js";
import type { Scope } from "../db/scope.js";
import { DEFAULT_TIMEZONE } from "../timers/settings.js";
import { entitlementsFor } from "./entitlements.js";
import { monthStartOnClock, textsRunSince } from "./meter.js";
import type { AccountLinkAnswer, PlanLinks } from "./types.js";
import {
  MANAGE_PLAN_LIMIT_TEXT,
  PAST_GRACE_FREE,
  PAST_GRACE_LINES,
  PAST_GRACE_PAID,
} from "./wording.js";

/** The past-the-grace line goes to a buyer at most once in this long. */
export const PAST_GRACE_EVERY_MS = 24 * 60 * 60_000;

/** What a whole-message command is handed: the gate's input and the buyer's plan. */
export interface CommandInput extends GateInput {
  plan: Plan;
}

/**
 * What a command does with a buyer's text past the grace. It records, through the outbox and
 * keyed from the event's id, whatever text it owes. "not_for_this_buyer" hands the text back,
 * and the buyer gets the past-the-grace line as for any other text.
 */
export type WholeMessageCommand = (input: CommandInput) => Promise<"done" | "not_for_this_buyer">;

/** How a message is compared with a command: the whole of it, trimmed and lower-cased. */
export function wholeMessage(body: string): string {
  return body.trim().toLowerCase();
}

/**
 * The whole messages that code acts on by itself past the grace. Built in src/app.ts and
 * handed to the gate. This slice registers the plan's words; the slice that builds pause,
 * resume and ending a search registers its own words here. Nothing is matched but a whole
 * message: "pause please, and also find me a truck" is not "pause".
 */
export class WholeMessageCommands {
  private readonly handlers = new Map<string, WholeMessageCommand>();
  private readonly always = new Set<string>();

  /**
   * `anyTime` makes the command one code acts on at every point in the month, not only past
   * the grace: one that must never wait on the allowance, such as reaching the page that
   * cancels a plan. When it hands the text back, the text goes on as any other.
   */
  register(words: string, handler: WholeMessageCommand, options: { anyTime?: boolean } = {}): void {
    const key = wholeMessage(words);
    if (!key) {
      throw new Error("a command needs words");
    }
    if (this.handlers.has(key)) {
      throw new Error(`the command "${key}" is registered already`);
    }
    this.handlers.set(key, handler);
    if (options.anyTime) {
      this.always.add(key);
    }
  }

  /** The command this whole message is, if it is one. */
  find(body: string): WholeMessageCommand | undefined {
    return this.handlers.get(wholeMessage(body));
  }

  /** Whether this whole message is a command code acts on at every point in the month. */
  isAnyTime(body: string): boolean {
    return this.always.has(wholeMessage(body));
  }

  /** Every registered command's words, sorted. */
  words(): string[] {
    return [...this.handlers.keys()].sort();
  }
}

/** What the allowance gate is built with. */
export interface AllowanceDeps extends GateDeps {
  plans: PlanLinks;
  commands: WholeMessageCommands;
}

/** The gate that holds the buyer to their plan's texts. Asked after the opt-out and welcome gates. */
export function allowanceGate(deps: AllowanceDeps): MessageGate {
  return {
    name: "allowance",
    async check(input): Promise<GateAnswer> {
      const now = deps.clock.now();
      const seen = await input.scope.run(async (tx) => {
        const [customer] = await tx
          .select({ plan: customers.plan, timezone: customers.timezone })
          .from(customers)
          .limit(1);
        const monthStart = monthStartOnClock(now, customer?.timezone ?? DEFAULT_TIMEZONE);
        // The earlier tries of this same text are left out: it is the text being decided.
        const counted = await textsRunSince(tx, { since: monthStart, leavingOut: input.eventId });
        return { plan: customer?.plan ?? "free", monthStart, counted };
      });
      const command = deps.commands.find(input.message.body);
      const anyTime = deps.commands.isAnyTime(input.message.body);
      // Before the count: the page that cancels a plan is never held back by the allowance.
      if (command && anyTime && (await command({ ...input, plan: seen.plan })) === "done") {
        return "handled";
      }
      const allowed = entitlementsFor(seen.plan, deps.config);
      // Where this text stands in the month's count, if a model is asked for it.
      const place = seen.counted + 1;
      if (place < allowed.textsPerMonth) {
        return "go_on";
      }
      if (place <= allowed.textsPerMonth + allowed.textsGrace) {
        // The grace is answered with no notice: no plan has words for it.
        return "go_on";
      }
      // A command for every point in the month was asked above and handed the text back.
      if (command && !anyTime && (await command({ ...input, plan: seen.plan })) === "done") {
        return "handled";
      }
      await pastGraceLine(deps, input, seen.plan, now);
      return "handled";
    },
  };
}

/** Whether a message is, whole, one of MANAGE_PLAN_WORDS. */
export function isManagePlanWords(body: string): boolean {
  return (MANAGE_PLAN_WORDS as readonly string[]).includes(wholeMessage(body));
}

/**
 * The gate that answers MANAGE_PLAN_WORDS before the members gate (docs/billing.md, rule 11), so a
 * buyer whose subscription the provider stopped retrying (`unpaid`, stored as Free, so no member)
 * can still reach the page that changes the card or cancels. It acts on those whole messages only,
 * through the same registered command the allowance gate runs: every other text, and these words
 * when the command hands them back, go on to the members gate, and the model stays behind it.
 */
export function planCommandsGate(deps: Pick<AllowanceDeps, "commands">): MessageGate {
  return {
    name: "plan_commands",
    async check(input): Promise<GateAnswer> {
      if (!isManagePlanWords(input.message.body)) {
        return "go_on";
      }
      const command = deps.commands.find(input.message.body);
      if (!command) {
        return "go_on";
      }
      const plan = await input.scope.run(async (tx) => {
        const [customer] = await tx.select({ plan: customers.plan }).from(customers).limit(1);
        return customer?.plan ?? "free";
      });
      return (await command({ ...input, plan })) === "done" ? "handled" : "go_on";
    },
  };
}

/**
 * The whole messages that text a buyer a sign-in link to their account page, where a plan is
 * cancelled, kept or given a new card, at every point in the month. A bare "cancel" is not one:
 * it is an opt-out word (docs/alerts.md, rule 11) and turns unasked texts off. The words name no
 * plan: the plans' names are placeholders (src/billing/plan-names.ts).
 */
export const MANAGE_PLAN_WORDS = [
  "manage plan",
  "manage my plan",
  "cancel plan",
  "cancel my plan",
  "cancel my subscription",
  "billing",
] as const;

/**
 * The one key the account page's link is texted under for an event, whichever text that is (the
 * link, the limit's line, or manage_plan's no-plan line), by the whole-message command and the
 * manage_plan tool alike. A message such as "manage plan" can reach the model on one try (the
 * buyer had no provider customer when the gate looked) and the command on the next (a checkout
 * bound them meanwhile): either path finds the other's text by this key and only sends it, so no
 * second link is made and no second slot of the sign-in limits is used.
 */
export function managePlanKey(eventId: string): string {
  return idempotencyKey("manage_plan", eventId);
}

/**
 * Registers the plan's commands. "manage plan" and the rest of MANAGE_PLAN_WORDS: at any point in
 * the month, and whatever the stored plan, they text a buyer with a provider customer on record a
 * sign-in link to their account page, where a plan is managed, once the provider has been asked
 * for the plan. A plan is bought only on the account page: no text offers one or links to a
 * checkout (the chat's "plus" and "upgrade" went with Plus on 2026-12-06). While payments are off, for a buyer
 * with no provider customer on record, or before the thread has a text of ours that a link may
 * follow, they are any other text.
 */
export function registerPlanCommands(
  commands: WholeMessageCommands,
  deps: Pick<AllowanceDeps, "outbox" | "plans" | "config">,
): void {
  const manage: WholeMessageCommand = async (input) => {
    if (!deps.plans.connected) {
      return "not_for_this_buyer";
    }
    // One key for the event, whichever text it sends (the link or the limit's words), and the same
    // key the manage_plan tool uses: a second try of the event that takes the other path finds the
    // first text and only sends it.
    const key = managePlanKey(input.eventId);
    const earlier = await input.scope.run(async (tx) => ({
      action: await deps.outbox.findByKey(tx, key),
      linkable: await threadHasOurText(tx, input.message.conversationId),
    }));
    if (earlier.action) {
      await deps.outbox.dispatch(input.scope, earlier.action.id);
      return "done";
    }
    // Whatever the stored plan says: were it wrongly free while the provider still charges,
    // the buyer must still reach the page that cancels (docs/billing.md, rule 11).
    if (!(await deps.plans.hasProviderCustomer(input.scope.customerId))) {
      // No payment was ever taken for a buyer with no provider customer on record, so these
      // words are not a command for them: "billing" from a free buyer is a question, and the
      // model answers it (or, past the grace, the allowance's own line does).
      return "not_for_this_buyer";
    }
    if (!earlier.linkable) {
      return "not_for_this_buyer";
    }
    await refreshOrGoOn(deps.plans, input.scope.customerId);
    const link = await accountLinkHeld(deps.plans, input.scope, {
      conversationId: input.message.conversationId,
      key,
    });
    const action =
      link.kind === "recorded"
        ? link.action
        : await input.scope.run((tx) => recordFixed(deps, tx, input, key, MANAGE_PLAN_LIMIT_TEXT));
    await deps.outbox.dispatch(input.scope, action.id);
    return "done";
  };
  for (const words of MANAGE_PLAN_WORDS) {
    commands.register(words, manage, { anyTime: true });
  }
}

/**
 * Asks the provider for the buyer's plan before the account page's link is texted, so that a
 * buyer the stored plan has wrong (stored Free while the provider still charges) finds the
 * truth on the page (docs/billing.md, rule 11). Its answer is not waited on beyond the
 * adapter's own time limit, and a failure changes nothing here: the link goes out either way,
 * and an ask the provider could not answer stays owed to housekeeping (rule 12). The manage_plan
 * tool asks it too.
 */
export async function refreshOrGoOn(plans: PlanLinks, customerId: string): Promise<void> {
  try {
    await plans.refresh(customerId);
  } catch (error) {
    const kind = error instanceof Error ? error.constructor.name : typeof error;
    console.warn(
      `billing: the plan could not be asked for before the account page's link (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`,
    );
  }
}

/**
 * Asks for the account page's sign-in link for the scope's own buyer, once the provider has been
 * asked. Asking the provider can take as long as the adapter's time limit, and the event may have
 * been taken over by another worker meanwhile: so the hold is renewed through the buyer's scope
 * first (a scoped transaction does that, and throws ClaimLost when the hold is gone, as before
 * Billing.apply's owner write), and again inside the account service's own transaction, which is
 * handed the claim, so a worker that lost its event makes no link and uses up no limit. The
 * manage_plan tool asks through here too, and so does "delete my data" (src/account/delete-command.ts).
 */
export async function accountLinkHeld(
  plans: Pick<PlanLinks, "accountLink">,
  scope: Scope,
  input: { conversationId: string; key: string; runId?: string | undefined },
): Promise<AccountLinkAnswer> {
  await scope.run(async () => undefined);
  return plans.accountLink({
    customerId: scope.customerId,
    conversationId: input.conversationId,
    key: input.key,
    runId: input.runId,
    claim: scope.claim,
  });
}

/** Writes down one fixed text for the buyer, approved by policy. Call under the buyer's lock. */
async function recordFixed(
  deps: Pick<GateDeps, "outbox">,
  tx: Tx,
  input: GateInput,
  key: string,
  body: string,
  sealed?: Record<string, string>,
): Promise<ActionRow> {
  const { action } = await deps.outbox.record(tx, {
    customerId: input.scope.customerId,
    kind: "message.send",
    idempotencyKey: key,
    payload: {
      conversationId: input.message.conversationId,
      body,
      ...(sealed ? { sealed } : {}),
      notice: true,
    },
    status: "approved",
    grant: allowMessageToCustomer("a fixed text about the buyer's monthly messages"),
  });
  return action;
}

/**
 * The states of a text that surely never reached the buyer: the provider refused it, or it
 * was given up on before it was sent. One of these does not use up the "once" of a fixed
 * text, so the next message gets it. A text whose outcome is unknown still counts: it may
 * have arrived, and is never sent again.
 */
const NEVER_ARRIVED = ["failed", "cancelled"] as const;

/**
 * Whether one of these fixed texts was written down for the buyer since a moment, and may
 * have reached them. The stored body keeps its placeholder, so a fixed text is always stored
 * in the same words.
 */
async function recordedSince(tx: Tx, bodies: readonly string[], since: Date): Promise<boolean> {
  const [row] = await tx
    .select({ id: actions.id })
    .from(actions)
    .where(
      and(
        eq(actions.kind, "message.send"),
        inArray(sql<string>`${actions.payload}->>'body'`, [...bodies]),
        gte(actions.createdAt, since),
        notInArray(actions.status, [...NEVER_ARRIVED]),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** The past-the-grace line, at most once in 24 hours, and nothing for the texts in between. */
async function pastGraceLine(
  deps: AllowanceDeps,
  input: GateInput,
  plan: Plan,
  now: Date,
): Promise<void> {
  const key = idempotencyKey("past-grace", input.eventId);
  const since = new Date(now.getTime() - PAST_GRACE_EVERY_MS);
  const look = (tx: Tx) => lookFor(deps, tx, key, PAST_GRACE_LINES, since);
  const first = await input.scope.run(look);
  if (first === "not_owed") {
    return;
  }
  if (first !== "owed") {
    await deps.outbox.dispatch(input.scope, first.id);
    return;
  }
  const action = await input.scope.run(async (tx) => {
    await lockCustomer(tx, input.scope.customerId);
    const again = await look(tx);
    if (again !== "owed") {
      return again === "not_owed" ? undefined : again;
    }
    // Only a buyer with a stored paid plan is told how to reach the page that cancels: a buyer
    // on a grant or a Buying Pass has no subscription to change.
    return recordFixed(deps, tx, input, key, plan === "free" ? PAST_GRACE_FREE : PAST_GRACE_PAID);
  });
  if (action) {
    await deps.outbox.dispatch(input.scope, action.id);
  }
}

/**
 * Whether a fixed text is owed for this event: its own record from an earlier try, which
 * only needs sending; "not_owed" when one of these texts was written down inside the window;
 * or "owed".
 */
async function lookFor(
  deps: Pick<GateDeps, "outbox">,
  tx: Tx,
  key: string,
  bodies: readonly string[],
  since: Date,
): Promise<ActionRow | "owed" | "not_owed"> {
  const mine = await deps.outbox.findByKey(tx, key);
  if (mine) {
    return mine;
  }
  return (await recordedSince(tx, bodies, since)) ? "not_owed" : "owed";
}
