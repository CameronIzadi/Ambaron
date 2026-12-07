// What the two timers about a Buying Pass's end do (docs/pass.md, rule 9): the notice
// PASS_ENDING_NOTICE_DAYS before a live pass ends, and the text once one has ended at its time.
// Both are unasked texts, sent the way docs/timers.md sends one: no model is asked; the handler
// reads the pass again in the buyer's scope, under the buyer's lock, and sends fixed words through
// sendTimerText, which holds them to quiet hours and the day's cap, and the outbox to the opt-out.
// Pacing holds them only as newsWaitsOnPacing (src/dealers/news.ts) says, when they would be
// recorded, and as the outbox's claim does; a text it holds is kept for the buyer's catch-up.
// The timer pass plans them (src/timers/sweep.ts); nothing here writes a timer.

import { eq, sql } from "drizzle-orm";
import { PASS_TIMER_HELD, STALE_REASON, UNASKED_HELD } from "../actions/outbox.js";
import type { Db, Tx } from "../db/client.js";
import { passes } from "../db/schema/pass.js";
import { customers, type TimerKind } from "../db/schema.js";
import { newsWaitsOnPacing } from "../dealers/news.js";
import { type KindHandler, sendTimerText, type TimerSendDeps } from "../timers/handlers.js";
import { DEFAULT_PACING, type PacingSettings } from "../timers/pacing.js";
import { DEFAULT_TIMEZONE } from "../timers/settings.js";
import { PASS_ENDED_TEXT_DAYS, PASS_NOTICE_LAST_HOURS } from "../timers/sweep.js";
import { timerTextKey } from "../timers/unasked.js";
import { openCreditOf, passCreditSettings } from "./pass-credit.js";
import { keepNoticeIfStopped, keepPassTextForCatchUp, keepRefusedPassText } from "./pass-store.js";
import {
  creditOfferText,
  PASS_ENDED_TEXT,
  type PassSettings,
  passEndingText,
} from "./pass-wording.js";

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
  deps: TimerSendDeps & {
    pass: PassSettings;
    db: Db;
    /** The ladder of pacing, for newsWaitsOnPacing. Left out, the provider's documented one. */
    pacing?: PacingSettings | undefined;
  },
): Partial<Record<TimerKind, KindHandler>> {
  /**
   * Whether pacing holds the text now, asked of newsWaitsOnPacing (src/dealers/news.ts), the one
   * place that decides it for news from dealers and for the pass's texts alike, under the buyer's
   * lock where the text would be recorded.
   */
  const paced = (tx: Tx, customerId: string, timezone: string | null) =>
    newsWaitsOnPacing(
      tx,
      { customerId, timezone: timezone ?? DEFAULT_TIMEZONE, now: deps.clock.now() },
      deps.pacing ?? DEFAULT_PACING,
    );
  /**
   * For a buyer who said STOP, the text is kept for their catch-up and not written (docs/pass.md,
   * rule 14); one the outbox held at its claim for a STOP since is kept the same way, and so is
   * one the texting provider refused (because the buyer opted out there, or for any other definite
   * reason), which is never offered again by itself. Nothing of it is dropped. The same for pacing:
   * a text newsWaitsOnPacing holds when it would be recorded, and one the outbox held at its claim
   * for a stored critical or opted_out (UNASKED_HELD.paced), is kept and not planned again: such a
   * status lifts only after the buyer texts, and the catch-up is what their next text brings.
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
        (outcome === `skipped: ${PACED_WHEN_RECORDED}` || outcome === "skipped: paced") &&
        passId &&
        (await keepPassTextForCatchUp(deps.db, { customerId: scope.customerId, passId, kind }))
      ) {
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
        if (await paced(tx, scope.customerId, pass.buyer.timezone)) {
          return { skip: PACED_WHEN_RECORDED };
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
        if (await paced(tx, scope.customerId, pass.buyer.timezone)) {
          return { skip: PACED_WHEN_RECORDED };
        }
        // The free quarter's offer while the pass's credit is open (docs/billing.md, "The free
        // quarter with a Buying Pass").
        const credit = await openCreditOf(tx, {
          customerId: scope.customerId,
          passId: passId as string,
        });
        return {
          body: credit
            ? `${PASS_ENDED_TEXT} ${creditOfferText(
                {
                  lapsesAt: credit.lapsesAt,
                  timezone: pass.buyer.timezone,
                  months: passCreditSettings().months,
                },
                false,
              )}`
            : PASS_ENDED_TEXT,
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

/**
 * How a timer about a pass's end ends for a buyer who said STOP, or whose text pacing holds: kept
 * for their catch-up, and not planned again.
 */
export const KEPT_FOR_CATCH_UP = "kept for the catch-up";

/** Why the check held a pass's timer text when it would have been recorded: newsWaitsOnPacing. */
export const PACED_WHEN_RECORDED = "pacing holds it when it would be recorded";
