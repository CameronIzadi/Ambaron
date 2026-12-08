// The fixed replies a dealer's run may send (src/dealers/reply-wording.ts): every word code's, from
// the stored car and the buyer's ZIP code; the subject the thread's own; and which reply fits
// which email, by code.

import { describe, expect, it } from "vitest";
import {
  DEALER_REPLY_KINDS,
  dealerReplyText,
  type ReplyFitFacts,
  replyFits,
  replySubject,
} from "../src/dealers/reply-wording.js";

const FACTS = { car: "2023 Honda CR-V EX-L", vin: "1HGRS4H79PA012345", zip: "33139" };

const REQUEST =
  "Could you send an itemized out-the-door price for the 2023 Honda CR-V EX-L (VIN 1HGRS4H79PA012345) in writing, for registration in ZIP 33139? Please list the selling price, each dealer fee and add-on, tax, and the state title and registration fees, with the total.";
const END = `To stop all email from Ambaron to your dealership, reply "stop" or open this link: {{dealer_stop_link}}

Thank you,
Ambaron, the AI advocate for car buyers`;
const ABOUT =
  "Thank you for asking. I'm an AI assistant, and I write to dealers for car buyers who use Ambaron to collect written out-the-door prices. I'm writing for one buyer, a real person who is ready to buy and is comparing written quotes from a few dealers. The buyer pays Ambaron for this, there is no charge to the dealership, and the buyer would buy the car from you directly. I don't share the buyer's name or phone number until they accept a quote.";

describe("each reply in code's words", () => {
  it.each([
    ["ask_again", `Hello,\n\nThank you for your reply.\n\n${REQUEST}\n\n${END}`],
    [
      "email_only",
      `Hello,\n\nThank you for getting back to me. I'm an AI assistant, and I need the price in writing to share it with the buyer. Please reply to this email with your itemized out-the-door price.\n\n${END}`,
    ],
    [
      "in_the_email",
      `Hello,\n\nThank you for sending this. I can't open attachments yet.\n\n${REQUEST.replace("in writing", "in the body of your reply")}\n\n${END}`,
    ],
    [
      "this_car",
      `Hello,\n\nThank you for your reply. The buyer is asking about this car specifically: the 2023 Honda CR-V EX-L (VIN 1HGRS4H79PA012345). Is it still available?\n\nIf it is, could${REQUEST.slice("Could".length)}\n\n${END}`,
    ],
    [
      "passed_on",
      `Hello,\n\nThank you for your question. I've passed it to the buyer.\n\nIn the meantime, could${REQUEST.slice("Could".length)}\n\n${END}`,
    ],
    ["quote_received", `Hello,\n\nThank you for the quote. I'm passing it to the buyer.\n\n${END}`],
    ["about_ambaron", `Hello,\n\n${ABOUT}\n\n${REQUEST}\n\n${END}`],
  ] as const)("%s", (kind, text) => {
    expect(dealerReplyText(kind, FACTS)).toBe(text);
  });

  it("says who Ambaron is in the words of the design's section 9, byte for byte", () => {
    expect(dealerReplyText("about_ambaron", FACTS)).toBe(
      [
        "Hello,",
        "",
        "Thank you for asking. I'm an AI assistant, and I write to dealers for car buyers who use Ambaron to collect written out-the-door prices. I'm writing for one buyer, a real person who is ready to buy and is comparing written quotes from a few dealers. The buyer pays Ambaron for this, there is no charge to the dealership, and the buyer would buy the car from you directly. I don't share the buyer's name or phone number until they accept a quote.",
        "",
        "Could you send an itemized out-the-door price for the 2023 Honda CR-V EX-L (VIN 1HGRS4H79PA012345) in writing, for registration in ZIP 33139? Please list the selling price, each dealer fee and add-on, tax, and the state title and registration fees, with the total.",
        "",
        'To stop all email from Ambaron to your dealership, reply "stop" or open this link: {{dealer_stop_link}}',
        "",
        "Thank you,",
        "Ambaron, the AI advocate for car buyers",
      ].join("\n"),
    );
  });

  it("holds nothing of the buyer's but the ZIP code, no figure but the car's own, and no agreement", () => {
    for (const kind of DEALER_REPLY_KINDS) {
      // The seventh reply says when the buyer's name and number are shared, "until they accept a
      // quote": a fact about the order of things, never an acceptance. The rest is held as the others.
      const text = dealerReplyText(kind, FACTS).replace(" until they accept a quote", "");
      const figures = text.match(/\d[\d,.]*/g) ?? [];
      expect(
        figures.every((one) => ["2023", "1", "33139"].includes(one) || FACTS.vin.includes(one)),
      ).toBe(true);
      expect(text).not.toMatch(
        /\$|\bagree|\baccept|\bdeal\b|deposit|\bhold\b|financ|contract|deliver|pick/i,
      );
    }
  });

  it("cleans the stored names as a card does", () => {
    const text = dealerReplyText("ask_again", { ...FACTS, car: "CR-V <script> http://x.example" });
    expect(text).not.toContain("<");
    expect(text).not.toContain("x.example");
  });
});

describe("the subject", () => {
  it("is the thread's first email's, with Re: once", () => {
    expect(replySubject("Out-the-door price request: 2023 Honda CR-V EX-L", "x")).toBe(
      "Re: Out-the-door price request: 2023 Honda CR-V EX-L",
    );
    expect(replySubject("RE: something", "x")).toBe("RE: something");
  });

  it("is the first email's own form when the thread has no email of ours stored", () => {
    expect(replySubject(null, "2023 Honda CR-V EX-L")).toBe(
      "Re: Out-the-door price request: 2023 Honda CR-V EX-L",
    );
  });
});

describe("which reply fits which email", () => {
  const fitFacts = (over: Partial<ReplyFitFacts>): ReplyFitFacts => ({
    emailClass: "other",
    passedToBuyer: false,
    checkedQuote: false,
    ...over,
  });

  it("refuses every reply before the email is classed", () => {
    for (const kind of DEALER_REPLY_KINDS) {
      expect(replyFits(kind, fitFacts({ emailClass: null }))).toBeDefined();
    }
  });

  it.each(["opt_out", "car_gone", "needs_free_text"] as const)(
    "refuses every reply to an email classed %s",
    (emailClass) => {
      for (const kind of DEALER_REPLY_KINDS) {
        expect(
          replyFits(kind, fitFacts({ emailClass, passedToBuyer: true, checkedQuote: true })),
        ).toBeDefined();
      }
    },
  );

  it.each([
    ["ask_again", "partial_price", true],
    ["ask_again", "asked_to_text", false],
    ["email_only", "asked_for_phone_or_call", true],
    ["email_only", "asked_to_text", true],
    ["email_only", "other", false],
    ["in_the_email", "quote_in_attachment", true],
    ["in_the_email", "partial_price", false],
    ["this_car", "wrong_car", true],
    ["this_car", "visit_required", false],
  ] as const)("%s for %s: fits %s", (kind, emailClass, fits) => {
    expect(replyFits(kind, fitFacts({ emailClass })) === undefined).toBe(fits);
  });

  it("answers a dealer who asked who Ambaron is with the seventh reply or with none", () => {
    const asked = fitFacts({
      emailClass: "asked_about_ambaron",
      passedToBuyer: true,
      checkedQuote: true,
    });
    expect(replyFits("about_ambaron", asked)).toBeUndefined();
    for (const kind of DEALER_REPLY_KINDS.filter((one) => one !== "about_ambaron")) {
      expect(replyFits(kind, asked), kind).toBeDefined();
    }
  });

  it("refuses the seventh reply for every other class", () => {
    const classes = [
      "full_quote",
      "partial_price",
      "quote_in_attachment",
      "asked_for_phone_or_call",
      "asked_to_text",
      "visit_required",
      "car_gone",
      "wrong_car",
      "needs_free_text",
      "opt_out",
      "other",
    ] as const;
    for (const emailClass of classes) {
      expect(
        replyFits(
          "about_ambaron",
          fitFacts({ emailClass, passedToBuyer: true, checkedQuote: true }),
        ),
        emailClass,
      ).toBeDefined();
    }
  });

  it("says a question was passed on only once the buyer's news of it is stored", () => {
    expect(replyFits("passed_on", fitFacts({}))).toBeDefined();
    expect(replyFits("passed_on", fitFacts({ passedToBuyer: true }))).toBeUndefined();
  });

  it("thanks for a quote only once a quote of the email passes from its own words", () => {
    expect(replyFits("quote_received", fitFacts({ emailClass: "partial_price" }))).toBeDefined();
    expect(
      replyFits("quote_received", fitFacts({ emailClass: "partial_price", checkedQuote: true })),
    ).toBeUndefined();
  });
});
