import { describe, expect, it } from "vitest";
import {
  allowClosingNote,
  allowContactCard,
  allowDealerEmail,
  allowDealerFollowUp,
  allowFirstDealerEmail,
  allowMessageToCustomer,
  allowSignInLink,
  dealerEmailGrantKind,
  decidePayment,
  type Grant,
  isDealerEmailGrant,
  namedByBuyer,
  payeeKey,
} from "../src/agent/policy.js";

describe("grants", () => {
  it("always lets a run text the buyer themselves, with the reason on the grant", () => {
    expect(allowMessageToCustomer().reason).toBe("a message to the customer themselves");
    expect(allowMessageToCustomer("a notice").reason).toBe("a notice");
    expect(allowSignInLink().reason).toContain("sign-in link");
  });

  it("grants the contact card only to a run the buyer's own message started", () => {
    expect(allowContactCard("customer")?.reason).toContain("contact card");
    expect(allowContactCard("third_party")).toBeUndefined();
    expect(allowContactCard("system")).toBeUndefined();
  });
});

describe("payment policy", () => {
  const base = { trust: "customer" as const, namedByBuyer: true, earlierPayment: "none" as const };

  it("needs the buyer's approval for anything that costs money, and never allows one outright", () => {
    const verdict = decidePayment(base);
    expect(verdict).toEqual({
      decision: "needs_approval",
      reason: "anything that costs money needs the buyer's approval",
    });
  });

  it("denies a payment started by anything other than the buyer's own message", () => {
    expect(decidePayment({ ...base, trust: "third_party" }).decision).toBe("deny");
    expect(decidePayment({ ...base, trust: "system" }).decision).toBe("deny");
    // Whatever happened before: outside content never gets as far as asking the buyer.
    for (const earlierPayment of ["in_flight", "unknown_this_event", "unknown_recently"] as const) {
      expect(
        decidePayment({ trust: "third_party", namedByBuyer: true, earlierPayment }).decision,
      ).toBe("deny");
    }
  });

  it("denies a second payment to the payee while one is being sent", () => {
    expect(decidePayment({ ...base, earlierPayment: "in_flight" })).toEqual({
      decision: "deny",
      reason: "a payment to this payee is already being sent",
    });
  });

  it("denies another try in the same event after an unknown one", () => {
    const verdict = decidePayment({ ...base, earlierPayment: "unknown_this_event" });
    expect(verdict.decision).toBe("deny");
    expect(verdict.reason).toContain("It is not tried again");
  });

  it("needs the buyer's tap to pay again after an unconfirmed payment, and says why", () => {
    expect(decidePayment({ ...base, earlierPayment: "unknown_recently" })).toEqual({
      decision: "needs_approval",
      reason:
        "an earlier payment to this payee could not be confirmed, so paying again needs the buyer's approval",
    });
  });

  it("denies a payment to a payee the buyer has not named, whatever happened before", () => {
    for (const earlierPayment of ["none", "unknown_recently"] as const) {
      expect(decidePayment({ ...base, namedByBuyer: false, earlierPayment })).toEqual({
        decision: "deny",
        reason: "the buyer has not named this payee in their own messages. Ask them who to pay",
      });
    }
  });
});

describe("a payee the buyer named", () => {
  it("compares payees by one key: folded, lower case, punctuation as spaces", () => {
    expect(payeeKey("Northside Auto.")).toBe(payeeKey("Northside Auto"));
    expect(payeeKey("  northside\u00a0 AUTO!! ")).toBe("northside auto");
    // Full-width letters are the same letters.
    expect(payeeKey("\uff2e\uff4f\uff52\uff54\uff48\uff53\uff49\uff44\uff45 Auto")).toBe(
      "northside auto",
    );
    expect(payeeKey("A.B.C. Auto")).not.toBe(payeeKey("X.Y.Z. Auto"));
    expect(payeeKey("Caf\u00e9 Motors")).toBe("caf\u00e9 motors");
  });

  it("is found as whole words in the buyer's own messages, and only in a run they started", () => {
    const buyerWords = ["thanks", "Can you pay Northside Auto. the $500 deposit?"];
    expect(namedByBuyer({ trust: "customer", buyerWords, payee: "Northside Auto" })).toBe(true);
    expect(namedByBuyer({ trust: "customer", buyerWords, payee: "northside auto." })).toBe(true);
    // Part of a word, a different name, or a name too short to tell apart: not named.
    expect(namedByBuyer({ trust: "customer", buyerWords, payee: "Northside Autos" })).toBe(false);
    expect(namedByBuyer({ trust: "customer", buyerWords, payee: "Shady Spa" })).toBe(false);
    expect(namedByBuyer({ trust: "customer", buyerWords: ["pay al"], payee: "Al" })).toBe(false);
    // The same words, in a run started by anything but the buyer's own message.
    expect(namedByBuyer({ trust: "third_party", buyerWords, payee: "Northside Auto" })).toBe(false);
    expect(namedByBuyer({ trust: "system", buyerWords, payee: "Northside Auto" })).toBe(false);
  });
});

describe("the grants for code's own emails to dealers", () => {
  const OPEN = {
    channelOn: true,
    ownThread: true,
    threadOpen: true,
    outreachAllowed: true,
    notSuppressed: true,
    underDailyCap: true,
  };

  /** Each fact turned false in turn, the rest true: no grant for any. */
  function eachFactNeeded<Facts extends Record<string, boolean>>(
    all: Facts,
    allow: (facts: Facts) => Grant | undefined,
  ) {
    expect(allow(all)).toBeDefined();
    for (const name of Object.keys(all)) {
      expect(allow({ ...all, [name]: false }), name).toBeUndefined();
    }
  }

  it("grants a first email only when the tap released it, it is the email shown, in dealers' hours, on an open thread", () => {
    const all = {
      ...OPEN,
      released: true,
      namedByApproval: true,
      inSendHours: true,
      notLocked: true,
    };
    eachFactNeeded(all, allowFirstDealerEmail);
    const made = allowFirstDealerEmail(all);
    expect(made && dealerEmailGrantKind(made)).toBe("first");
    expect(made && isDealerEmailGrant(made)).toBe(true);
    expect(made?.reason).toContain("approved by their tap");
  });

  it("grants a follow-up only after a sent first email with no answer, under the count, after the gap, in hours", () => {
    const all = {
      ...OPEN,
      released: true,
      firstEmailSent: true,
      noReplyYet: true,
      followUpsLeft: true,
      gapPassed: true,
      inSendHours: true,
      notLocked: true,
    };
    eachFactNeeded(all, allowDealerFollowUp);
    const made = allowDealerFollowUp(all);
    expect(made && dealerEmailGrantKind(made)).toBe("follow_up");
  });

  it("grants a closing note only to a dealer in conversation, in the thread the pass's end just closed", () => {
    const all = {
      channelOn: true,
      ownThread: true,
      passEndedJustNow: true,
      closedByThePassEnd: true,
      inConversation: true,
      notSuppressed: true,
    };
    eachFactNeeded(all, allowClosingNote);
    const made = allowClosingNote(all);
    expect(made && dealerEmailGrantKind(made)).toBe("closing");
  });

  it("keeps a dealer's run's reply its own kind, and gives no other grant a kind", () => {
    eachFactNeeded(OPEN, allowDealerEmail);
    const reply = allowDealerEmail(OPEN);
    expect(reply && dealerEmailGrantKind(reply)).toBe("reply");
    expect(dealerEmailGrantKind(allowMessageToCustomer())).toBeUndefined();
    expect(isDealerEmailGrant(allowMessageToCustomer())).toBe(false);
    // An object shaped like a grant is none of them.
    const shaped = { reason: "the first email to a dealer" } as unknown as Grant;
    expect(dealerEmailGrantKind(shaped)).toBeUndefined();
  });
});
