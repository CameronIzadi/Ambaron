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
  return `Welcome to ${planName(plan)}. Text me anytime about your vehicles, a quote, a repair or your car search.`;
}

/** What became of the buyer's searches when their paid plan ended, read from stored rows. */
export interface SearchesAtFree {
  /** Searches that are `active`, which the check runs in the order they were made. */
  active: number;
  /** Searches that are `paused`, kept and not checked. */
  paused: number;
  /**
   * Whether alerts can now reach the buyer by email (channelOf's "mail": email to customers is on
   * and the web account proved an address). On Free nobody is texted, so without it a search finds
   * nobody to tell and is not checked (src/alerts/channel.ts).
   */
  byMail: boolean;
}

/**
 * After a verified delivery moved the buyer back to the free plan. It says what really happens
 * (the lead's brief of 2026-12-07): texting ends, since Free does not text (the members gate,
 * src/account/members-gate.ts); the searches Free runs go on, checked as Free checks them, with
 * alerts by email, only when there is such a search and an address to email; and the rest are
 * saved, since a search past Free's limit is kept and not checked (src/searches/check.ts) and is
 * checked again once the buyer pays again. Every clause is decided from `searches`, stored rows
 * the caller read in the transaction that changes the plan. A plan is bought on the account page.
 */
export function backToFreeText(settings: PlanSettings, searches: SearchesAtFree): string {
  const parts = ["Your plan has ended, so you're on Free, which doesn't include texting."];
  const running = searches.byMail ? Math.min(searches.active, settings.SEARCHES_MAX_FREE) : 0;
  if (running > 0) {
    const which =
      running === 1
        ? "Your first search keeps"
        : `Your first ${counted(running, "search", "searches")} keep`;
    parts.push(
      `${which} running ${timesADay(settings.CHECK_TIMES_FREE.length)}, with alerts by email.`,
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
