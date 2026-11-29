// The texts about the buyer's plan that code writes (docs/billing.md, "Fixed wording"). None
// of them is model output. A link goes in only as a placeholder: the address is sealed and put
// in by the outbox at send time, so it is never stored in a message or seen by the model.
//
// A text that names a limit or the price is built from the settings the plans are made from
// (entitlementsFor reads the same ones), so that a changed setting cannot make a text false.

import { secretPlaceholder } from "../secrets/vault.js";
import type { PlanSettings } from "./entitlements.js";

/** The name of the sealed value a plan link is kept under in a text's payload. */
export const PLAN_LINK = "plan_link";

const LINK = secretPlaceholder(PLAN_LINK);

/**
 * The text upgrade_to_plus and the past-the-grace "plus" or "upgrade" send. With the default
 * settings: "Plus is $20 a month: a second check every day, five searches, and more
 * messages. You can start here: {{link}}"
 */
export function upgradeText(settings: PlanSettings): string {
  const gains = listOf([
    moreChecks(settings, "a second check every day"),
    settings.SEARCHES_MAX_PLUS > settings.SEARCHES_MAX_FREE
      ? counted(settings.SEARCHES_MAX_PLUS, "search", "searches")
      : undefined,
    settings.TEXTS_PER_MONTH_PLUS > settings.TEXTS_PER_MONTH_FREE ? "more messages" : undefined,
  ]);
  return `${price(settings)}${gains ? `: ${gains}.` : "."} You can start here: ${LINK}`;
}

/**
 * After a verified delivery moved the buyer to Plus. A welcome, in the owner's words of
 * 2026-11-28: the first wording, "You're on Plus. I now check twice a day.", read as a status
 * line to someone who had just paid. "More often" and no count, so the words stay true
 * whatever the two plans' check times are set to, and are left out when Plus adds no check.
 */
export function nowPlusText(settings: PlanSettings): string {
  const checksMore = settings.CHECK_TIMES_PLUS.length > settings.CHECK_TIMES_FREE.length;
  return checksMore ? "Welcome to Plus! I now check more often." : "Welcome to Plus!";
}

/** After a verified delivery moved the buyer back to the free plan. */
export function backToFreeText(settings: PlanSettings): string {
  const searches =
    settings.SEARCHES_MAX_FREE === 1
      ? "your first search"
      : `your first ${counted(settings.SEARCHES_MAX_FREE, "search", "searches")}`;
  return `Your Plus plan has ended, so you're on the free plan. I'm still watching ${searches} ${timesADay(settings.CHECK_TIMES_FREE.length)}.`;
}

/**
 * Added once a month when a free buyer's text reaches the allowance. With the default
 * settings: "That's this month's 30 free messages. I'll keep watching and texting you matches.
 * For more messages and a second daily check, Plus is $20 a month: {{link}}"
 */
export function allowanceNoticeFree(settings: PlanSettings): string {
  const allowance = settings.TEXTS_PER_MONTH_FREE;
  const gains = listOf([
    settings.TEXTS_PER_MONTH_PLUS > settings.TEXTS_PER_MONTH_FREE ? "more messages" : undefined,
    moreChecks(settings, "a second daily check"),
  ]);
  const offer = gains ? `For ${gains}, ${price(settings)}` : price(settings);
  return `That's this month's ${allowance} free ${allowance === 1 ? "message" : "messages"}. I'll keep watching and texting you matches. ${offer}: ${LINK}`;
}

/** A free buyer past the grace, at most once in 24 hours. */
export const PAST_GRACE_FREE = `I can answer again when the month turns, or right away on Plus: ${LINK} Your matches keep coming either way.`;

/**
 * What a free buyer past the grace is sent when no link can be made (payments are off or the
 * provider did not answer): it offers nothing that cannot be given.
 */
export const PAST_GRACE_NO_LINK =
  "You've reached this month's messages. Your matches keep coming, and I can answer again when the month turns.";

/**
 * A Plus buyer past the grace, at most once in 24 hours. It names the whole message that
 * reaches the page that cancels Plus, which code acts on at every point in the month.
 */
export const PAST_GRACE_PLUS = `${PAST_GRACE_NO_LINK} To change or cancel Plus, text "manage plan".`;

/**
 * The text manage_plan sends. The contract names the tool and gives no words for it, so these
 * are ours, in the same voice.
 */
export const MANAGE_PLAN_TEXT = `You can change your card or cancel Plus here: ${LINK}`;

/**
 * What manage_plan and the words of rule 11 send a buyer with no customer of the payment
 * provider on record: no payment of theirs has ever been taken, so there is no page to send.
 */
export const NO_PLAN_TO_MANAGE_TEXT =
  "There's no paid plan on your account, so there's nothing to change or cancel.";

/** Every past-the-grace line, so that "at most once in 24 hours" counts all of them as one. */
export const PAST_GRACE_LINES = [PAST_GRACE_FREE, PAST_GRACE_PLUS, PAST_GRACE_NO_LINK] as const;

const NUMBER_WORDS = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];

/** "Plus is $20 a month", from the setting that is kept the same as the provider's price. */
function price(settings: PlanSettings): string {
  return `Plus is $${settings.PLUS_PRICE_DOLLARS} a month`;
}

function timesADay(count: number): string {
  if (count === 1) {
    return "once a day";
  }
  return count === 2 ? "twice a day" : `${counted(count, "time", "times")} a day`;
}

function counted(count: number, one: string, many: string): string {
  return `${NUMBER_WORDS[count] ?? String(count)} ${count === 1 ? one : many}`;
}

/** What Plus adds to the free plan's checks, or undefined when it adds none. */
function moreChecks(settings: PlanSettings, secondCheck: string): string | undefined {
  const free = settings.CHECK_TIMES_FREE.length;
  const plus = settings.CHECK_TIMES_PLUS.length;
  if (plus <= free) {
    return undefined;
  }
  return free === 1 && plus === 2 ? secondCheck : `checks ${timesADay(plus)}`;
}

/** "a", "a and b", "a, b, and c", or undefined for none. */
function listOf(items: (string | undefined)[]): string | undefined {
  const given = items.filter((item): item is string => item !== undefined);
  if (given.length <= 2) {
    return given.join(" and ") || undefined;
  }
  return `${given.slice(0, -1).join(", ")}, and ${given.at(-1)}`;
}
