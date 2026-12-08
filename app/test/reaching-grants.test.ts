// The grants for a text to a dealer (docs/reaching.md): made only by src/agent/policy.ts, each for
// one kind, and the outbox records a text to a dealer as approved only with the answer's grant. A
// first text waits and is approved only by approveWaitingDealerText with the buyer's YES.

import { describe, expect, it } from "vitest";
import {
  allowBuyerApprovedText,
  allowDealerTextAnswer,
  allowFirstDealerEmail,
  type DealerTextFacts,
  dealerTextGrantKind,
  isDealerTextGrant,
} from "../src/agent/policy.js";

const ALL: DealerTextFacts = {
  channelOn: true,
  ownThread: true,
  threadOpen: true,
  outreachAllowed: true,
  notSuppressed: true,
  lineLive: true,
  underDailyCap: true,
};

describe("the grants for a text to a dealer", () => {
  it("are made only when every fact holds, each for its own kind", () => {
    const answer = allowDealerTextAnswer({ ...ALL, dealerTexted: true });
    const yes = allowBuyerApprovedText({ ...ALL, answeredYes: true, notLocked: true });
    expect(answer && dealerTextGrantKind(answer)).toBe("answer");
    expect(yes && dealerTextGrantKind(yes)).toBe("buyer_yes");
    for (const key of Object.keys(ALL) as (keyof DealerTextFacts)[]) {
      expect(
        allowDealerTextAnswer({ ...ALL, [key]: false, dealerTexted: true }),
        key,
      ).toBeUndefined();
      expect(
        allowBuyerApprovedText({ ...ALL, [key]: false, answeredYes: true, notLocked: true }),
        key,
      ).toBeUndefined();
    }
    expect(allowDealerTextAnswer({ ...ALL, dealerTexted: false })).toBeUndefined();
    expect(allowBuyerApprovedText({ ...ALL, answeredYes: false, notLocked: true })).toBeUndefined();
    expect(allowBuyerApprovedText({ ...ALL, answeredYes: true, notLocked: false })).toBeUndefined();
  });

  it("are no other channel's grant, and no other channel's grant is theirs", () => {
    // Every fact an email's grant asks for, true.
    const everyFact = new Proxy({}, { get: () => true }) as never;
    const email = allowFirstDealerEmail(everyFact);
    expect(email).toBeDefined();
    expect(email && isDealerTextGrant(email)).toBe(false);
  });
});
