// The seam between the runner and alerts (docs/alerts.md). The runner hands a search.found
// event to an AlertRunner and does nothing else with it. Only this file and the alert
// runner itself know what an alert run does.

import type { ActionRow } from "../actions/outbox.js";
import type { RunSummary } from "../agent/runner.js";
import type { Claim, Scope } from "../db/scope.js";
import type { SearchFound } from "../events/types.js";
import type { PacingSettings } from "../timers/pacing.js";

/** One car of a search.found event, as the event names it. */
export type AlertItem = SearchFound["items"][number];

/**
 * What an alert run's tools are told about its event: the search and the items that still
 * stand, as code checked them against the buyer's stored rows before the model was asked.
 * The tools take listing ids from the model and accept only these, so the model never names
 * a search, a customer or a car the check did not report.
 */
export interface AlertFacts {
  searchId: string;
  items: readonly AlertItem[];
  /** The limits code holds an alert to, from the settings. */
  limits: AlertLimits;
  /**
   * How the alert reaches the buyer, as the alert runner found it (src/alerts/channel.ts): by
   * text, or by email (docs/alerts.md, "Alerts by email"). Left out, by text.
   */
  channel?: "text" | "mail" | undefined;
}

/** The settings an alert is checked against when it is decided and again when it is recorded. */
export interface AlertLimits {
  quietStartHour: number;
  quietEndHour: number;
  unaskedPerDay: number;
  PRICE_DROP_MIN_DOLLARS: number;
  PRICE_DROP_MIN_PERCENT: number;
  /**
   * The ladder of pacing (docs/alerts.md, rule 13). Left out, the provider's documented ladder
   * (DEFAULT_PACING), which is also the settings' default.
   */
  pacing?: PacingSettings | undefined;
}

export interface AlertRunInput {
  /** The buyer's scope, holding the event's claim: every transaction renews it. */
  scope: Scope;
  eventId: string;
  /** The event as it was stored, checked against its schema. */
  event: SearchFound;
  /** When the router stored the event (its received_at), on the app's clock. */
  receivedAt: Date;
  /**
   * Starts this event's model run, as the runner runs every other: trust "alert", the model
   * MODEL_ALERTS names, the tools toolsFor("alert") offers, the trace and the runner's limits.
   * The note is written by code and goes after the conversation, before the state note
   * (buildContext). `alert` reaches the run's tools through their context. It sends no fixed
   * line when the run says nothing, shares no contact card, and never sends a plain-text
   * answer as a reply. Call it at most once: an alert run that is not worth a model call is
   * not made. `maxSteps` is the most times the model is asked in this run, in place of the
   * runner's own limit; the alert runner always gives it (ALERT_MODEL_CALLS).
   */
  runModel(input: {
    conversationId: string;
    eventNote: string;
    alert: AlertFacts;
    maxSteps?: number | undefined;
  }): Promise<RunSummary>;
}

/**
 * What turn_off_texts is handed to reach the owner's write of `customers.unasked_off_at`
 * (unaskedTextsSwitch in src/alerts/store.ts), since the run role cannot write the column and no
 * tool is handed the database. It has one method, and it turns texts off: nothing a tool holds
 * can turn them back on, which only the buyer's own START does.
 */
export interface UnaskedTextsSwitch {
  /**
   * Turns the buyer's unasked texts off and records code's one confirmation under the event's
   * opt-out key, as the opt-out gate's `stop` does, but never asking the texting provider to
   * override its block. "already_off" when they were off already: nothing is written or recorded.
   * Throws ClaimLost, writing nothing, when the run no longer holds its event.
   */
  turnOff(input: {
    customerId: string;
    eventId: string;
    conversationId: string;
    now: Date;
    claim: Claim | undefined;
  }): Promise<{ turned: "off"; text: ActionRow } | { turned: "already_off" }>;
}

/** What a search.found event does. */
export interface AlertRunner {
  /**
   * Settles one search.found event. It throws to have the event tried again. After three
   * failed tries the runner drops the event in silence: an unasked text has no apology.
   */
  handle(input: AlertRunInput): Promise<RunSummary>;
}
