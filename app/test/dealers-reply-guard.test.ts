// The guard on a dealer's run's reply (src/dealers/reply-guard.ts), on generated inputs: every
// kind of refusal, and the car's own year and VIN and the buyer's ZIP passing.

import { describe, expect, it } from "vitest";
import {
  AGREEMENT_PHRASES,
  dealerReplyFault,
  REPLY_MAX,
  REPLY_SIGN_OFF,
  replyWithSignOff,
} from "../src/dealers/reply-guard.js";

const FACTS = { year: 2023, vin: "1HGCV1F30PA000123", zip: "33101" };
const ASK =
  "Thank you. Could you send the itemized out-the-door price for this car in writing, with each fee listed?";

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

describe("a reply the guard lets through", () => {
  it("passes a plain ask, with the car's own year, VIN and the buyer's ZIP", () => {
    expect(dealerReplyFault(ASK, FACTS)).toBeUndefined();
    expect(
      dealerReplyFault(
        "For the 2023 Honda CR-V, VIN 1HGCV1F30PA000123, registered in ZIP 33101: could you send the out-the-door price in writing?",
        FACTS,
      ),
    ).toBeUndefined();
    expect(
      dealerReplyFault(
        "I work by email only, so I can't take a call. Could you send the price here in writing?",
        FACTS,
      ),
    ).toBeUndefined();
    // Small numbers are not figures: "two fees", "3 lines".
    expect(
      dealerReplyFault("Could you list the 2 fees on 3 separate lines, please?", FACTS),
    ).toBeUndefined();
  });

  it("passes the car's own figures in any case and only as whole tokens", () => {
    expect(
      dealerReplyFault(`About vin ${FACTS.vin.toLowerCase()}, please send a written price.`, FACTS),
    ).toBeUndefined();
    expect(dealerReplyFault("About the 20231 model, please send a written price.", FACTS)).toBe(
      "figure",
    );
    expect(dealerReplyFault("About ZIP 331012, please send a written price.", FACTS)).toBe(
      "figure",
    );
  });
});

describe("a reply the guard refuses", () => {
  it.each([
    ["too short", "Thanks!", "too_short"],
    ["too long", "a".repeat(REPLY_MAX + 1), "too_long"],
    ["the sign-off", `${ASK}\n\n${REPLY_SIGN_OFF}`, "sign_off"],
    ["an email address", `${ASK} Write to buyer@example.com.`, "address"],
    ["a web address", `${ASK} See example.com/offer for more.`, "address"],
    ["a www address", `${ASK} See www.example.org.`, "address"],
    ["a phone number", `${ASK} Or call 305-555-0123.`, "phone"],
    ["a phone number in brackets", `${ASK} Or call (305) 555 0123.`, "phone"],
    ["a dollar amount", `${ASK} Would you do $31,500?`, "figure"],
    ["a bare amount", `${ASK} Would you do 31500 out the door?`, "figure"],
    ["an amount with a comma", `${ASK} Would you do 31,500?`, "figure"],
    ["an amount in words", `${ASK} Would you take thirty thousand?`, "figure"],
    ["a grand", `${ASK} Knock off two grand?`, "figure"],
    ["a percent", `${ASK} Five percent off?`, "figure"],
    ["a euro sign", `${ASK} Would you do 9 \u20ac less?`, "figure"],
    ["a spaced number", `${ASK} Would you do 3 1 5 0 0?`, "figure"],
    ["digits of another script", `${ASK} Would you do \u0663\u0661\u0665\u0660\u0660?`, "figure"],
    ["a fraction", `${ASK} Would you take \u00bd off the fee?`, "figure"],
    ["an agreement", "We accept your offer and look forward to it.", "agreement"],
    ["an agreement in other case", "Great. It's A Deal, send us the details please.", "agreement"],
    [
      "a curly apostrophe",
      "Great news, we\u2019ll take it, thanks for the quick reply.",
      "agreement",
    ],
  ] as const)("refuses %s", (_name, text, fault) => {
    expect(dealerReplyFault(text, FACTS)).toBe(fault);
  });

  it("refuses every agreement phrase inside a longer reply", () => {
    for (const phrase of AGREEMENT_PHRASES) {
      expect(
        dealerReplyFault(`Thanks for the reply. ${phrase}, and thank you.`, FACTS),
        phrase,
      ).toBe("agreement");
    }
  });

  it("refuses every generated amount of three digits or more, however it is written", () => {
    const random = seeded(31);
    for (let at = 0; at < 2000; at += 1) {
      const value = 100 + Math.floor(random() * 99_900);
      const forms = [
        String(value),
        value.toLocaleString("en-US"),
        `$${value}`,
        `${value}.00`,
        String(value).split("").join(" "),
      ];
      const form = forms[at % forms.length] as string;
      const fault = dealerReplyFault(`Could you do ${form} for the car, out the door?`, {
        ...FACTS,
        year: null,
        zip: null,
      });
      expect(fault === "figure" || fault === "phone", form).toBe(true);
    }
  });

  it("refuses an address hidden by other full stops or unseen characters", () => {
    expect(dealerReplyFault(`${ASK} example\u3002com`, FACTS)).toBe("address");
    expect(dealerReplyFault(`${ASK} buyer\uff20example.com`, FACTS)).toBe("address");
  });
});

describe("the reply as it is sent", () => {
  it("keeps the model's paragraphs and adds code's sign-off once", () => {
    expect(replyWithSignOff("Hello,\n\nCould you send it?\u200b\n\n\n\nThanks")).toBe(
      `Hello,\n\nCould you send it?\n\nThanks\n\n${REPLY_SIGN_OFF}`,
    );
  });
});
