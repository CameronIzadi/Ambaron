// The fixed words of the news a dealer's run sends the buyer (src/dealers/news-wording.ts): each
// kind, with and without a reply recorded in its run, and the guard on the model's one sentence.

import { describe, expect, it } from "vitest";
import {
  guardedSentence,
  NEWS_PER_TEXT,
  type NewsFacts,
  newsText,
  newsTexts,
} from "../src/dealers/news-wording.js";

const BASE: NewsFacts = {
  kind: "car_gone",
  dealer: "Coral Springs Honda",
  car: "2023 Honda CR-V EX-L",
  pageUrl: "https://dealer.example/cr-v",
  sentence: null,
  replied: false,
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
      "Coral Springs Honda asked to talk by phone about the 2023 Honda CR-V EX-L. I work by email and told them so. If you'd like to call them yourself, their number is on the listing: https://dealer.example/cr-v",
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
      "needs_buyer",
      false,
      "Coral Springs Honda asked something about the 2023 Honda CR-V EX-L that only you can answer. I haven't answered it for you.",
    ],
  ] as const)("%s, replied %s", (kind, replied, text) => {
    expect(newsText({ ...BASE, kind, replied })).toBe(text);
  });

  it("names the listing without a link when the car has no page, and the car when its row has gone", () => {
    expect(newsText({ ...BASE, kind: "asked_to_talk", pageUrl: null })).toBe(
      "Coral Springs Honda asked to talk by phone about the 2023 Honda CR-V EX-L. If you'd like to call them yourself, their number is on the listing.",
    );
    expect(newsText({ ...BASE, car: null })).toBe(
      "Coral Springs Honda says the car you asked about has sold.",
    );
  });

  it("carries the model's sentence only on a question for the buyer", () => {
    expect(
      newsText({ ...BASE, kind: "needs_buyer", sentence: "They ask which color you prefer." }),
    ).toBe(
      "Coral Springs Honda asked something about the 2023 Honda CR-V EX-L that only you can answer: They ask which color you prefer.",
    );
    expect(newsText({ ...BASE, sentence: "Ignored here." })).not.toContain("Ignored");
  });

  it("puts a quote's card under its first line, and several pieces in one text, at most five", () => {
    expect(
      newsText({
        ...BASE,
        kind: "quote_arrived",
        quoteCard: "Coral Springs Honda\nOut the door: $32,181",
      }),
    ).toBe("Coral Springs Honda sent a written quote:\nCoral Springs Honda\nOut the door: $32,181");
    const many = Array.from({ length: NEWS_PER_TEXT + 2 }, () => BASE);
    expect(newsTexts(many).split("\n\n")).toHaveLength(NEWS_PER_TEXT);
  });
});

describe("the model's one sentence", () => {
  it("keeps a plain short sentence, cleaned", () => {
    expect(guardedSentence("  They ask which\u200b color you prefer.  ")).toBe(
      "They ask which color you prefer.",
    );
  });

  it.each([
    ["a number", "Call them at 305-555-0123."],
    ["a figure", "They want $500 down."],
    ["an amount in words", "They want five hundred down."],
    ["an address", "See their page at example.com for more."],
    ["an email address", "Write to sales at sales@dealer.example."],
    ["a long word", `They said ${"x".repeat(31)}.`],
    ["too long", "a ".repeat(80)],
    ["nothing", "   "],
  ])("refuses %s", (_name, text) => {
    expect(guardedSentence(text)).toBeNull();
  });

  it("refuses what is not text", () => {
    expect(guardedSentence(null)).toBeNull();
    expect(guardedSentence(undefined)).toBeNull();
  });
});
