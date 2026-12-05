// Whether an inbound email is the dealership's own (src/dealers/sender.ts, docs/dealers.md rule
// 23): its address and its authentication, and the one list of free mail domains that the code
// and the database's copy of the rule share. Every address here is invented, but for the free mail
// services' own domains, which the rule names.

import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import type { DealerEmailVerdicts } from "../src/db/schema/pass.js";
import { systemRun } from "../src/db/scope.js";
import { DEALER_NO_SENDER, DOMAIN_NAME_SQL } from "../src/dealers/clean-mail.js";
import { FREE_MAIL_DOMAINS, isFreeMailDomain } from "../src/dealers/free-mail.js";
import {
  alignsWith,
  domainOf,
  isDealershipSender,
  type SenderFacts,
} from "../src/dealers/sender.js";
import { freshDatabase } from "./helpers.js";

const THREAD = { theirAddress: "sales@coral-springs-honda.example" };
const verdicts = (over: Partial<DealerEmailVerdicts> = {}): DealerEmailVerdicts => ({
  spam: "pass",
  virus: "pass",
  spf: "pass",
  dkim: "pass",
  dmarc: "pass",
  ...over,
});
const email = (
  fromAddress: string,
  v: DealerEmailVerdicts | null = verdicts(),
  facts: { envelopeDomain?: string | null; dkimDomains?: readonly string[] } = {},
): SenderFacts => ({
  direction: "in" as const,
  fromAddress,
  verdicts: v,
  envelopeDomain: facts.envelopeDomain ?? null,
  dkimDomains: facts.dkimDomains ?? [],
});

const FROM = "sales@coral-springs-honda.example";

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

  it("is the dealership's whatever SPF and DKIM said when DMARC passed, never when it failed", () => {
    expect(isDealershipSender(email(FROM, verdicts({ spf: "fail", dkim: "fail" })), THREAD)).toBe(
      true,
    );
    const aligned = { envelopeDomain: "coral-springs-honda.example", dkimDomains: [] };
    expect(isDealershipSender(email(FROM, verdicts({ dmarc: "fail" }), aligned), THREAD)).toBe(
      false,
    );
    expect(isDealershipSender(email(FROM, null, aligned), THREAD)).toBe(false);
    expect(
      isDealershipSender({ ...email(FROM, verdicts(), aligned), direction: "out" }, THREAD),
    ).toBe(false);
  });

  it("with DMARC gray or not reported, takes an SPF pass only for an aligned envelope sender", () => {
    for (const dmarc of ["gray", "unknown"] as const) {
      const v = verdicts({ dmarc, dkim: "gray" });
      for (const envelopeDomain of [
        "coral-springs-honda.example",
        "bounce.coral-springs-honda.example",
      ]) {
        expect(isDealershipSender(email(FROM, v, { envelopeDomain }), THREAD), envelopeDomain).toBe(
          true,
        );
      }
      for (const envelopeDomain of [
        null,
        "",
        "dealer-crm.example",
        "example",
        "evilcoral-springs-honda.example",
        "coral-springs-honda.example.evil.example",
      ]) {
        expect(
          isDealershipSender(email(FROM, v, { envelopeDomain }), THREAD),
          `${dmarc} ${envelopeDomain}`,
        ).toBe(false);
      }
      // Aligned, but SPF did not pass.
      expect(
        isDealershipSender(
          email(FROM, verdicts({ dmarc, spf: "gray", dkim: "gray" }), {
            envelopeDomain: "coral-springs-honda.example",
          }),
          THREAD,
        ),
      ).toBe(false);
    }
  });

  it("with DMARC gray or not reported, takes a DKIM pass only when every signature is aligned", () => {
    const v = verdicts({ dmarc: "gray", spf: "fail" });
    const signed = (...dkimDomains: string[]) => email(FROM, v, { dkimDomains });
    expect(isDealershipSender(signed("coral-springs-honda.example"), THREAD)).toBe(true);
    expect(
      isDealershipSender(
        signed("coral-springs-honda.example", "mail.coral-springs-honda.example"),
        THREAD,
      ),
    ).toBe(true);
    // SES does not say which signature passed: one of another domain beside it is enough to refuse.
    expect(isDealershipSender(signed("coral-springs-honda.example", "amazonses.com"), THREAD)).toBe(
      false,
    );
    expect(isDealershipSender(signed("amazonses.com"), THREAD)).toBe(false);
    expect(isDealershipSender(signed(""), THREAD)).toBe(false);
    expect(isDealershipSender(signed(), THREAD)).toBe(false);
    // Aligned signatures, but DKIM did not pass.
    expect(
      isDealershipSender(
        email(FROM, verdicts({ dmarc: "gray", spf: "fail", dkim: "fail" }), {
          dkimDomains: ["coral-springs-honda.example"],
        }),
        THREAD,
      ),
    ).toBe(false);
  });

  it("aligns the authenticated domain with the From address's own domain, not the thread's", () => {
    // A colleague's address on the dealer's domain: aligned with that domain.
    expect(
      isDealershipSender(
        email("pat@coral-springs-honda.example", verdicts({ dmarc: "gray" }), {
          envelopeDomain: "coral-springs-honda.example",
        }),
        THREAD,
      ),
    ).toBe(true);
    // A dealer on a free mail service, sending through it.
    const gmail = { theirAddress: "coralspringshondasales@gmail.com" };
    expect(
      isDealershipSender(
        email("coralspringshondasales@gmail.com", verdicts({ dmarc: "gray" }), {
          envelopeDomain: "gmail.com",
        }),
        gmail,
      ),
    ).toBe(true);
  });

  it("reads an address's domain after its last @, and aligns only equal or a subdomain", () => {
    expect(domainOf("a@b@Shop.example")).toBe("shop.example");
    expect(domainOf("nobody")).toBe("");
    expect(alignsWith("shop.example", "shop.example")).toBe(true);
    expect(alignsWith("mail.shop.example", "shop.example")).toBe(true);
    expect(alignsWith("shop.example", "mail.shop.example")).toBe(false);
    expect(alignsWith("myshop.example", "shop.example")).toBe(false);
    expect(alignsWith("", "shop.example")).toBe(false);
    expect(alignsWith("shop.example", "")).toBe(false);
  });

  it("holds both domains to one grammar: malformed, white space, upper case and null align with nothing", () => {
    for (const domain of [
      ".shop.example",
      "mail..shop.example",
      "shop.example.",
      "\tshop.example\t",
      " shop.example",
      "shop.example\n",
      "Shop.example",
      "SHOP.EXAMPLE",
      "-mail.shop.example",
      "mail_x.shop.example",
      `${"a".repeat(64)}.shop.example`,
      null,
      undefined,
    ]) {
      expect(alignsWith(domain, "shop.example"), JSON.stringify(domain)).toBe(false);
    }
    for (const fromDomain of [".shop.example", "shop..example", "shop.example.", "example"]) {
      expect(alignsWith("shop.example", fromDomain), fromDomain).toBe(false);
      expect(alignsWith(`mail.${fromDomain}`, fromDomain), fromDomain).toBe(false);
    }
  });

  it("is the same pattern the database's sender rule names", () => {
    const pattern = /domain_name text := '([^']*)'/.exec(latestRuleSql())?.[1];
    expect(pattern).toBe(DOMAIN_NAME_SQL);
  });
});

describe("the one list of free mail domains", () => {
  it("is read in any case", () => {
    expect(isFreeMailDomain("Gmail.COM")).toBe(true);
    expect(isFreeMailDomain("coral-springs-honda.example")).toBe(false);
  });

  it("is the same list the database's sender rule names", () => {
    // The latest migration that defines the database's copy of the rule; its list must be this
    // one, so a domain added to one is added to the other.
    const sql = latestRuleSql();
    const list = /free_mail text\[\] := ARRAY\[([^\]]*)\]/.exec(sql)?.[1];
    expect(list).toBeDefined();
    const inSql = [...(list ?? "").matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(inSql).toEqual([...FREE_MAIL_DOMAINS]);
  });
});

/** The text of the latest migration that defines dealer_sender_is_dealership, from its definition. */
function latestRuleSql(): string {
  const dir = new URL("../drizzle/", import.meta.url);
  const { entries } = JSON.parse(readFileSync(new URL("meta/_journal.json", dir), "utf8")) as {
    entries: { tag: string }[];
  };
  const marker = /CREATE (OR REPLACE )?FUNCTION dealer_sender_is_dealership/;
  const texts = entries
    .map((entry) => readFileSync(new URL(`${entry.tag}.sql`, dir), "utf8"))
    .filter((text) => marker.test(text));
  const last = texts.at(-1) ?? "";
  return last.slice(last.search(marker));
}

describe("the database's copy of the rule", () => {
  let database: Database;
  beforeAll(async () => {
    database = await freshDatabase();
  });
  afterAll(async () => {
    await database.close();
  });

  // One table of cases, each asked of both: they must give the same answer every time.
  const cases: { why: string; facts: SenderFacts; theirs: string; nullSigners?: true }[] = [];
  const add = (
    why: string,
    facts: SenderFacts,
    theirs = THREAD.theirAddress,
    nullSigners = false,
  ) => cases.push({ why, facts, theirs, ...(nullSigners ? { nullSigners: true as const } : {}) });
  add("dmarc pass", email(FROM));
  add(
    "dmarc fail",
    email(FROM, verdicts({ dmarc: "fail" }), { envelopeDomain: "coral-springs-honda.example" }),
  );
  add("no verdicts", email(FROM, null));
  add("outgoing", { ...email(FROM), direction: "out" });
  add("other domain", email("sales@other.example"));
  add("colleague", email("Pat@Coral-Springs-Honda.example"));
  add("free mail colleague", email("x@gmail.com"), "dealer@gmail.com");
  add(
    "free mail own",
    email("Dealer@Gmail.com", verdicts({ dmarc: "gray" }), { envelopeDomain: "gmail.com" }),
    "dealer@gmail.com",
  );
  for (const dmarc of ["gray", "unknown"] as const) {
    for (const spf of ["pass", "fail", "gray", "unknown"] as const) {
      for (const dkim of ["pass", "fail", "gray", "unknown"] as const) {
        for (const envelopeDomain of [
          null,
          "coral-springs-honda.example",
          "bounce.coral-springs-honda.example",
          "crm.example",
          "evilcoral-springs-honda.example",
        ]) {
          for (const dkimDomains of [
            [],
            ["coral-springs-honda.example"],
            ["mail.coral-springs-honda.example", "coral-springs-honda.example"],
            ["coral-springs-honda.example", "amazonses.com"],
            [""],
            ["Coral-Springs-Honda.example"],
          ]) {
            add(
              `${dmarc} ${spf} ${dkim} ${envelopeDomain} ${dkimDomains.join(",")}`,
              email(FROM, verdicts({ dmarc, spf, dkim }), { envelopeDomain, dkimDomains }),
            );
          }
        }
      }
    }
  }
  // Domains that are not in DNS's lower-case form as given, and nulls: each aligns with nothing.
  const MALFORMED = [
    ".coral-springs-honda.example",
    "mail..coral-springs-honda.example",
    "coral-springs-honda.example.",
    "\tcoral-springs-honda.example\t",
    " coral-springs-honda.example",
    "coral-springs-honda.example\n",
    "CORAL-SPRINGS-HONDA.EXAMPLE",
    "mail_x.coral-springs-honda.example",
  ];
  for (const bad of MALFORMED) {
    for (const dmarc of ["gray", "unknown"] as const) {
      add(
        `spf ${dmarc} ${JSON.stringify(bad)}`,
        email(FROM, verdicts({ dmarc, dkim: "gray" }), { envelopeDomain: bad }),
      );
      add(
        `dkim ${dmarc} ${JSON.stringify(bad)}`,
        email(FROM, verdicts({ dmarc, spf: "fail" }), { dkimDomains: [bad] }),
      );
      add(
        `dkim ${dmarc} ${JSON.stringify(bad)} beside a good one`,
        email(FROM, verdicts({ dmarc, spf: "fail" }), {
          dkimDomains: ["coral-springs-honda.example", bad],
        }),
      );
    }
  }
  add("null signers", email(FROM, verdicts({ dmarc: "gray", spf: "fail" })), FROM, true);
  add(
    "null envelope, aligned signer",
    email(FROM, verdicts({ dmarc: "gray", spf: "pass" }), {
      envelopeDomain: null,
      dkimDomains: ["coral-springs-honda.example"],
    }),
  );
  add(
    "malformed from domain",
    email("sales@.coral-springs-honda.example", verdicts({ dmarc: "gray" }), {
      envelopeDomain: "coral-springs-honda.example",
      dkimDomains: ["coral-springs-honda.example"],
    }),
    "sales@.coral-springs-honda.example",
  );
  add(
    "white space in the from domain",
    email("sales@ coral-springs-honda.example", verdicts({ dmarc: "gray" }), {
      envelopeDomain: "coral-springs-honda.example",
    }),
  );
  add("no single sender", email(DEALER_NO_SENDER, verdicts({ dmarc: "pass" })));
  add(
    "no from domain",
    email("nobody", verdicts({ dmarc: "gray" }), { envelopeDomain: "" }),
    "nobody",
  );

  it("gives the code's answer for every case", async () => {
    const answers = await systemRun(database.db, async (tx) => {
      const got: boolean[] = [];
      for (const { facts, theirs, nullSigners } of cases) {
        const result: unknown = await tx.execute(sql`
          select dealer_sender_is_dealership(
            ${facts.fromAddress}, ${theirs},
            ${facts.direction === "out" || facts.verdicts === null ? null : JSON.stringify(facts.verdicts)}::jsonb,
            ${facts.envelopeDomain}::text,
            ${nullSigners ? null : `{${facts.dkimDomains.map((d) => `"${d}"`).join(",")}}`}::text[]) as answer`);
        const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as {
          answer: boolean;
        }[];
        got.push(rows[0]?.answer === true);
      }
      return got;
    });
    const disagree = cases
      .map((one, at) => ({
        why: one.why,
        code: isDealershipSender(one.facts, { theirAddress: one.theirs }),
        database: answers[at],
      }))
      .filter((one) => one.code !== one.database);
    expect(disagree).toEqual([]);
    // The table is not all one answer.
    const yes = cases.filter((one) => isDealershipSender(one.facts, { theirAddress: one.theirs }));
    expect(yes.length).toBeGreaterThan(10);
    expect(yes.length).toBeLessThan(cases.length - 10);
  });
});
