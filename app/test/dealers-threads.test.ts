// Thread addresses (src/dealers/threads.ts): random, in letters a person cannot misread, and
// never given out twice, a closed thread's included.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { dealerThreads } from "../src/db/schema/pass.js";
import { customers } from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import {
  ADDRESS_ALPHABET,
  comparedAddress,
  openThread,
  threadAddress,
} from "../src/dealers/threads.js";
import { emailFault } from "../src/dealers/types.js";
import { freshDatabase, refusal } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

describe("a thread address", () => {
  it("is q- and sixteen characters of the alphabet, with no 0, o, 1, l or +", () => {
    expect(ADDRESS_ALPHABET).toHaveLength(32);
    expect(new Set(ADDRESS_ALPHABET).size).toBe(32);
    for (const misread of ["0", "o", "1", "l", "+"]) {
      expect(ADDRESS_ALPHABET).not.toContain(misread);
    }
    for (let at = 0; at < 200; at += 1) {
      const address = threadAddress("deals.example.org");
      expect(address).toMatch(/^q-[a-km-np-z2-9]{16}@deals\.example\.org$/);
      expect(
        emailFault({
          from: address,
          to: "sales@dealer.example",
          counterparty: "dealer",
          subject: "s",
          text: "t",
        }),
      ).toBeUndefined();
    }
  });

  it("is different every time, and uses every letter of its alphabet", () => {
    const made = Array.from({ length: 2000 }, () => threadAddress("deals.example.org"));
    expect(new Set(made).size).toBe(made.length);
    const used = new Set(made.flatMap((address) => [...address.slice(2, 18)]));
    expect([...used].sort().join("")).toBe([...ADDRESS_ALPHABET].sort().join(""));
  });

  it("is compared lower-cased and whole, with nothing read from its parts", () => {
    expect(comparedAddress("  Q-ABCDefghijkmnpqr@Deals.Example.org ")).toBe(
      "q-abcdefghijkmnpqr@deals.example.org",
    );
    expect(comparedAddress("q-abc+x@deals.example.org")).toBe("q-abc+x@deals.example.org");
  });
});

describe("a thread", () => {
  it("is opened on a fresh address, and its address is never given to another thread, closed or not", async () => {
    const [customer] = await systemRun(database.db, (tx) =>
      tx.insert(customers).values({}).returning({ id: customers.id }),
    );
    const scope = customerScope(database.db, customer?.id ?? "");
    const open = () =>
      systemRun(database.db, (tx) =>
        openThread(tx, {
          customerId: scope.customerId,
          counterparty: "dealer",
          theirAddress: "sales@dealer.example",
          domain: "deals.example.org",
        }),
      );
    const first = await open();
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerThreads)
        .set({ status: "closed", closedAt: new Date() })
        .where(eq(dealerThreads.id, first.id)),
    );
    const second = await open();
    expect(second.ourAddress).not.toBe(first.ourAddress);
    // The closed thread keeps its row and its address, and the address cannot be taken again.
    const [kept] = await systemRun(database.db, (tx) =>
      tx.select().from(dealerThreads).where(eq(dealerThreads.id, first.id)),
    );
    expect(kept?.ourAddress).toBe(first.ourAddress);
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.insert(dealerThreads).values({
            customerId: scope.customerId,
            counterparty: "dealer",
            ourAddress: first.ourAddress,
            theirAddress: "other@dealer.example",
          }),
        ),
      ),
    ).toContain("dealer_threads_our_address");
  });

  it("is not opened for an address code would not write", async () => {
    const [customer] = await systemRun(database.db, (tx) =>
      tx.insert(customers).values({}).returning({ id: customers.id }),
    );
    const scope = customerScope(database.db, customer?.id ?? "");
    await expect(
      systemRun(database.db, (tx) =>
        openThread(tx, {
          customerId: scope.customerId,
          counterparty: "dealer",
          theirAddress: "Sales <sales@dealer.example>",
          domain: "deals.example.org",
        }),
      ),
    ).rejects.toThrow("a thread cannot be opened");
  });
});
