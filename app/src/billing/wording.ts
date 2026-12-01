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
 * The text upgrade_to_plus and the past-the-grace "plus" or "upgrade" send. What the buyer
 * gets first, each thing against what they have now, then the price with the way out, then
 * the link. With the default settings: "With Plus you get two checks a day instead of one, up
 * to five searches at once, and five times the messages. It's $20 a month, and you can cancel
 * anytime by texting "manage plan". Start here: {{link}}"
 *
 * The first wording ("Plus is $20 a month: a second check every day, five searches, and more
 * messages. You can start here:") led with the price and listed features: the owner found it
 * neither inviting nor helpful on receiving it (2026-11-28).
 */
export function upgradeText(settings: PlanSettings): string {
  const gains = listOf([
    checksGain(settings),
    settings.SEARCHES_MAX_PLUS > settings.SEARCHES_MAX_FREE
      ? `up to ${counted(settings.SEARCHES_MAX_PLUS, "search", "searches")} at once`
      : undefined,
    messagesGain(settings),
  ]);
  const cost = `$${settings.PLUS_PRICE_DOLLARS} a month, and you can cancel anytime by texting "manage plan"`;
  return gains
    ? `With Plus you get ${gains}. It's ${cost}. Start here: ${LINK}`
    : `Plus is ${cost}. Start here: ${LINK}`;
}

/** The sentence that goes before the Plus offer when a free buyer asks for a comparison. */
export const COMPARISON_IS_PLUS = "Side-by-side comparisons of your cars are part of Plus.";

/**
 * What compare_cars texts a buyer whose plan has no comparisons: that they are part of Plus,
 * then the very text upgrade_to_plus sends, with its price and its link. With the default
 * settings: "Side-by-side comparisons of your cars are part of Plus. With Plus you get two
 * checks a day instead of one, up to five searches at once, and five times the messages. It's
 * $20 a month, and you can cancel anytime by texting "manage plan". Start here: {{link}}"
 */
export function comparisonOfferText(settings: PlanSettings): string {
  return `${COMPARISON_IS_PLUS} ${upgradeText(settings)}`;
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

/**
 * After a verified delivery moved the buyer back to the free plan. It says what goes on, what
 * became of the rest and how to come back. A search past the free plan's limit is kept and not
 * checked (src/searches/check.ts), and is checked again once the buyer is on Plus, so "saved"
 * and "pick them back up" are what code does. The first wording stopped after "once a day".
 */
export function backToFreeText(settings: PlanSettings): string {
  const searches =
    settings.SEARCHES_MAX_FREE === 1
      ? "your first search"
      : `your first ${counted(settings.SEARCHES_MAX_FREE, "search", "searches")}`;
  return `Your Plus plan has ended, so you're back on the free plan. I'm still watching ${searches} ${timesADay(settings.CHECK_TIMES_FREE.length)}. Any other searches are saved, and I'll pick them back up if you return to Plus: just text "plus".`;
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

/**
 * The last sentence of every past-the-grace line. Past the grace no model is asked, so a buyer
 * who asks to stop in words code does not read would otherwise never be told the one word that
 * turns unasked texts off (docs/billing.md, rule 4). Added 2026-12-01, from the research that
 * set the texting beside Twilio's messaging policy and the CTIA's guidelines.
 */
export const PAST_GRACE_STOP = "Text STOP to stop the texts I send first.";

/** A free buyer past the grace, at most once in 24 hours. */
export const PAST_GRACE_FREE = `I can answer again when the month turns, or right away on Plus: ${LINK} Your matches keep coming either way. ${PAST_GRACE_STOP}`;

/** What the no-link line and the Plus line both open with. */
const PAST_GRACE_REACHED =
  "You've reached this month's messages. Your matches keep coming, and I can answer again when the month turns.";

/**
 * What a free buyer past the grace is sent when no link can be made (payments are off or the
 * provider did not answer): it offers nothing that cannot be given.
 */
export const PAST_GRACE_NO_LINK = `${PAST_GRACE_REACHED} ${PAST_GRACE_STOP}`;

/**
 * A Plus buyer past the grace, at most once in 24 hours. It names the whole message that
 * reaches the page that cancels Plus, which code acts on at every point in the month.
 */
export const PAST_GRACE_PLUS = `${PAST_GRACE_REACHED} To change or cancel Plus, text "manage plan". ${PAST_GRACE_STOP}`;

/**
 * The text manage_plan and the words of rule 11 send: a sign-in link to the buyer's account
 * page, where Plus is managed. It is a sign-in text, written in src/account/service.ts beside
 * the website's own, with the sign-in link's placeholder and LINK_LIFE_MINUTES: "You can change
 * your card or cancel Plus on your account page. Sign in here: {{link}} The link works once and
 * expires in 10 minutes."
 */
export { MANAGE_PLAN_TEXT } from "../account/service.js";

/**
 * What manage_plan and the words of rule 11 send when the chat's sign-in limits are reached for
 * now (LINKS_PER_HOUR and LINKS_PER_DAY in src/account/service.ts, counted for the chat's own
 * links apart from the form's). It says no link was sent and claims nothing of the earlier ones:
 * the limits count links made, and one of them may have expired or never arrived.
 */
export const MANAGE_PLAN_LIMIT_TEXT =
  "I can't send another sign-in link just yet. Use the newest one if it still works, or ask again later.";

/**
 * What manage_plan sends a buyer with no customer of the payment provider on record: no payment
 * of theirs has ever been taken, so there is no plan to manage. The whole messages of rule 11 do
 * not send it: for such a buyer they are any other text.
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

/**
 * Plus's checks against the free plan's, as the offer puts them: "two checks a day instead of
 * one". Undefined when Plus adds none.
 */
function checksGain(settings: PlanSettings): string | undefined {
  const free = settings.CHECK_TIMES_FREE.length;
  const plus = settings.CHECK_TIMES_PLUS.length;
  if (plus <= free) {
    return undefined;
  }
  return `${counted(plus, "check", "checks")} a day instead of ${NUMBER_WORDS[free] ?? String(free)}`;
}

/**
 * Plus's messages against the free plan's: "five times the messages" when it is a whole
 * multiple, "more messages" when it is not. Undefined when Plus adds none.
 */
function messagesGain(settings: PlanSettings): string | undefined {
  const free = settings.TEXTS_PER_MONTH_FREE;
  const plus = settings.TEXTS_PER_MONTH_PLUS;
  if (plus <= free) {
    return undefined;
  }
  const times = plus / free;
  return Number.isInteger(times)
    ? `${NUMBER_WORDS[times] ?? String(times)} times the messages`
    : "more messages";
}

/** "a", "a and b", "a, b, and c", or undefined for none. */
function listOf(items: (string | undefined)[]): string | undefined {
  const given = items.filter((item): item is string => item !== undefined);
  if (given.length <= 2) {
    return given.join(" and ") || undefined;
  }
  return `${given.slice(0, -1).join(", ")}, and ${given.at(-1)}`;
}
