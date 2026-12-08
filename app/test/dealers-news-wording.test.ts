// The fixed words of the news a dealer's run sends the buyer (src/dealers/news-wording.ts): each
// kind, with and without its matching reply sent, and each topic of a question only the buyer can
// answer. No word of a model's is in any of them: there is no field for one.

import { describe, expect, it } from "vitest";
import {
  DEALER_CALL_NEWS,
  dealerCallSentence,
  NEWS_PER_TEXT,
  NEWS_TOPICS,
  type NewsFacts,
  newsText,
  newsTexts,
  STILL_BY_EMAIL,
  type StoredCall,
} from "../src/dealers/news-wording.js";

const BASE: NewsFacts = {
  kind: "car_gone",
  dealer: "Coral Springs Honda",
  car: "2023 Honda CR-V EX-L",
  pageUrl: "https://dealer.example/cr-v",
  replySent: false,
};

describe("each piece of news in code's words", () => {
  it.each([
    [
      "asked_to_talk",
      false,
      "Coral Springs Honda asked to talk by phone about the 2023 Honda CR-V EX-L. If you'd like to call them yourself, their number is on the listing: https://dealer.example/cr-v",
    ],
    [
      "asked_to_talk",
      true,
      "Coral Springs Honda asked to talk by phone about the 2023 Honda CR-V EX-L. I asked them to send their price in writing. If you'd like to call them yourself, their number is on the listing: https://dealer.example/cr-v",
    ],
    ["car_gone", false, "Coral Springs Honda says the 2023 Honda CR-V EX-L has sold."],
    [
      "wrong_car",
      false,
      "Coral Springs Honda answered about a different car than the 2023 Honda CR-V EX-L.",
    ],
    [
      "wrong_car",
      true,
      "Coral Springs Honda answered about a different car than the 2023 Honda CR-V EX-L. I've asked them about yours again.",
    ],
    ["visit_required", false, "Coral Springs Honda says they only give a price in person."],
    [
      "visit_required",
      true,
      "Coral Springs Honda says they only give a price in person. I've asked once more for it in writing.",
    ],
    [
      "quote_in_attachment",
      false,
      "Coral Springs Honda sent a file about the 2023 Honda CR-V EX-L that I can't open yet.",
    ],
    [
      "quote_in_attachment",
      true,
      "Coral Springs Honda sent a file about the 2023 Honda CR-V EX-L that I can't open yet. I've asked them to put the price in the email itself.",
    ],
    [
      "needs_buyer",
      false,
      "Coral Springs Honda asked something about the 2023 Honda CR-V EX-L that only you can answer. I haven't answered it for you.",
    ],
    [
      "needs_buyer",
      true,
      "Coral Springs Honda asked something about the 2023 Honda CR-V EX-L that only you can answer. I haven't answered it for you. I've told them I passed the question to you.",
    ],
  ] as const)("%s, its reply sent %s", (kind, replySent, text) => {
    expect(newsText({ ...BASE, kind, replySent })).toBe(text);
  });

  it("says the dealer asked to text when that is the email's class", () => {
    expect(newsText({ ...BASE, kind: "asked_to_talk", byText: true, pageUrl: null })).toBe(
      "Coral Springs Honda asked to text about the 2023 Honda CR-V EX-L. If you'd like to call them yourself, their number is on the listing.",
    );
  });

  it.each([
    [
      "payment",
      "Coral Springs Honda asked how you plan to pay for the 2023 Honda CR-V EX-L. I haven't answered it for you.",
    ],
    [
      "trade_in",
      "Coral Springs Honda asked whether you have a trade-in for the 2023 Honda CR-V EX-L. I haven't answered it for you.",
    ],
    [
      "contact",
      "Coral Springs Honda asked for your name or contact details about the 2023 Honda CR-V EX-L. I haven't given them.",
    ],
    [
      "visit",
      "Coral Springs Honda asked about a visit, a test drive, or an appointment for the 2023 Honda CR-V EX-L. I haven't answered it for you.",
    ],
    [
      "deposit",
      "Coral Springs Honda asked about a deposit or a hold on the 2023 Honda CR-V EX-L. I haven't agreed to anything.",
    ],
    [
      "car_choice",
      "Coral Springs Honda asked about the color or options you want, or about another car than the 2023 Honda CR-V EX-L. I haven't answered it for you.",
    ],
    [
      "program",
      "Coral Springs Honda asked whether you qualify for any programs, such as a military or recent-graduate offer, on the 2023 Honda CR-V EX-L. I haven't answered it for you.",
    ],
    [
      "other",
      "Coral Springs Honda asked something about the 2023 Honda CR-V EX-L that only you can answer. I haven't answered it for you.",
    ],
  ] as const)("needs_buyer about %s", (topic, text) => {
    expect(newsText({ ...BASE, kind: "needs_buyer", topic })).toBe(text);
  });

  it("has a sentence for every topic, and none promises a financing comparison, contract review or pickup", () => {
    for (const topic of NEWS_TOPICS) {
      const text = newsText({ ...BASE, kind: "needs_buyer", topic, replySent: true });
      expect(text).not.toMatch(/financ|contract|pickup|pick up|deliver/i);
    }
  });

  it("carries a drafted reply's question whole, as code wrote it", () => {
    expect(newsText({ ...BASE, kind: "reply_question", question: "Here is the email." })).toBe(
      "Here is the email.",
    );
  });

  it("names the car and dealer as a card does when their rows hold markup or are gone", () => {
    expect(
      newsText({ ...BASE, dealer: "Coral <b>Springs</b> Honda http://x.example", car: null }),
    ).toBe("Coral b Springs /b Honda says the car you asked about has sold.");
    expect(newsText({ ...BASE, dealer: "" })).toBe(
      "The dealer says the 2023 Honda CR-V EX-L has sold.",
    );
  });

  it("puts the quote's card under a quote's news", () => {
    expect(newsText({ ...BASE, kind: "quote_arrived", quoteCard: "Total $31,842" })).toBe(
      "Coral Springs Honda sent a written quote:\nTotal $31,842",
    );
  });

  it("carries at most NEWS_PER_TEXT pieces in one text, a blank line between", () => {
    const many = Array.from({ length: NEWS_PER_TEXT + 2 }, () => BASE);
    const text = newsTexts(many);
    expect(text.split("\n\n")).toHaveLength(NEWS_PER_TEXT);
  });
});

describe("the second wave's news", () => {
  const wave = (secondWave?: NewsFacts["secondWave"]) =>
    newsText({ ...BASE, kind: "second_wave", ...(secondWave ? { secondWave } : {}) });

  it("states the settings' and the plan's numbers, and the other one for a second group of one", () => {
    expect(wave({ minQuotes: 2, firstCount: 5, secondCount: 5 })).toBe(
      "Fewer than 2 of the first 5 dealers have sent a full written price, so I'm now emailing the other 5, as you approved.",
    );
    expect(wave({ minQuotes: 2, firstCount: 5, secondCount: 1 })).toBe(
      "Fewer than 2 of the first 5 dealers have sent a full written price, so I'm now emailing the other one, as you approved.",
    );
    expect(wave({ minQuotes: 1, firstCount: 3, secondCount: 2 })).toBe(
      "None of the first 3 dealers has sent a full written price, so I'm now emailing the other 2, as you approved.",
    );
    expect(wave({ minQuotes: 1, firstCount: 1, secondCount: 1 })).toBe(
      "The first dealer hasn't sent a full written price, so I'm now emailing the other one, as you approved.",
    );
  });

  it("names no dealer and no car, and says it without numbers when no plan gives them", () => {
    const said = wave({ minQuotes: 2, firstCount: 5, secondCount: 5 });
    expect(said).not.toContain("Coral Springs");
    expect(said).not.toContain("CR-V");
    expect(wave()).toBe("I'm now emailing the second group of dealers, as you approved.");
  });
});

describe("the news of a dealer's text", () => {
  it("says code asked for the price in writing only when its answer was sent", () => {
    const texted = (replySent: boolean) => newsText({ ...BASE, kind: "dealer_texted", replySent });
    expect(texted(true)).toBe(
      "Coral Springs Honda texted back. I asked them to send their itemized price in writing, and I'll send it over when it comes in.",
    );
    expect(texted(false)).toBe(
      "Coral Springs Honda texted back. I'll send over their written quote when it comes in.",
    );
    expect(texted(false)).not.toContain("asked them");
  });
});

describe("the news of a call to a dealer", () => {
  const D = "Coral Springs Honda";
  const ended = (outcome: StoredCall["outcome"]): StoredCall => ({
    status: "ended",
    outcome,
    refusal: null,
    approved: true,
  });
  const confirmed = (carAvailable: boolean | null, writtenQuoteAgreed: boolean | null) =>
    ended({ kind: "confirmed", carAvailable, writtenQuoteAgreed });

  it("says the car is still available only when the dealer said so", () => {
    expect(dealerCallSentence(D, confirmed(true, true), true)).toBe(
      "I called Coral Springs Honda. They confirmed the car is still available and agreed to send a written quote. I'll send it over when it comes in.",
    );
    expect(dealerCallSentence(D, confirmed(true, null), true)).toBe(
      "I called Coral Springs Honda. They confirmed the car is still available, but they didn't agree to send a written quote.",
    );
    expect(dealerCallSentence(D, confirmed(false, true), true)).toBe(
      "I called Coral Springs Honda. They said the car is no longer available.",
    );
  });

  it("says nothing about the car when the dealer said nothing of it", () => {
    for (const writing of [true, false, null]) {
      const said = dealerCallSentence(D, confirmed(null, writing), true) ?? "";
      expect(said).toContain("I spoke with");
      expect(said).not.toContain("available");
      expect(said).not.toContain("car");
    }
    expect(dealerCallSentence(D, confirmed(null, true), true)).toBe(
      "I spoke with Coral Springs Honda. They agreed to send a written quote, and I'll send it over when it comes in.",
    );
    expect(dealerCallSentence(D, confirmed(null, null), true)).toBe(
      "I spoke with Coral Springs Honda, but they didn't agree to send a written quote.",
    );
  });

  it("tells a dealer that asked not to be called apart from one that refuses an AI", () => {
    expect(dealerCallSentence(D, ended({ kind: "asked_not_to_call" }), true)).toBe(
      "Coral Springs Honda asked me not to call again, so I won't.",
    );
    expect(dealerCallSentence(D, ended({ kind: "refused_ai" }), true)).toBe(
      DEALER_CALL_NEWS.refused(D, true),
    );
  });

  it("says a call refused at its claim was not placed, and nothing of a call never approved", () => {
    const refused: StoredCall = {
      status: "refused",
      outcome: null,
      refusal: "do_not_call",
      approved: true,
    };
    expect(dealerCallSentence(D, refused, true)).toBe(
      "I wasn't able to place the call to Coral Springs Honda. I'm still working with them by email.",
    );
    // Refused when it was offered or at the YES, or withdrawn by a NO: the buyer was told already.
    expect(dealerCallSentence(D, { ...refused, approved: false }, true)).toBeUndefined();
    expect(
      dealerCallSentence(
        D,
        { status: "failed", outcome: null, refusal: null, approved: false },
        true,
      ),
    ).toBeUndefined();
    // The provider refused it: never placed.
    expect(
      dealerCallSentence(
        D,
        { status: "failed", outcome: { kind: "failed" }, refusal: null, approved: true },
        true,
      ),
    ).toBe(DEALER_CALL_NEWS.failed(D, true));
  });

  it("never says a call that was placed, or may have been, was not placed", () => {
    expect(dealerCallSentence(D, ended({ kind: "failed" }), true)).toBe(
      DEALER_CALL_NEWS.noResult(D, true),
    );
    expect(dealerCallSentence(D, ended({ kind: "wrong_number" }), true)).toBe(
      DEALER_CALL_NEWS.wrongNumber(D, true),
    );
    expect(dealerCallSentence(D, ended({ kind: "voicemail" }), true)).toBe(
      DEALER_CALL_NEWS.unreached(D, true),
    );
  });

  // Each sentence of a call that came to nothing, with the email thread open and closed.
  const nothing: [string, StoredCall, string][] = [
    [
      "unreached",
      ended({ kind: "no_answer" }),
      "I called Coral Springs Honda but couldn't reach anyone.",
    ],
    [
      "refused",
      ended({ kind: "refused_ai" }),
      "I called Coral Springs Honda, but they don't take calls from AI assistants, so I won't call them again.",
    ],
    [
      "wrongNumber",
      ended({ kind: "wrong_number" }),
      "The number listed for Coral Springs Honda turned out to be wrong, so I won't call it again.",
    ],
    [
      "failed",
      { status: "refused", outcome: null, refusal: "do_not_call", approved: true },
      "I wasn't able to place the call to Coral Springs Honda.",
    ],
    [
      "noResult",
      ended({ kind: "failed" }),
      "My call to Coral Springs Honda didn't get me an answer.",
    ],
  ];
  for (const [name, call, sentence] of nothing) {
    it(`says "${name}" is still being worked by email only while the thread is open`, () => {
      expect(dealerCallSentence(D, call, true)).toBe(
        `${sentence} I'm still working with them by email.`,
      );
      expect(dealerCallSentence(D, call, false)).toBe(sentence);
      expect(
        newsText({ ...BASE, kind: "dealer_called", replySent: false, call, threadOpen: false }),
      ).toBe(sentence);
      expect(
        newsText({ ...BASE, kind: "dealer_called", replySent: false, call, threadOpen: true }),
      ).toBe(`${sentence}${STILL_BY_EMAIL}`);
    });
  }
});
