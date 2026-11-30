// Whether an inbound email is the dealership's own (src/dealers/sender.ts, docs/dealers.md rule
// 23): its address and its authentication. Every address here is invented.

import { describe, expect, it } from "vitest";
import type { DealerEmailVerdicts } from "../src/db/schema/pass.js";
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
