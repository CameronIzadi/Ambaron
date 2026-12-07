// Housekeeping's emails to customers (docs/alerts.md, "Alerts by email"; docs/timers.md): the idle
// pause of a search whose emails nobody reads, and the reminder before a Buying Pass's free quarter
// lapses. Each email is recorded once, in the same transaction as the change it tells of, under a
// key of its own, and then sent through the outbox: rule 3, and an unknown outcome is never tried
// again.
//
// Owner role: the passes find what is due across customers, and pausing a search is a write the
// run role may make only from a texted run. Every statement names its customer.

import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { mailAddressOf } from "../account/service.js";
import type { Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { creditsDueReminder, markCreditReminded } from "../billing/pass-credit.js";
import type { Clock } from "../core/clock.js";
import type { Db } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { customers, searches, webAccounts } from "../db/schema.js";
import { customerScope, systemRun } from "../db/scope.js";
import type { ChannelOf } from "./channel.js";
import { creditReminderLead, pausedLead } from "./mail.js";
import { mailStopOf } from "./mail-store.js";

const DAY_MS = 24 * 60 * 60_000;
/** The most searches one pass looks at, and the most credits it reminds of. */
const IDLE_PER_PASS = 100;
const CREDITS_PER_PASS = 50;

export interface MailHousekeepingDeps {
  db: Db;
  clock: Clock;
  outbox: Outbox;
  /** Which way a customer's alerts go: the idle pause by email is for "mail" customers only. */
  channelOf: ChannelOf;
  /** MAIL_IDLE_PAUSE_DAYS. */
  idleDays: number;
  /** Where the website is, for the account link in a reminder. */
  baseUrl: string;
}

/** The key of a search's pause email: one for each quiet stretch the pause ends. */
export function pausedMailKey(searchId: string, since: Date): string {
  return `mail-paused:${searchId}:${since.toISOString()}`;
}

/** The key of a credit's reminder email: one for each credit. */
export function creditReminderKey(creditId: string): string {
  return `mail-credit-reminder:${creditId}`;
}

/** The last sign the customer read what Ambaron sends, for one search: the latest of three. */
const lastSign = sql<Date>`greatest(coalesce(${customers.mailActiveAt}, 'epoch'::timestamptz), coalesce(${searches.resumedAt}, 'epoch'::timestamptz), ${searches.createdAt})`;

export class MailHousekeeping {
  constructor(private readonly deps: MailHousekeepingDeps) {}

  /**
   * Pauses each running search of a customer reached by email that has had no sign of reading for
   * MAIL_IDLE_PAUSE_DAYS (a click through a car link, a signed-in visit, or the search made, changed
   * or resumed since), with one email that carries a Resume link. Opens are never a sign: an image
   * that loads is a mail program's, not a person's. A search whose emails are stopped is left as it
   * is: its check is held, and nothing would tell the customer. Returns how many it paused.
   */
  async idlePause(): Promise<number> {
    const now = this.deps.clock.now();
    const cutoff = new Date(now.getTime() - this.deps.idleDays * DAY_MS);
    let paused = 0;
    // Only searches that could be paused by email are read, filtered in SQL before the batch's
    // limit: still running, quiet past the cutoff, the customer not closing, neither the customer's
    // email nor the search's stopped, and an address to write to (as mailAddressOf finds one). And
    // the pass pages on past what it skips (a customer Ambaron texts, which only channelOf can
    // tell), so a hundred such searches at the head never keep it from the ones behind them.
    let after: { createdAt: Date; id: string } | undefined;
    for (;;) {
      const page = await systemRun(this.deps.db, (tx) =>
        tx
          .select({
            id: searches.id,
            customerId: searches.customerId,
            createdAt: searches.createdAt,
          })
          .from(searches)
          .innerJoin(customers, eq(customers.id, searches.customerId))
          .where(
            and(
              eq(searches.status, "active"),
              isNull(customers.closingAt),
              isNull(customers.mailOffAt),
              isNull(searches.mailOffAt),
              sql`exists (select 1 from ${webAccounts} where ${webAccounts.customerId} = ${searches.customerId} and (${webAccounts.provedEmail} is not null or (${webAccounts.googleEmail} is not null and ${webAccounts.googleAuthoritative})))`,
              sql`${lastSign} <= ${cutoff.toISOString()}::timestamptz`,
              after
                ? sql`(${searches.createdAt}, ${searches.id}) > (${after.createdAt.toISOString()}::timestamptz, ${after.id}::uuid)`
                : undefined,
            ),
          )
          .orderBy(asc(searches.createdAt), asc(searches.id))
          .limit(IDLE_PER_PASS),
      );
      for (const search of page) {
        if (await this.pauseOne(search, cutoff, now)) {
          paused += 1;
        }
      }
      const last = page.at(-1);
      if (page.length < IDLE_PER_PASS || !last) {
        return paused;
      }
      after = { createdAt: last.createdAt, id: last.id };
    }
  }

  /** Pauses one quiet search of a customer reached by email, with its email. True when it did. */
  private async pauseOne(
    search: { id: string; customerId: string },
    cutoff: Date,
    now: Date,
  ): Promise<boolean> {
    // Asked outside the transaction, with the check's own function: a customer Ambaron texts
    // keeps the texted question and pause (src/timers/sweep.ts).
    if ((await this.deps.channelOf(search.customerId)) !== "mail") {
      return false;
    }
    const recorded = await systemRun(this.deps.db, async (tx) => {
      await lockCustomer(tx, search.customerId);
      // Read again under the lock: a click or a visit may have come in since.
      const [row] = await tx
        .select({ status: searches.status, since: lastSign.mapWith(searches.createdAt) })
        .from(searches)
        .innerJoin(customers, eq(customers.id, searches.customerId))
        .where(and(eq(searches.id, search.id), isNull(customers.closingAt)));
      if (row?.status !== "active" || row.since.getTime() > cutoff.getTime()) {
        return undefined;
      }
      if ((await mailStopOf(tx, search.customerId, search.id)) !== undefined) {
        return undefined;
      }
      await tx
        .update(searches)
        // The pause's moment, which its email's Resume link names (drizzle/0074).
        .set({ status: "paused", idlePausedAt: now })
        .where(and(eq(searches.id, search.id), eq(searches.status, "active")));
      const { action } = await this.deps.outbox.record(tx, {
        customerId: search.customerId,
        kind: "mail.send",
        idempotencyKey: pausedMailKey(search.id, row.since),
        payload: {
          kind: "paused",
          searchId: search.id,
          lead: pausedLead(this.deps.idleDays),
          unasked: true,
        },
        status: "approved",
        grant: allowMessageToCustomer(
          "the email that tells the customer their quiet search was paused, with its Resume link",
        ),
      });
      return action.id;
    });
    if (recorded === undefined) {
      return false;
    }
    await this.deps.outbox.dispatch(customerScope(this.deps.db, search.customerId), recorded);
    return true;
  }

  /**
   * One email for each Buying Pass credit whose free quarter lapses within the reminder's days and
   * has not been started (creditsDueReminder), marked reminded in the transaction that records it,
   * so it is never sent twice. A customer with no address to email is marked too: nothing could
   * reach them, and a credit left unmarked would come back at the head of every pass. Returns how
   * many emails it recorded.
   */
  async creditReminders(): Promise<number> {
    const due = await creditsDueReminder(this.deps.db, { limit: CREDITS_PER_PASS });
    const accountLink = new URL("/account", this.deps.baseUrl).href;
    let recorded = 0;
    for (const credit of due) {
      const id = await systemRun(this.deps.db, async (tx) => {
        await lockCustomer(tx, credit.customerId);
        if (!(await markCreditReminded(tx, credit.id))) {
          return undefined;
        }
        if ((await mailAddressOf(tx, credit.customerId)) === undefined) {
          return undefined;
        }
        const { action } = await this.deps.outbox.record(tx, {
          customerId: credit.customerId,
          kind: "mail.send",
          idempotencyKey: creditReminderKey(credit.id),
          payload: {
            kind: "credit_reminder",
            lead: creditReminderLead(credit.lapsesAt, accountLink),
            credit: { id: credit.id, lapsesAt: credit.lapsesAt.toISOString() },
          },
          status: "approved",
          grant: allowMessageToCustomer(
            "the reminder that the customer's own free quarter is about to lapse unstarted",
          ),
        });
        return action.id;
      });
      if (id !== undefined) {
        recorded += 1;
        await this.deps.outbox.dispatch(customerScope(this.deps.db, credit.customerId), id);
      }
    }
    return recorded;
  }
}
