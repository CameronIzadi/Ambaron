// "pause", "resume" and "end my search" as whole messages, which code acts on by itself once
// a buyer is past their plan's texts (docs/billing.md, rule 4): a buyer must always be able to
// stop. The registry, and when it is asked, are in src/billing/allowance.ts.
//
// Each handler changes the searches and writes down its one fixed text in one transaction
// under the buyer's lock, keyed from the event's id. Asked again for the same event, it finds
// that text by its key and only sends it, so it gives the same answer and changes nothing twice.

import { and, eq, inArray } from "drizzle-orm";
import type { Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import type { CommandInput, WholeMessageCommands } from "../billing/allowance.js";
import type { PlanSettings } from "../billing/entitlements.js";
import { entitlementsIn } from "../billing/standing.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { actions, type SearchStatus, searches } from "../db/schema.js";
import { fieldsOf, type SearchRow } from "./fields.js";
import { buyerSearches, LIVE_STATUSES, placesTaken } from "./store.js";
import {
  endedText,
  NO_SEARCH_TO_END,
  NO_SEARCH_TO_PAUSE,
  NO_SEARCH_TO_RESUME,
  pausedText,
  RESUME_OVER_LIMIT,
  resumedText,
} from "./wording.js";

export interface SearchCommandDeps {
  outbox: Outbox;
  clock: Clock;
  config: PlanSettings;
}

type Work = (tx: Tx, input: CommandInput) => Promise<string>;

/** Moves these searches to a status, from the statuses named, and returns the ones it moved. */
async function move(
  tx: Tx,
  rows: readonly SearchRow[],
  from: readonly SearchStatus[],
  to: SearchStatus,
  now: Date,
): Promise<SearchRow[]> {
  if (rows.length === 0) {
    return [];
  }
  const moved = await tx
    .update(searches)
    .set({
      status: to,
      ...(to === "ended" ? { endedAt: now } : {}),
      // A resume is recorded with the search, in the same transaction, so the check counts its
      // lateness from it (docs/searches.md, rule 9).
      ...(to === "active" ? { resumedAt: now } : {}),
    })
    .where(
      and(
        inArray(
          searches.id,
          rows.map((row) => row.id),
        ),
        inArray(searches.status, [...from]),
      ),
    )
    .returning({ id: searches.id });
  return rows.filter((row) => moved.some((entry) => entry.id === row.id));
}

/** Registers the three commands of the buyer's searches. */
export function registerSearchCommands(
  commands: WholeMessageCommands,
  deps: SearchCommandDeps,
): void {
  const command = (words: string, work: Work) => {
    commands.register(words, async (input) => {
      const key = idempotencyKey("search-command", words, input.eventId);
      const action = await input.scope.run(async (tx) => {
        await lockCustomer(tx, input.scope.customerId);
        const earlier = await deps.outbox.findByKey(tx, key);
        if (earlier) {
          return earlier;
        }
        const body = await work(tx, input);
        const { action: recorded } = await deps.outbox.record(tx, {
          customerId: input.scope.customerId,
          kind: "message.send",
          idempotencyKey: key,
          payload: { conversationId: input.message.conversationId, body, notice: true },
          status: "approved",
          grant: allowMessageToCustomer("a fixed text about the buyer's searches"),
        });
        return recorded;
      });
      await deps.outbox.dispatch(input.scope, action.id);
      return "done";
    });
  };

  command("pause", async (tx) => {
    const running = await buyerSearches(tx, ["active"]);
    const paused = await move(tx, running, ["active"], "paused", deps.clock.now());
    return paused.length > 0
      ? paused.map((row) => pausedText(fieldsOf(row))).join("\n")
      : NO_SEARCH_TO_PAUSE;
  });

  command("resume", async (tx, input) => {
    const allowed = await entitlementsIn(tx, input.scope.customerId, deps.config);
    const paused = await buyerSearches(tx, ["paused"]);
    // Only a search whose read-back went out may run again (rule 2), newest first, inside
    // the plan's limit.
    const sent = await tx
      .select({ id: actions.id })
      .from(actions)
      .where(
        and(
          inArray(
            actions.id,
            paused.flatMap((row) => (row.readBackActionId ? [row.readBackActionId] : [])),
          ),
          eq(actions.status, "sent"),
        ),
      );
    const runnable = paused.filter((row) =>
      sent.some((entry) => entry.id === row.readBackActionId),
    );
    const room = Math.max(0, allowed.searchesMax - (await placesTaken(tx)));
    const resumed = await move(tx, runnable.slice(0, room), ["paused"], "active", deps.clock.now());
    if (resumed.length > 0) {
      return resumed.map((row) => resumedText(fieldsOf(row), allowed.checkTimes.length)).join("\n");
    }
    return runnable.length > 0 ? RESUME_OVER_LIMIT : NO_SEARCH_TO_RESUME;
  });

  command("end my search", async (tx) => {
    const live = await buyerSearches(tx, LIVE_STATUSES);
    const ended = await move(tx, live, LIVE_STATUSES, "ended", deps.clock.now());
    return ended.length > 0
      ? ended.map((row) => endedText(fieldsOf(row))).join("\n")
      : NO_SEARCH_TO_END;
  });
}
