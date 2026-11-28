// The seam between the runner and alerts (docs/alerts.md). The runner hands a search.found
// event to an AlertRunner and does nothing else with it. Only this file and the alert
// runner itself know what an alert run does.

import type { RunSummary } from "../agent/runner.js";
import type { Scope } from "../db/scope.js";
import type { SearchFound } from "../events/types.js";

export interface AlertRunInput {
  /** The buyer's scope, holding the event's claim: every transaction renews it. */
  scope: Scope;
  eventId: string;
  /** The event as it was stored, checked against its schema. */
  event: SearchFound;
  /**
   * Starts this event's model run, as the runner runs every other: trust "alert", the model
   * MODEL_ALERTS names, the tools toolsFor("alert") offers, the trace and the runner's limits.
   * The note is written by code and goes after the conversation, before the state note
   * (buildContext). It sends no fixed line when the run says nothing, and shares no contact
   * card. Call it at most once: an alert run that is not worth a model call is not made.
   */
  runModel(input: { conversationId: string; eventNote: string }): Promise<RunSummary>;
}

/** What a search.found event does. */
export interface AlertRunner {
  /**
   * Settles one search.found event. It throws to have the event tried again. After three
   * failed tries the runner drops the event in silence: an unasked text has no apology.
   */
  handle(input: AlertRunInput): Promise<RunSummary>;
}
