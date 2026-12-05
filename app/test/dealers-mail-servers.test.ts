// The one MX lookup before a published address is taken into the dealer list
// (src/dealers/mail-servers.ts, storeSiteReading in src/dealers/directory.ts, reachOf in
// src/dealers/reach.ts). Nothing reaches DNS: the real lookup is given a resolver of the test's
// own, and the list is given the stand-in.

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { dealers } from "../src/db/schema/pass.js";
import { systemRun } from "../src/db/scope.js";
import { ensureDealer, storeSiteReading } from "../src/dealers/directory.js";
import {
  checkOfError,
  checkOfRecords,
  DnsMailServers,
  type MxResolver,
  StandInMailServers,
} from "../src/dealers/mail-servers.js";
import { dealerById, reachOfDealer } from "../src/dealers/reach.js";
import { readingWith, unique } from "./dealer-list-fixtures.js";
import { freshDatabase } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const failure = (code: string) => Object.assign(new Error(code), { code });

describe("what an MX answer says", () => {
  it("accepts a named host, and reads RFC 7505's null MX and an empty answer as no mail", () => {
    expect(checkOfRecords([{ priority: 10, exchange: "mx.dealer.example" }])).toBe("accepts");
    expect(checkOfRecords([{ priority: 0, exchange: "" }])).toBe("null_mx");
    expect(checkOfRecords([{ priority: 0, exchange: "." }])).toBe("null_mx");
    expect(checkOfRecords([])).toBe("no_mx");
    // A null MX beside a real one breaks RFC 7505's rule; the real host is taken.
    expect(
      checkOfRecords([
        { priority: 0, exchange: "" },
        { priority: 10, exchange: "mx.dealer.example" },
      ]),
    ).toBe("accepts");
  });

  it("reads only RFC 7505's one shape as a null MX: root exchanges in any other shape are not known", () => {
    for (const records of [
      [{ priority: 10, exchange: "." }],
      [{ priority: 10, exchange: "" }],
      [
        { priority: 0, exchange: "." },
        { priority: 0, exchange: "" },
      ],
      [
        { priority: 0, exchange: "." },
        { priority: 5, exchange: "." },
      ],
    ]) {
      expect(checkOfRecords(records), JSON.stringify(records)).toBe("not_known");
    }
  });

  it("takes only no data and not found as answers; every other failure is not known", () => {
    expect(checkOfError(failure("ENODATA"))).toBe("no_mx");
    expect(checkOfError(failure("ENOTFOUND"))).toBe("no_domain");
    for (const code of ["ETIMEOUT", "ESERVFAIL", "EREFUSED", "ECONNREFUSED", "ECANCELLED"]) {
      expect(checkOfError(failure(code)), code).toBe("not_known");
    }
    expect(checkOfError("not an error")).toBe("not_known");
    expect(checkOfError(undefined)).toBe("not_known");
  });
});

describe("the real lookup, with a resolver of the test's own", () => {
  function resolver(answer: () => Promise<{ priority: number; exchange: string }[]>) {
    const made: { bound: number; asked: string[]; cancelled: number }[] = [];
    const make = (bound: number): MxResolver => {
      const one = { bound, asked: [] as string[], cancelled: 0 };
      made.push(one);
      return {
        resolveMx: (name) => {
          one.asked.push(name);
          return answer();
        },
        cancel: () => {
          one.cancelled += 1;
        },
      };
    };
    return { make, made };
  }

  it("asks once, for the lower-cased domain, with its bound", async () => {
    const r = resolver(async () => [{ priority: 10, exchange: "mx.dealer.example" }]);
    const mx = new DnsMailServers({ timeoutMs: 2_000, resolver: r.make });
    expect(await mx.check(" Dealer.Example ")).toBe("accepts");
    expect(r.made).toEqual([{ bound: 2_000, asked: ["dealer.example"], cancelled: 0 }]);
  });

  it("is not known when no answer comes within the bound, and cancels the lookup once", async () => {
    let reject: (error: Error) => void = () => {};
    const r = resolver(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
    );
    const mx = new DnsMailServers({ timeoutMs: 20, resolver: r.make });
    expect(await mx.check("slow.example")).toBe("not_known");
    expect(r.made[0]?.asked).toEqual(["slow.example"]);
    expect(r.made[0]?.cancelled).toBe(1);
    // The cancelled lookup rejects after the answer: nothing is left unhandled.
    reject(failure("ECANCELLED"));
    await new Promise((resolve) => setTimeout(resolve, 5));
  });

  it("is not known for a failure and for an empty name, and asks nothing for the latter", async () => {
    const r = resolver(async () => {
      throw failure("ESERVFAIL");
    });
    const mx = new DnsMailServers({ resolver: r.make });
    expect(await mx.check("down.example")).toBe("not_known");
    expect(await mx.check("  ")).toBe("not_known");
    expect(r.made).toHaveLength(1);
  });
});

describe("a published address taken into the list", () => {
  async function newDealer() {
    const ref = unique("mx");
    const row = await ensureDealer(database.db, {
      provider: "stand-in",
      providerRef: ref,
      name: "Bayside Motors",
      website: `https://${ref}.example/`,
    });
    return row.id;
  }

  async function stored(id: string) {
    const [row] = await systemRun(database.db, (tx) =>
      tx
        .select({
          address: dealers.publishedAddress,
          mail: dealers.addressMail,
          checkedAt: dealers.addressMailCheckedAt,
        })
        .from(dealers)
        .where(eq(dealers.id, id)),
    );
    return row;
  }

  async function reachNow(id: string) {
    return systemRun(database.db, async (tx) => {
      const row = await dealerById(tx, id);
      if (!row) {
        throw new Error("no dealer");
      }
      return reachOfDealer(tx, row);
    });
  }

  it("is used when its domain names a mail server, asked once for that domain", async () => {
    const id = await newDealer();
    const mx = new StandInMailServers();
    expect(
      await storeSiteReading(database.db, id, readingWith("Sales@Accepts.example"), {
        mailServers: mx,
      }),
    ).toBe(true);
    expect(mx.asked).toEqual(["accepts.example"]);
    expect(await stored(id)).toMatchObject({ address: "sales@accepts.example", mail: "accepts" });
    expect((await stored(id))?.checkedAt).toBeInstanceOf(Date);
    expect(await reachNow(id)).toEqual({
      kind: "published_sales_address",
      address: "sales@accepts.example",
    });
  });

  for (const check of ["null_mx", "no_mx", "no_domain"] as const) {
    it(`is kept with its day and never used when the lookup says ${check}`, async () => {
      const id = await newDealer();
      const mx = new StandInMailServers();
      mx.answer("nomail.example", check);
      await storeSiteReading(database.db, id, readingWith("sales@nomail.example"), {
        mailServers: mx,
      });
      expect(await stored(id)).toMatchObject({ address: "sales@nomail.example", mail: check });
      expect((await stored(id))?.checkedAt).toBeInstanceOf(Date);
      expect(await reachNow(id)).toMatchObject({
        kind: "not_reachable",
        reason: "no_mail_server",
      });
    });
  }

  it("is never used when the lookup did not say, and that is not recorded as a no", async () => {
    const id = await newDealer();
    const mx = new StandInMailServers();
    mx.answer("flaky.example", "not_known");
    await storeSiteReading(database.db, id, readingWith("sales@flaky.example"), {
      mailServers: mx,
    });
    expect(await stored(id)).toMatchObject({ mail: "not_known" });
    expect(await reachNow(id)).toMatchObject({
      kind: "not_reachable",
      reason: "mail_server_not_known",
    });
    // The next reading of the site asks again, and an answer then lets it be used.
    mx.answer("flaky.example", "accepts");
    await storeSiteReading(database.db, id, readingWith("sales@flaky.example"), {
      mailServers: mx,
    });
    expect(mx.asked).toEqual(["flaky.example", "flaky.example"]);
    expect(await reachNow(id)).toMatchObject({ kind: "published_sales_address" });
  });

  it("keeps an earlier answer for the same address when a later lookup did not say", async () => {
    const id = await newDealer();
    const mx = new StandInMailServers();
    await storeSiteReading(database.db, id, readingWith("sales@steady.example"), {
      mailServers: mx,
    });
    const first = await stored(id);
    mx.answer("steady.example", "not_known");
    await storeSiteReading(database.db, id, readingWith("sales@steady.example"), {
      mailServers: mx,
    });
    expect(await stored(id)).toEqual(first);
    // A different address gets no earlier answer: not known is what is stored.
    mx.answer("moved.example", "not_known");
    await storeSiteReading(database.db, id, readingWith("sales@moved.example"), {
      mailServers: mx,
    });
    expect(await stored(id)).toMatchObject({ address: "sales@moved.example", mail: "not_known" });
  });

  it("asks nothing for a reading with no address, and clears the answer with the address", async () => {
    const id = await newDealer();
    const mx = new StandInMailServers();
    await storeSiteReading(database.db, id, readingWith("sales@gone.example"), {
      mailServers: mx,
    });
    await storeSiteReading(
      database.db,
      id,
      { ...readingWith("sales@gone.example"), address: null },
      { mailServers: mx },
    );
    expect(mx.asked).toEqual(["gone.example"]);
    expect(await stored(id)).toEqual({ address: null, mail: null, checkedAt: null });
  });

  it("is refused by the database without its answer, or with an answer and no address", async () => {
    const id = await newDealer();
    await expect(
      systemRun(database.db, (tx) =>
        tx.execute(sql`update dealers set published_address = 'sales@raw.example',
          address_kind = 'role', address_visible = true where id = ${id}`),
      ),
    ).rejects.toThrow();
    await expect(
      systemRun(database.db, (tx) =>
        tx.execute(sql`update dealers set address_mail = 'accepts',
          address_mail_checked_at = now() where id = ${id}`),
      ),
    ).rejects.toThrow();
    await expect(
      systemRun(database.db, (tx) =>
        tx.execute(sql`update dealers set published_address = 'sales@raw.example',
          address_kind = 'role', address_mail = 'maybe', address_mail_checked_at = now()
          where id = ${id}`),
      ),
    ).rejects.toThrow();
  });
});
