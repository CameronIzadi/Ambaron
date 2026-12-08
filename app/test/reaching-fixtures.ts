// What the tests of reaching dealers and shops by phone share (docs/reaching.md, docs/voice.md):
// a buyer with a live Buying Pass and a thread with a dealer on the list, one of our sending
// numbers, and a line that lends it to the thread. Every number here is in the 555 area code and
// every name is invented. Nothing reaches the network.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import { dealerThreads } from "../src/db/schema/pass.js";
import { dealerTextLines, textNumbers } from "../src/db/schema/reaching.js";
import { customers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { boundThread } from "./dealer-list-fixtures.js";

let numbered = 0;
/** A number of the North American plan in the 555 area code that no other test of the run uses. */
export function newNumber(): string {
  numbered += 1;
  const seven = 2_000_000 + ((numbered * 7919 + Math.floor(Math.random() * 1_000_000)) % 7_999_999);
  return `+1555${String(seven)}`;
}

export interface ThreadBuyer {
  customerId: string;
  threadId: string;
  dealerId: string;
  passId: string;
}

/** A customer with a live pass and an open thread with a dealer on the list, made as the owner. */
export async function buyerWithThread(db: Db): Promise<ThreadBuyer> {
  const [customer] = await systemRun(db, (tx) =>
    tx.insert(customers).values({}).returning({ id: customers.id }),
  );
  const customerId = customer?.id ?? "";
  const thread = await boundThread(db, customerId, {
    theirAddress: `sales-${randomUUID().slice(0, 8)}@dealer.example`,
  });
  return {
    customerId,
    threadId: thread.id,
    dealerId: thread.dealerId ?? "",
    passId: thread.passId ?? "",
  };
}

/** Another open thread of the same buyer's pass, with a new dealer. */
export async function anotherThread(db: Db, buyer: ThreadBuyer): Promise<ThreadBuyer> {
  const thread = await boundThread(db, buyer.customerId, {
    theirAddress: `sales-${randomUUID().slice(0, 8)}@dealer.example`,
  });
  return { ...buyer, threadId: thread.id, dealerId: thread.dealerId ?? "" };
}

/** One of our sending numbers, active. */
export async function ourNumber(
  db: Db,
  phone = newNumber(),
): Promise<{ id: string; phone: string }> {
  const [row] = await systemRun(db, (tx) =>
    tx.insert(textNumbers).values({ phone }).returning({ id: textNumbers.id }),
  );
  return { id: row?.id ?? "", phone };
}

/** A line lending one of our numbers to the buyer's thread, made as the owner. */
export async function lentLine(
  db: Db,
  buyer: ThreadBuyer,
  options: { number?: { id: string; phone: string }; theirs?: string } = {},
): Promise<{ lineId: string; ours: string; theirs: string; numberId: string }> {
  const number = options.number ?? (await ourNumber(db));
  const theirs = options.theirs ?? newNumber();
  const [line] = await systemRun(db, (tx) =>
    tx
      .insert(dealerTextLines)
      .values({
        customerId: buyer.customerId,
        threadId: buyer.threadId,
        dealerId: buyer.dealerId,
        numberId: number.id,
        ourPhone: number.phone,
        theirPhone: theirs,
      })
      .returning({ id: dealerTextLines.id }),
  );
  return { lineId: line?.id ?? "", ours: number.phone, theirs, numberId: number.id };
}

/** The thread as stored, read as the owner. */
export async function threadOf(db: Db, threadId: string) {
  const [row] = await systemRun(db, (tx) =>
    tx.select().from(dealerThreads).where(eq(dealerThreads.id, threadId)),
  );
  return row;
}
