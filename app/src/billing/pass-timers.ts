// What the two timers about a Buying Pass's end do (docs/pass.md, rule 9): the notice
// PASS_ENDING_NOTICE_DAYS before a live pass ends, and the text once one has ended at its time.
// Both are unasked texts, sent the way docs/timers.md sends one: no model is asked; the handler
// reads the pass again in the buyer's scope, under the buyer's lock, and sends fixed words through
// sendTimerText, which holds them to quiet hours and the day's cap, and the outbox to the opt-out.
// The timer pass plans them (src/timers/sweep.ts); nothing here writes a timer.

import { eq, sql } from "drizzle-orm";
import { PASS_TIMER_HELD, STALE_REASON, UNASKED_HELD } from "../actions/outbox.js";
import type { Db, Tx } from "../db/client.js";
import { passes } from "../db/schema/pass.js";
import { customers, type TimerKind } from "../db/schema.js";
import { type KindHandler, sendTimerText, type TimerSendDeps } from "../timers/handlers.js";
import { PASS_ENDED_TEXT_DAYS, PASS_NOTICE_LAST_HOURS } from "../timers/sweep.js";
import { timerTextKey } from "../timers/unasked.js";
import { keepNoticeIfStopped, keepRefusedPassText } from "./pass-store.js";
import { PASS_ENDED_TEXT, type PassSettings, passEndingText } from "./pass-wording.js";

const HOUR_MS = 3_600_000;

/**
 * Why the outbox ended a timer's text before the provider was asked: its own fixed words. Such a
 * text is planned again by the timer pass; any other failed text was refused by the provider.
 */
const HELD_BEFORE_THE_PROVIDER: readonly string[] = [
  ...Object.values(UNASKED_HELD),
  STALE_REASON,
  PASS_TIMER_HELD,
];

/** The pass a timer is about, as the timer pass wrote it, or undefined. */
function passIdOf(data: Record<string, unknown>): string | undefined {
  const id = data.passId;
  return typeof id === "string" && /^[0-9a-f-]{36}$/.test(id) ? id : undefined;
}

/** The pass a timer is about, read in the buyer's scope with the database's clock. */
async function passNow(tx: Tx, passId: string) {
  const [row] = await tx
    .select({
      status: passes.status,
      endReason: passes.endReason,
      endsAt: passes.endsAt,
      endedAt: passes.endedAt,
      asOf: sql<Date>`now()`.mapWith(passes.endsAt),
    })
    .from(passes)
    .where(eq(passes.id, passId))
    .limit(1);
  const [buyer] = await tx
    .select({ timezone: customers.timezone, unaskedOffAt: customers.unaskedOffAt })
    .from(customers)
    .limit(1);
  return row && buyer ? { ...row, buyer } : undefined;
}

/** The handlers of the two pass timers, for TimerHandlers' `more`. */
export function passTimerHandlers(
  deps: TimerSendDeps & { pass: PassSettings; db: Db },
): Partial<Record<TimerKind, KindHandler>> {
  /**
   * For a buyer who said STOP, the text is kept for their catch-up and not written (docs/pass.md,
   * rule 14); one the outbox held at its claim for a STOP since is kept the same way, and so is
   * one the texting provider refused (because the buyer opted out there, or for any other definite
   * reason), which is never offered again by itself. Nothing of it is dropped.
   */
  const keptOr =
    (kind: "pass_ending" | "pass_ended", send: KindHandler): KindHandler =>
    async (scope, timer) => {
      const passId = passIdOf(timer.data);
      const keep = () =>
        passId
          ? keepNoticeIfStopped(deps.db, { customerId: scope.customerId, passId, kind })
          : Promise.resolve(false);
      if (await keep()) {
        return KEPT_FOR_CATCH_UP;
      }
      const outcome = await send(scope, timer);
      if (outcome === "skipped: unasked texts are off" && (await keep())) {
        return KEPT_FOR_CATCH_UP;
      }
      if (
        outcome === "not sent: the text failed" &&
        passId &&
        (await keepRefusedPassText(deps.db, {
          customerId: scope.customerId,
          passId,
          kind,
          actionKey: timerTextKey(timer.id),
          heldBefore: HELD_BEFORE_THE_PROVIDER,
        }))
      ) {
        return KEPT_FOR_CATCH_UP;
      }
      return outcome;
    };
  return {
    pass_ending: keptOr("pass_ending", (scope, timer) =>
      sendTimerText(deps, scope, timer, async (tx) => {
        const passId = passIdOf(timer.data);
        const pass = passId ? await passNow(tx, passId) : undefined;
        if (pass?.status !== "live" || !pass.endsAt) {
          return { skip: "the pass is not live" };
        }
        if (pass.buyer.unaskedOffAt) {
          return { skip: "unasked texts are off" };
        }
        // Made for one end: a pass whose end is not that one says nothing.
        if (timer.subjectAt && timer.subjectAt.getTime() !== pass.endsAt.getTime()) {
          return { skip: "the pass's end is not the one the timer was made for" };
        }
        // Dropped, not sent late: within a day of the end the notice tells the buyer nothing.
        if (pass.endsAt.getTime() - pass.asOf.getTime() <= PASS_NOTICE_LAST_HOURS * HOUR_MS) {
          return { skip: "too late: the pass ends within a day" };
        }
        return {
          body: passEndingText(pass.endsAt, pass.buyer.timezone, deps.pass),
          // The outbox drops it at its claim once the pass is not live or the last day has come
          // (Sol's finding 12).
          passTimer: {
            passId: passId as string,
            kind: "pass_ending",
            until: new Date(pass.endsAt.getTime() - PASS_NOTICE_LAST_HOURS * HOUR_MS).toISOString(),
          },
        };
      }),
    ),
    pass_ended: keptOr("pass_ended", (scope, timer) =>
      sendTimerText(deps, scope, timer, async (tx) => {
        const passId = passIdOf(timer.data);
        const pass = passId ? await passNow(tx, passId) : undefined;
        if (pass?.status !== "ended" || pass.endReason !== "expired" || !pass.endedAt) {
          return { skip: "the pass did not end at its time" };
        }
        if (pass.buyer.unaskedOffAt) {
          return { skip: "unasked texts are off" };
        }
        if (pass.asOf.getTime() - pass.endedAt.getTime() > PASS_ENDED_TEXT_DAYS * 24 * HOUR_MS) {
          return { skip: "too late: the pass ended days ago" };
        }
        return {
          body: PASS_ENDED_TEXT,
          passTimer: {
            passId: passId as string,
            kind: "pass_ended",
            until: new Date(
              pass.endedAt.getTime() + PASS_ENDED_TEXT_DAYS * 24 * HOUR_MS,
            ).toISOString(),
          },
        };
      }),
    ),
  };
}

/** How a timer about a pass's end ends for a buyer who said STOP: kept for their catch-up. */
export const KEPT_FOR_CATCH_UP = "kept for the catch-up";
