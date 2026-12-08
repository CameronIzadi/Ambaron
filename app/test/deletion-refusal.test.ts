// A buyer with a row in any of the Buying Pass's older tables is refused, and nothing of theirs is
// changed (docs/deletion.md, "The twelve tables"). A pilot buyer has none; the Buying Pass stream lifts
// this before a pass is sold. Every dealer, buyer and address here is invented.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/client.js";
import {
  dealerFutureQuestions,
  dealerOptins,
  dealerSendReceipts,
  dealerSuppressionSources,
  dealerSuppressions,
  dealers,
  passDealers,
  passes,
} from "../src/db/schema/pass.js";
import { dealerTextLines, dealerTexts, textNumbers } from "../src/db/schema/reaching.js";
import { actions, customers, signinLinks, webSessions } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { QuoteStore } from "../src/dealers/quote-store.js";
import { openThread } from "../src/dealers/threads.js";
import { PASS_TABLES } from "../src/deletion/door.js";
import { PASS_REFUSAL_TEXT } from "../src/deletion/wording.js";
import { type Buyer, deletionApp, deletionRows, textedBuyer } from "./deletion-fixtures.js";
import { freshDatabase, type Harness, type TestDatabase } from "./helpers.js";
import { NOW, newBuyer, PRINTED, PRINTED_TOTAL } from "./quote-fixtures.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const DOMAIN = "deals.example.org";

async function dealer(tx: Tx): Promise<string> {
  const ref = `refusal-${randomUUID().slice(0, 8)}`;
  const [row] = await tx
    .insert(dealers)
    .values({ provider: "stand-in", providerRef: ref, name: `${ref} Motors` })
    .returning({ id: dealers.id });
  return row?.id ?? "";
}

async function pass(tx: Tx, customerId: string): Promise<string> {
  const [row] = await tx
    .insert(passes)
    .values({
      customerId,
      provider: "stand-in",
      providerSessionId: `cs_test_${randomUUID().replaceAll("-", "")}`,
      offeredAt: new Date(),
    })
    .returning({ id: passes.id });
  return row?.id ?? "";
}

async function thread(tx: Tx, customerId: string): Promise<string> {
  const made = await openThread(tx, {
    customerId,
    counterparty: "dealer",
    theirAddress: `sales-${randomUUID().slice(0, 8)}@dealer.example`,
    domain: DOMAIN,
  });
  return made.id;
}

/** A phone number of the North American plan no other row of this file uses. */
function phone(): string {
  return `+1555${String(Math.floor(2_000_000 + Math.random() * 7_999_999))}`;
}

/** One of our numbers lent to a new pass thread of the buyer's (docs/reaching.md). */
async function textLine(
  tx: Tx,
  customerId: string,
): Promise<{ lineId: string; threadId: string; ours: string; theirs: string }> {
  const dealerId = await dealer(tx);
  const made = await openThread(tx, {
    customerId,
    counterparty: "dealer",
    theirAddress: `sales-${randomUUID().slice(0, 8)}@dealer.example`,
    domain: DOMAIN,
    about: {
      passId: await pass(tx, customerId),
      listingId: null,
      dealerId,
      wave: 1,
      reachedBy: "published_sales_address",
    },
  });
  const ours = phone();
  const theirs = phone();
  const [number] = await tx
    .insert(textNumbers)
    .values({ phone: ours })
    .returning({ id: textNumbers.id });
  const [line] = await tx
    .insert(dealerTextLines)
    .values({
      customerId,
      threadId: made.id,
      dealerId,
      numberId: number?.id ?? "",
      ourPhone: ours,
      theirPhone: theirs,
    })
    .returning({ id: dealerTextLines.id });
  return { lineId: line?.id ?? "", threadId: made.id, ours, theirs };
}

/**
 * For each of the twelve tables, a buyer with a row in it, made as each table's own writer makes
 * one or as the owner: the rows a table needs to point at come with it, and every one of those is
 * itself in a Buying Pass table.
 */
const WITH_A_ROW_IN: Record<
  (typeof PASS_TABLES)[number],
  (h: Harness, buyer: Buyer) => Promise<void>
> = {
  passes: (h, buyer) => systemRun(h.ambaron.db, (tx) => pass(tx, buyer.customerId)).then(() => {}),
  dealer_threads: (h, buyer) =>
    systemRun(h.ambaron.db, (tx) => thread(tx, buyer.customerId)).then(() => {}),
  dealer_emails: async () => {},
  dealer_quotes: async () => {},
  dealer_quote_lines: async () => {},
  pass_dealers: (h, buyer) =>
    systemRun(h.ambaron.db, async (tx) => {
      await tx.insert(passDealers).values({
        customerId: buyer.customerId,
        passId: await pass(tx, buyer.customerId),
        dealerId: await dealer(tx),
        reach: "published_sales_address",
        hasForm: "no",
        formDemandsPhone: "no",
        lookedAt: new Date(),
      });
    }),
  dealer_send_receipts: (h, buyer) =>
    systemRun(h.ambaron.db, async (tx) => {
      const [action] = await tx
        .insert(actions)
        .values({
          customerId: buyer.customerId,
          kind: "email.send",
          idempotencyKey: `refusal-${randomUUID()}`,
          payload: {},
          status: "sending",
          policyReason: "for a test",
        })
        .returning({ id: actions.id });
      await tx.insert(dealerSendReceipts).values({
        kind: "email",
        provider: "stand-in",
        recipient: "sales@dealer.example",
        customerId: buyer.customerId,
        threadId: await thread(tx, buyer.customerId),
        actionId: action?.id ?? "",
        state: "sending",
      });
    }),
  dealer_future_questions: async () => {},
  dealer_optins: (h, buyer) =>
    systemRun(h.ambaron.db, async (tx) => {
      await tx.insert(dealerOptins).values({
        dealerId: await dealer(tx),
        door: "logged_reply",
        designatedAddress: "leads@dealer.example",
        agreedAt: new Date(),
        replyFrom: "pat@dealer.example",
        customerId: buyer.customerId,
        status: "unconfirmed",
        confirmation: "held",
      });
    }),
  dealer_text_lines: (h, buyer) =>
    systemRun(h.ambaron.db, (tx) => textLine(tx, buyer.customerId)).then(() => {}),
  dealer_texts: (h, buyer) =>
    systemRun(h.ambaron.db, async (tx) => {
      const line = await textLine(tx, buyer.customerId);
      const [action] = await tx
        .insert(actions)
        .values({
          customerId: buyer.customerId,
          kind: "dealer_text.send",
          idempotencyKey: `refusal-${randomUUID()}`,
          payload: { threadId: line.threadId },
          status: "sent",
          policyReason: "for a test",
        })
        .returning({ id: actions.id });
      await tx.insert(dealerTexts).values({
        customerId: buyer.customerId,
        threadId: line.threadId,
        lineId: line.lineId,
        direction: "out",
        fromPhone: line.ours,
        toPhone: line.theirs,
        body: "For a test.",
        actionId: action?.id ?? "",
      });
    }),
  dealer_suppression_sources: (h, buyer) =>
    systemRun(h.ambaron.db, async (tx) => {
      const [no] = await tx
        .insert(dealerSuppressions)
        .values({ scope: "dealer", dealerId: await dealer(tx), reason: "manual" })
        .returning({ id: dealerSuppressions.id });
      await tx.insert(dealerSuppressionSources).values({
        suppressionId: no?.id ?? "",
        customerId: buyer.customerId,
        note: "for a test",
      });
    }),
};

/** A buyer of the quote fixtures: a thread and a dealer's email, and with `quote` its quote too. */
async function quoteBuyer(h: Harness, what: "email" | "quote" | "question"): Promise<Buyer> {
  const made = await newBuyer(database);
  if (what === "quote") {
    const store = new QuoteStore({
      db: database.db,
      clock: { now: () => NOW },
      toleranceCents: 500,
    });
    const answer = await store.record({
      customerId: made.scope.customerId,
      claim: made.claim,
      emailId: made.emailId,
      attachmentNumber: null,
      vinHint: null,
      statedTotalCents: PRINTED_TOTAL,
      lines: PRINTED,
    });
    expect(answer.status).toBe("recorded");
  }
  if (what === "question") {
    await systemRun(h.ambaron.db, async (tx) => {
      await tx.insert(dealerFutureQuestions).values({
        customerId: made.scope.customerId,
        threadId: made.threadId,
        emailId: made.emailId,
        dealerId: await dealer(tx),
        askedAt: new Date(),
      });
    });
  }
  return { phone: "", customerId: made.scope.customerId, scope: made.scope };
}

/** What a refusal must leave as it was. */
async function untouched(h: Harness, customerId: string) {
  return systemRun(h.ambaron.db, async (tx) => ({
    closingAt: (
      await tx
        .select({ closingAt: customers.closingAt })
        .from(customers)
        .where(eq(customers.id, customerId))
    )[0]?.closingAt,
    sessions: (
      await tx
        .select({ endedAt: webSessions.endedAt })
        .from(webSessions)
        .where(eq(webSessions.customerId, customerId))
    ).map((row) => row.endedAt),
    links: (
      await tx
        .select({ id: signinLinks.id })
        .from(signinLinks)
        .where(eq(signinLinks.customerId, customerId))
    ).length,
  }));
}

describe("a buyer with a row in a Buying Pass table", () => {
  it("names the twelve tables, and only those", () => {
    expect([...PASS_TABLES].sort()).toEqual(
      [
        "dealer_emails",
        "dealer_future_questions",
        "dealer_optins",
        "dealer_quote_lines",
        "dealer_quotes",
        "dealer_send_receipts",
        "dealer_suppression_sources",
        "dealer_text_lines",
        "dealer_texts",
        "dealer_threads",
        "pass_dealers",
        "passes",
      ].sort(),
    );
    expect(PASS_TABLES).not.toContain("pass_asks");
    expect(PASS_REFUSAL_TEXT).toBe(
      "We can't delete this account from the website yet because it has a Buying Pass. Nothing was deleted.",
    );
  });

  for (const table of PASS_TABLES) {
    it(`is refused when it has a row in ${table}, and nothing of theirs is changed`, async () => {
      const h = deletionApp(database);
      const buyer =
        table === "dealer_emails"
          ? await quoteBuyer(h, "email")
          : table === "dealer_quotes" || table === "dealer_quote_lines"
            ? await quoteBuyer(h, "quote")
            : table === "dealer_future_questions"
              ? await quoteBuyer(h, "question")
              : await textedBuyer(h);
      await WITH_A_ROW_IN[table](h, buyer);
      // The table has a row of the buyer's.
      const [own] = await systemRun(h.ambaron.db, (tx) =>
        tx.execute(
          sql`select count(*)::int as n from ${sql.identifier(table)} where customer_id = ${buyer.customerId}::uuid`,
        ),
      ).then(
        (result) =>
          (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as {
            n: number;
          }[],
      );
      expect(own?.n, table).toBeGreaterThan(0);
      const before = await untouched(h, buyer.customerId);
      const deletionsBefore = await deletionRows(h);

      expect(await h.ambaron.deletions.check(buyer.customerId)).toEqual({
        allowed: false,
        reason: "has_pass_rows",
      });
      expect(await h.ambaron.deletions.deleteBuyer(buyer.customerId)).toEqual({
        status: "refused",
        reason: "has_pass_rows",
      });
      expect(await untouched(h, buyer.customerId)).toEqual(before);
      expect(before.closingAt).toBeNull();
      expect(await deletionRows(h)).toEqual(deletionsBefore);
    });
  }

  it("leaves a texted buyer's sessions alive when refused", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    h.ambaron.account.requestLink(buyer.phone);
    await h.ambaron.account.settled();
    const token = /sign-in-link\/([A-Za-z0-9_-]{43})/.exec(
      h.messaging.bodies(buyer.phone).at(-1) ?? "",
    )?.[1];
    const secret = await h.ambaron.account.redeemLink(token ?? "");
    await systemRun(h.ambaron.db, (tx) => pass(tx, buyer.customerId));
    expect((await h.ambaron.deletions.deleteBuyer(buyer.customerId)).status).toBe("refused");
    expect(await h.ambaron.account.session(secret)).toMatchObject({ customerId: buyer.customerId });
  });
});
