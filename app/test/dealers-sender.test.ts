// Whether an inbound email is the dealership's own (src/dealers/sender.ts, docs/dealers.md rule
// 23): its address and its authentication, and the one list of free mail domains that the code
// and the database's copy of the rule share. Every address here is invented, but for the free mail
// services' own domains, which the rule names.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { DealerEmailVerdicts } from "../src/db/schema/pass.js";
import { FREE_MAIL_DOMAINS, isFreeMailDomain } from "../src/dealers/free-mail.js";
import { domainOf, isDealershipSender } from "../src/dealers/sender.js";

const THREAD = { theirAddress: "sales@coral-springs-honda.example" };
const verdicts = (over: Partial<DealerEmailVerdicts> = {}): DealerEmailVerdicts => ({
  spam: "pass",
  virus: "pass",
  spf: "pass",
  dkim: "pass",
  dmarc: "pass",
  ...over,
});
const email = (fromAddress: string, v: DealerEmailVerdicts | null = verdicts()) => ({
  direction: "in" as const,
  fromAddress,
  verdicts: v,
});

describe("the dealership's own email", () => {
  it("is from the thread's address or its domain, in any case", () => {
    expect(isDealershipSender(email("sales@coral-springs-honda.example"), THREAD)).toBe(true);
    expect(isDealershipSender(email("Pat.Lee@Coral-Springs-Honda.example"), THREAD)).toBe(true);
    for (const from of [
      "sales@coral-springs-honda.example.evil.example",
      "sales@mail.coral-springs-honda.example",
      "coral-springs-honda.example@other.example",
      "sales@other-dealer.example",
      "no-at-sign",
    ]) {
      expect(isDealershipSender(email(from), THREAD), from).toBe(false);
    }
  });

  it("on a free mail service, is the dealer's exact address and no other on the service", () => {
    const thread = { theirAddress: "CoralSpringsHondaSales@gmail.com" };
    expect(isDealershipSender(email("coralspringshondasales@GMAIL.com"), thread)).toBe(true);
    for (const from of ["someone.else@gmail.com", "coralspringshondasales+x@gmail.com"]) {
      expect(isDealershipSender(email(from), thread), from).toBe(false);
    }
  });

  it("is authenticated: DMARC passed, or, where it was not reported, SPF or DKIM", () => {
    const from = "sales@coral-springs-honda.example";
    expect(isDealershipSender(email(from, verdicts({ spf: "fail", dkim: "fail" })), THREAD)).toBe(
      true,
    );
    expect(
      isDealershipSender(email(from, verdicts({ dmarc: "unknown", dkim: "fail" })), THREAD),
    ).toBe(true);
    expect(
      isDealershipSender(email(from, verdicts({ dmarc: "unknown", spf: "fail" })), THREAD),
    ).toBe(true);
    for (const v of [
      verdicts({ dmarc: "fail" }),
      verdicts({ dmarc: "gray" }),
      verdicts({ dmarc: "unknown", spf: "fail", dkim: "fail" }),
      verdicts({ dmarc: "unknown", spf: "gray", dkim: "unknown" }),
    ]) {
      expect(isDealershipSender(email(from, v), THREAD), JSON.stringify(v)).toBe(false);
    }
    expect(isDealershipSender(email(from, null), THREAD)).toBe(false);
    expect(isDealershipSender({ ...email(from), direction: "out" }, THREAD)).toBe(false);
  });

  it("reads an address's domain after its last @", () => {
    expect(domainOf("a@b@Shop.example")).toBe("shop.example");
    expect(domainOf("nobody")).toBe("");
  });
});

describe("the one list of free mail domains", () => {
  it("is read in any case", () => {
    expect(isFreeMailDomain("Gmail.COM")).toBe(true);
    expect(isFreeMailDomain("coral-springs-honda.example")).toBe(false);
  });

  it("is the same list the database's sender rule names", () => {
    // The dealer list's rights migration replaces the database's copy of the rule; its list must
    // be this one, so a domain added to one is added to the other.
    const dir = new URL("../drizzle/", import.meta.url);
    const { entries } = JSON.parse(readFileSync(new URL("meta/_journal.json", dir), "utf8")) as {
      entries: { tag: string }[];
    };
    const tag = entries.find((entry) => entry.tag.endsWith("_dealer_list_rights"))?.tag;
    expect(tag).toBeDefined();
    const sql = readFileSync(new URL(`${tag}.sql`, dir), "utf8");
    const fn = sql.slice(sql.indexOf("CREATE OR REPLACE FUNCTION dealer_sender_is_dealership"));
    const list = /free_mail text\[\] := ARRAY\[([^\]]*)\]/.exec(fn)?.[1];
    expect(list).toBeDefined();
    const inSql = [...(list ?? "").matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(inSql).toEqual([...FREE_MAIL_DOMAINS]);
  });
});
