// NOT BUILT YET: what a search.found event does until the alerts slice builds it
// (docs/alerts.md). It notes that it was handed the event and does nothing: no model run, no
// text. The slice replaces it in src/app.ts with the real AlertRunner.

import type { RunSummary } from "../agent/runner.js";
import type { SearchFound } from "../events/types.js";
import type { AlertRunInput, AlertRunner } from "./types.js";

export class StandInAlerts implements AlertRunner {
  /** Every event it was handed, oldest first. For tests. */
  readonly handled: SearchFound[] = [];

  async handle(input: AlertRunInput): Promise<RunSummary> {
    this.handled.push(input.event);
    return { status: "done", steps: 0, toolsUsed: [], replied: false };
  }
}
