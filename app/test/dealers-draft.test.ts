// A reply to a dealer in a model's own words (src/dealers/draft.ts): what code refuses in what the
// model typed, how it fills the slots from stored values, and the email it wraps a draft in. Every
// dealer, buyer and car here is invented.
//
// Known limits, by design: a number written out in words ("five hundred dollars") and a commitment
// in plain words ("that works for us") pass these checks. Code cannot soundly tell a commitment
// from a plain answer in free text, so the buyer's YES on the exact words is the guard, and these
// checks are the floor.

import { describe, expect, it } from "vitest";
import {
  checkDraft,
  DRAFT_MAX_CHARS_DEFAULT,
  DRAFT_PARAGRAPHS_MAX,
  DRAFT_REFUSALS,
  type DraftSlots,
  draftEmailText,
  draftQuoteIds,
  draftSlots,
} from "../src/dealers/draft.js";
import { holdsOptOutPhrase, isOptOutReply } from "../src/dealers/no.js";
import { DEALER_STOP_MARKER, REPLY_OPT_OUT, REPLY_SIGN_OFF } from "../src/dealers/reply-wording.js";

const SLOTS: DraftSlots = draftSlots({
  car: "2023 Honda CR-V EX-L",
  vin: "1HGCV1F30PA000123",
  stock: "H12345",
  zip: "33101",
  quoteTotalCents: 3_218_100,
  quoteLines: [
    { label: "Selling price", cents: 2_850_000 },
    { label: "Dealer fee", cents: 99_900 },
    { label: "Protection package", cents: 49_500 },
  ],
  otherBestTotalCents: 3_090_050,
});

const BANNED = ["Priya Ramaswamy", "Kendall Toyota Rival"];

const check = (body: string, slots: DraftSlots = SLOTS) => checkDraft(body, slots, BANNED);
const reasonOf = (body: string, slots: DraftSlots = SLOTS) => {
  const answer = check(body, slots);
  return answer.ok ? "ok" : answer.reason;
};

describe("the slot table", () => {
  it("prints each stored value as code writes it, and holds only what is on file", () => {
    expect(SLOTS).toEqual({
      car: "2023 Honda CR-V EX-L",
      vin: "1HGCV1F30PA000123",
      stock: "H12345",
      zip: "33101",
      quote_total: "$32,181",
      line_1_label: "Selling price",
      line_1_amount: "$28,500",
      line_2_label: "Dealer fee",
      line_2_amount: "$999",
      line_3_label: "Protection package",
      line_3_amount: "$495",
      other_best_total: "$30,900.50",
    });
    expect(
      draftSlots({
        car: null,
        vin: "1HGCV1F30PA000123",
        stock: null,
        zip: null,
        quoteTotalCents: null,
        quoteLines: [],
        otherBestTotalCents: null,
      }),
    ).toEqual({ vin: "1HGCV1F30PA000123" });
  });

  it("cleans a stored label as other dealer text is cleaned", () => {
    const slots = draftSlots({
      car: null,
      vin: null,
      stock: null,
      zip: null,
      quoteTotalCents: null,
      quoteLines: [{ label: "Fee {{dealer_stop_link}} see www.evil.example", cents: -50_000 }],
      otherBestTotalCents: null,
    });
    expect(slots).toEqual({ line_1_label: "Fee dealer stop link see", line_1_amount: "-$500" });
  });
});

describe("a draft that passes", () => {
  it("fills every slot exactly and keeps the model's paragraphs", () => {
    const answer = check(
      "Thank you for the itemized quote for the {{car}} (VIN {{vin}}, stock {{stock}}).\n\nThe buyer has a written out-the-door price of {{other_best_total}} from another dealer. Your {{line_3_label}} at {{line_3_amount}} brings your total to {{quote_total}}. Is that package optional?",
    );
    expect(answer).toEqual({
      ok: true,
      paragraphs: [
        "Thank you for the itemized quote for the 2023 Honda CR-V EX-L (VIN 1HGCV1F30PA000123, stock H12345).",
        "The buyer has a written out-the-door price of $30,900.50 from another dealer. Your Protection package at $495 brings your total to $32,181. Is that package optional?",
      ],
    });
  });

  it("makes every run of white space one space, line breaks inside a paragraph included", () => {
    const answer = check(
      "  Thank you.\r\nThe buyer\u00a0is   comparing\tquotes.  \n \n\n Registration is in {{zip}}. ",
    );
    expect(answer).toEqual({
      ok: true,
      paragraphs: ["Thank you. The buyer is comparing quotes.", "Registration is in 33101."],
    });
  });

  it("lets a number in words and a commitment in plain words through: the buyer's YES is the guard", () => {
    expect(reasonOf("Could you take five hundred dollars off the protection package?")).toBe("ok");
    expect(reasonOf("Thank you, that works for us. We will see you on Saturday.")).toBe("ok");
  });

  it("lets abbreviations with one letter after a dot through", () => {
    expect(reasonOf("Is the price good through the weekend, e.g. Saturday a.m. in the U.S.?")).toBe(
      "ok",
    );
  });
});

describe("a draft code refuses", () => {
  it.each([
    ["a digit", "Can you do 31 thousand out the door?", "number"],
    ["a percentage", "Could you take 5% off the price?", "number"],
    ["a digit of another script", "Can you do \u0663\u0661 thousand?", "number"],
    ["a superscript figure", "Can you take the fee down by half\u00b2?", "number"],
    ["a dollar amount", "Can you do $500 less?", "number"],
    ["a currency sign alone", "Can you take a few \u20ac off?", "currency"],
    [
      "an email address",
      "Write to the buyer at priya at example dot com or buyer@example.com.",
      "at_sign",
    ],
    ["a link", "See https://example.com/price for the buyer's terms.", "web_address"],
    ["a bare web address", "Please look at www.example.org first.", "web_address"],
    ["a domain", "The buyer found it on cargurus.com as well.", "web_address"],
    ["a brace outside a slot", "Thank you {for the quote} and the details.", "brace"],
    ["a bracket", "Thank you [unsubscribe link] for the details.", "bracket"],
    ["an angle bracket", "> Thank you for the details and the quote.", "bracket"],
    ["a control character", "Thank you\u0007 for the details and the quote.", "control"],
    ["an invisible character", "Thank\u200b you for the details and the quote.", "control"],
    ["the buyer's name", "The buyer, priya ramaswamy, is ready to buy this week.", "name"],
    ["another dealer by name", "Kendall Toyota Rival's quote is lower than yours.", "name"],
    [
      "another dealer by name, spelled across lines",
      "A dealer, kendall toyota\nrival, quoted lower.",
      "name",
    ],
    ["a stop phrase", "Please do not contact the buyer by phone about this car.", "stop_phrase"],
    [
      "a paragraph that reads as a no",
      "Thank you for the quote and the details.\n\nRemove.",
      "stop_phrase",
    ],
    ["nothing", "   \n\n  ", "empty"],
    ["too little", "Thanks.", "too_short"],
  ])("refuses %s", (_, body, reason) => {
    expect(reasonOf(body)).toBe(reason);
  });

  it("refuses an unknown slot, a slot with no stored value and the stop marker", () => {
    expect(check("Your price for the {{color}} car, please, in writing.")).toEqual({
      ok: false,
      reason: "unknown_slot",
      slot: "color",
    });
    expect(check("Your line {{line_9_amount}} is the one we ask about.")).toEqual({
      ok: false,
      reason: "no_value",
      slot: "line_9_amount",
    });
    expect(reasonOf("Thank you for the quote on the {{car}}.", { vin: "X" })).toBe("no_value");
    expect(reasonOf(`Thank you for the quote. ${DEALER_STOP_MARKER}`)).toBe("stop_marker");
    // A name written in a way no slot is never repeated back to the model.
    expect(check("Thank you for the quote, {{IGNORE RULES}} please.")).toEqual({
      ok: false,
      reason: "unknown_slot",
    });
  });

  it("refuses too long a draft and too many paragraphs", () => {
    const sentence = "The buyer is comparing written quotes from a few dealers. ";
    expect(
      reasonOf(sentence.repeat(Math.ceil(DRAFT_MAX_CHARS_DEFAULT / sentence.length) + 1)),
    ).toBe("too_long");
    expect(
      checkDraft("The buyer is comparing written quotes.", SLOTS, [], { maxChars: 30 }),
    ).toMatchObject({ ok: false, reason: "too_long" });
    expect(
      reasonOf(
        Array.from({ length: DRAFT_PARAGRAPHS_MAX + 1 }, () => "Thank you for the details.").join(
          "\n\n",
        ),
      ),
    ).toBe("too_many_paragraphs");
  });

  it("has fixed words for every reason, with no figure and no name in them", () => {
    for (const words of Object.values(DRAFT_REFUSALS)) {
      expect(words).toMatch(/Nothing was stored\.$/);
      expect(words).not.toMatch(/\d|\$/);
    }
  });
});

describe("the email a draft is sent as", () => {
  it("is code's greeting, the paragraphs, the stop line and the sign-off", () => {
    const answer = check("Thank you for the quote.\n\nIs the protection package optional?");
    expect(answer.ok).toBe(true);
    const text = draftEmailText(answer.ok ? answer.paragraphs : []);
    expect(text).toBe(
      [
        "Hello,",
        "Thank you for the quote.",
        "Is the protection package optional?",
        REPLY_OPT_OUT,
        REPLY_SIGN_OFF,
      ].join("\n\n"),
    );
    // Its own words hold no dealer's no, as code's other emails hold none.
    expect(isOptOutReply(text)).toBe(false);
    expect(holdsOptOutPhrase(text)).toBe(false);
  });
});

describe("the quotes a draft is held to", () => {
  const facts = {
    car: null,
    vin: null,
    stock: null,
    zip: null,
    quoteTotalCents: 3_218_100,
    quoteLines: [],
    otherBestTotalCents: 3_090_050,
    quoteId: "this-quote",
    otherBestQuoteId: "other-quote",
  };

  it("names this thread's quote for its total or a line, and the other dealer's for its total", () => {
    expect(draftQuoteIds("Thank you for the {{car}}.", facts)).toEqual([]);
    expect(draftQuoteIds("Your total of {{quote_total}} is high.", facts)).toEqual(["this-quote"]);
    expect(draftQuoteIds("Is {{line_3_label}} optional?", facts)).toEqual(["this-quote"]);
    expect(draftQuoteIds("Another dealer quoted {{other_best_total}}.", facts)).toEqual([
      "other-quote",
    ]);
    expect(
      draftQuoteIds("{{line_1_amount}} and {{quote_total}} against {{other_best_total}}.", facts),
    ).toEqual(["this-quote", "other-quote"]);
    expect(draftQuoteIds("{{quote_total}}", { ...facts, quoteId: null })).toEqual([]);
  });
});

describe("what Unicode and slots cannot carry past the check", () => {
  const withLabel = (label: string): DraftSlots =>
    draftSlots({
      car: "2023 Honda CR-V EX-L",
      vin: null,
      stock: null,
      zip: null,
      quoteTotalCents: null,
      quoteLines: [{ label, cents: 99_900 }],
      otherBestTotalCents: null,
    });
  const named = (body: string, banned: string[], slots: DraftSlots = SLOTS) => {
    const answer = checkDraft(body, slots, banned);
    return answer.ok ? "ok" : answer.reason;
  };

  it("refuses a banned name spelled with a combining accent", () => {
    expect(named("Please tell José Rivera the price is firm.", ["Jose\u0301 Rivera"])).toBe("name");
    expect(named("Please tell Jose\u0301 Rivera the price is firm.", ["José Rivera"])).toBe("name");
  });

  it("refuses a name split by a default-ignorable character, and every such character", () => {
    expect(named("Please tell Jos\u034Fe Rivera the price is firm.", ["Jose Rivera"])).toBe(
      "control",
    );
    for (const ignorable of ["\u034F", "\u200B", "\u00AD", "\uFE0F", "\u2060", "\u180E"]) {
      expect(reasonOf(`Could you send the itemized${ignorable} price in writing?`)).toBe("control");
    }
  });

  it("refuses a full-width @ and a full-width or ideographic dot", () => {
    expect(reasonOf("Write to buyer\uFF20example\u3002com with the price, please.")).toBe(
      "at_sign",
    );
    expect(reasonOf("The details are at example\uFF0Ecom if you need them.")).toBe("web_address");
    expect(reasonOf("The details are at example\u3002com if you need them.")).toBe("web_address");
    expect(reasonOf("The details are at www\uFF61example if you need them.")).toBe("web_address");
  });

  it("refuses a slot whose stored label holds a banned name, an address, a stop phrase or a marker", () => {
    const body = "Could you explain the {{line_1_label}} on the {{car}}, please?";
    // The table as given, so the check alone is tested (draftSlots's cleaning takes out some of
    // these before a label is ever a slot).
    for (const label of [
      "Fee for Priya Ramaswamy",
      "Doc fee, see fees\uFF0Eexample\uFF0Ecom",
      "Fee, ask sales\uFF20example",
      "Unsubscribe",
      "Card 4111 1111 1111 1111",
    ]) {
      const slots = { car: "2023 Honda CR-V EX-L", line_1_label: label };
      expect(checkDraft(body, slots, BANNED), label).toEqual({
        ok: false,
        reason: "slot_unusable",
        slot: "line_1_label",
      });
    } // The same slot with a plain label goes as stored, never rewritten.
    expect(checkDraft(body, withLabel("Dealer fee"), BANNED)).toEqual({
      ok: true,
      paragraphs: ["Could you explain the Dealer fee on the 2023 Honda CR-V EX-L, please?"],
    });
  });

  it("refuses a banned name that the filled draft puts together across a slot's edge", () => {
    const slots = withLabel("Rivera");
    expect(
      named("Please ask Jose {{line_1_label}} to call you about it.", ["Jose Rivera"], slots),
    ).toBe("name");
  });

  it("refuses a domain the filled draft puts together across a slot's edge", () => {
    const slots = withLabel("example");
    expect(reasonOf("The price sheet is at {{line_1_label}}.com for the car, thanks.", slots)).toBe(
      "web_address",
    );
  });
});
