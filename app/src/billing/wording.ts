// The texts about the buyer's plan that code writes (docs/billing.md, "Fixed wording"). None
// of them is model output, and none carries a link to a checkout: a plan is bought on the account
// page only (since 2026-12-06, when Plus and its texted offers were retired).
//
// A text that names a limit or the price is built from the settings the plans are made from
// (entitlementsFor reads the same ones), so that a changed setting cannot make a text false.

import type { PaidPlan } from "../db/schema.js";
import type { PlanSettings } from "./entitlements.js";
import { planName } from "./plan-names.js";

/**
 * After a verified delivery moved the buyer onto a paid plan: a welcome that names the plan from
 * the one constant (src/billing/plan-names.ts) and says what texting is for, in the lead's words of
 * 2026-12-07. A paid plan is where texting starts, so the welcome is about texting and not about
 * how often searches are checked, which the account page says.
 */
export function nowPaidText(plan: PaidPlan): string {
  return `Welcome to ${planName(plan)}. Text me anytime about your vehicles, a quote, a repair, or your car search.`;
}

/**
 * What becomes of the buyer when their paid plan's subscription leaves them on Free, read from
 * stored rows in the transaction that changes the plan (`freeTextFacts` in src/billing/store.ts).
 */
export interface SearchesAtFree {
  /** Searches that are `active`. */
  active: number;
  /** Searches that are `paused`, kept and not checked. */
  paused: number;
  /**
   * Of the active searches inside Free's limit (the oldest first, as the check counts them), how
   * many the check will run and tell the buyer about by `alertsBy`: none when alerts reach nobody,
   * and by email none whose emails the buyer stopped (src/searches/check.ts holds those).
   */
  running: number;
  /**
   * How the alerts of those searches go now (channelOf, src/alerts/channel.ts): "text" while a
   * live Buying Pass still lets the buyer text, "mail" to an address the web account proved, else
   * "none". Unused while a grant is live.
   */
  alertsBy: "text" | "mail" | "none";
  /**
   * What still lets the buyer text once the paid plan is gone: their running 90 days of Plus
   * (`grant`, under which the searches go on as Plus runs them), a live Buying Pass (`pass`), or
   * nothing.
   */
  stillTexts: "grant" | "pass" | undefined;
  /**
   * Whether the subscription ended. False when the provider stopped retrying a failed payment
   * (`unpaid`) or paused the subscription (`paused`): it is still open and may go on, so the text
   * says only that the buyer is on Free, and nothing about a payment, which is Stripe's to tell
   * (rule 12).
   */
  ended: boolean;
}

/**
 * After a verified delivery moved the buyer back to the free plan. It says what really happens
 * (the lead's brief of 2026-12-07, and the Sol review of the same day): texting ends, since Free
 * does not text (the members gate, src/account/members-gate.ts), unless a running 90 days of Plus
 * or a live Buying Pass still lets the buyer text; the searches Free runs go on, checked as Free
 * checks them, only those whose alerts reach the buyer, by the way they now go; and the rest are
 * saved, since a search past Free's limit is kept and not checked (src/searches/check.ts) and is
 * checked again once the buyer pays again. Every clause is decided from `searches`, stored rows
 * the caller read in the transaction that changes the plan. A plan is bought on the account page.
 */
export function backToFreeText(settings: PlanSettings, searches: SearchesAtFree): string {
  if (searches.stillTexts === "grant") {
    const still = `Your 90 days of ${planName("owner_small")} are still on, and you'll be on Free when they end.`;
    return searches.ended ? `Your plan has ended. ${still}` : still;
  }
  const lead = searches.ended ? "Your plan has ended, so you're on Free" : "You're now on Free";
  const parts = [
    searches.stillTexts === "pass"
      ? `${lead}. Your Buying Pass still lets you text me.`
      : `${lead}, which doesn't include texting.`,
  ];
  const running =
    searches.alertsBy === "none"
      ? 0
      : Math.min(searches.running, searches.active, settings.SEARCHES_MAX_FREE);
  if (running > 0) {
    const which =
      running === 1
        ? "Your first search keeps"
        : `Your first ${counted(running, "search", "searches")} keep`;
    parts.push(
      `${which} running ${timesADay(settings.CHECK_TIMES_FREE.length)}, with alerts by ${searches.alertsBy === "text" ? "text" : "email"}.`,
    );
  }
  const saved = searches.active + searches.paused - running;
  if (saved > 0) {
    parts.push(
      `${running > 0 ? (saved === 1 ? "Your other search is" : "Your other searches are") : saved === 1 ? "Your search is" : "Your searches are"} saved for when you choose a plan again on your account page.`,
    );
  }
  return parts.join(" ");
}

/**
 * The last sentence of every past-the-grace line. Past the grace no model is asked, so a buyer
 * who asks to stop in words code does not read would otherwise never be told the one word that
 * turns unasked texts off (docs/billing.md, rule 4). Added 2026-12-01, from the research that
 * set the texting beside Twilio's messaging policy and the CTIA's guidelines.
 */
export const PAST_GRACE_STOP = "Text STOP to stop the texts I send first.";

/** What both past-the-grace lines open with. */
const PAST_GRACE_REACHED =
  "You've reached this month's messages. Your matches keep coming, and I can answer again when the month turns.";

/**
 * A buyer with no stored paid plan past the grace (one on a grant or a Buying Pass), at most once
 * in 24 hours: it offers nothing. The same words as the line without a link before 2026-12-06.
 */
export const PAST_GRACE_FREE = `${PAST_GRACE_REACHED} ${PAST_GRACE_STOP}`;

/**
 * A buyer on a paid plan past the grace, at most once in 24 hours. It names the whole message
 * that reaches the page that cancels the plan, which code acts on at every point in the month.
 */
export const PAST_GRACE_PAID = `${PAST_GRACE_REACHED} To change or cancel your plan, text "manage plan". ${PAST_GRACE_STOP}`;

/**
 * The text manage_plan and the words of rule 11 send: a sign-in link to the buyer's account
 * page, where a plan is managed. It is a sign-in text, written in src/account/service.ts beside
 * the website's own, with the sign-in link's placeholder and LINK_LIFE_MINUTES: "You can change
 * your card or cancel your plan on your account page. Sign in here: {{link}} The link works once and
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
export const PAST_GRACE_LINES = [PAST_GRACE_FREE, PAST_GRACE_PAID] as const;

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

function timesADay(count: number): string {
  if (count === 1) {
    return "once a day";
  }
  return count === 2 ? "twice a day" : `${counted(count, "time", "times")} a day`;
}

function counted(count: number, one: string, many: string): string {
  return `${NUMBER_WORDS[count] ?? String(count)} ${count === 1 ? one : many}`;
}
