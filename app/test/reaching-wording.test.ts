// The texts' and calls' fixed sentences (docs/reaching.md, "What the texts' sentences are"): the
// first text's length, and the buyer's answer by why a text or a call did not go.

import { describe, expect, it } from "vitest";
import { threadAddress } from "../src/dealers/threads.js";
import { textAnswerAfterHold } from "../src/reaching/asks.js";
import { DEALER_TEXT_HELD } from "../src/reaching/texts.js";
import {
  CALL_ANSWERS,
  DEALER_TEXT_HELP,
  dealerTextAnswer,
  firstDealerText,
  STILL_BY_EMAIL,
  TEXT_ADDRESS_MARKER,
  TEXT_ANSWERS,
} from "../src/reaching/wording.js";

/** GSM 03.38's basic character set: a text of these alone is 160 characters a segment, 153 joined. */
const GSM7_BASIC =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";

function gsm7Only(text: string): boolean {
  return [...text].every((char) => GSM7_BASIC.includes(char));
}

/** A text as it goes: the thread's address written in where the marker is. */
function asSent(text: string, address: string): string {
  return text.replaceAll(TEXT_ADDRESS_MARKER, address);
}

describe("the first text's length", () => {
  const address = threadAddress("deals.ambaron.ai");
  const cases = [
    {
      what: "a 45-character car name with an 8-character stock number",
      car: {
        name: "2024 Mercedes-Benz GLE 450 4MATIC SUV Premium",
        vin: "4JGFB5KB0RA000001",
        stockNumber: "M2401234",
      },
    },
    {
      what: "a 35-character car name with a VIN and no stock number",
      car: {
        name: "2023 Toyota RAV4 Hybrid XSE Premium",
        vin: "JTMEWRFV0PD000001",
        stockNumber: null,
      },
    },
  ];
  for (const { what, car } of cases) {
    it(`is two SMS segments at most, for ${what}`, () => {
      expect(car.name).toHaveLength(what.startsWith("a 45") ? 45 : 35);
      const text = asSent(firstDealerText({ car, zip: "33101", deskLink: false }), address);
      expect(text.length).toBeLessThanOrEqual(306);
      expect(gsm7Only(text)).toBe(true);
    });
  }

  it("leaves code's automatic answer and the HELP answer one segment each", () => {
    const answer = asSent(dealerTextAnswer({ deskLink: false }), address);
    const help = asSent(DEALER_TEXT_HELP, address);
    expect(answer.length).toBeLessThanOrEqual(160);
    expect(help.length).toBeLessThanOrEqual(160);
    expect(gsm7Only(answer)).toBe(true);
    expect(gsm7Only(help)).toBe(true);
  });

  it("names the stock number when there is one, and the VIN otherwise", () => {
    const zip = "33101";
    expect(
      firstDealerText({
        car: { name: "2023 Honda CR-V EX-L", vin: "1HGCV1F30PA000123", stockNumber: "H1234" },
        zip,
        deskLink: false,
      }),
    ).toBe(
      `Hi, this is Ambaron, an AI assistant for a car buyer. They're ready to buy your 2023 Honda CR-V EX-L (stock H1234) and are comparing written quotes. Could you email your itemized out-the-door price for ZIP 33101 to ${TEXT_ADDRESS_MARKER}? Reply STOP to opt out.`,
    );
    expect(
      firstDealerText({
        car: { name: "2023 Honda CR-V EX-L", vin: "1HGCV1F30PA000123", stockNumber: null },
        zip,
        deskLink: false,
      }),
    ).toContain("your 2023 Honda CR-V EX-L (VIN 1HGCV1F30PA000123) and");
  });
});

describe("the buyer's answer about a text that did not go", () => {
  const dealer = "Coral Springs Honda";
  const usable = [
    DEALER_TEXT_HELD.off,
    DEALER_TEXT_HELD.noLine,
    DEALER_TEXT_HELD.retired,
    DEALER_TEXT_HELD.shape,
  ];
  const ended = [
    DEALER_TEXT_HELD.thread,
    DEALER_TEXT_HELD.closed,
    DEALER_TEXT_HELD.suppressed,
    DEALER_TEXT_HELD.outreach,
    DEALER_TEXT_HELD.accepted,
    DEALER_TEXT_HELD.noEmail,
  ];

  it("covers every hold reason in one of the lists below", () => {
    const named = new Set([
      ...usable,
      ...ended,
      DEALER_TEXT_HELD.stopped,
      DEALER_TEXT_HELD.dailyCap,
      DEALER_TEXT_HELD.dealerWrote,
    ]);
    expect([...named].sort()).toEqual(Object.values(DEALER_TEXT_HELD).sort());
  });

  for (const held of usable) {
    it(`says email goes on after "${held}" only while the thread is open`, () => {
      expect(textAnswerAfterHold(dealer, { threadOpen: true, held })).toBe(
        `I couldn't get the text through to ${dealer}.${STILL_BY_EMAIL}`,
      );
      expect(textAnswerAfterHold(dealer, { threadOpen: false, held })).toBe(
        `I couldn't get the text through to ${dealer}.`,
      );
    });
  }

  for (const held of ended) {
    it(`never says email goes on after "${held}"`, () => {
      expect(textAnswerAfterHold(dealer, { threadOpen: true, held })).toBe(
        TEXT_ANSWERS.failed(dealer, false),
      );
    });
  }

  it("says the dealer opted out after a stop, and email goes on only while the thread is open", () => {
    expect(textAnswerAfterHold(dealer, { threadOpen: true, held: DEALER_TEXT_HELD.stopped })).toBe(
      `${dealer} has opted out of texts from me, so I didn't send it. I'm still working with them by email.`,
    );
    expect(textAnswerAfterHold(dealer, { threadOpen: false, held: DEALER_TEXT_HELD.stopped })).toBe(
      `${dealer} has opted out of texts from me, so I didn't send it.`,
    );
  });

  it("says the day's limit was reached after the cap", () => {
    expect(textAnswerAfterHold(dealer, { threadOpen: true, held: DEALER_TEXT_HELD.dailyCap })).toBe(
      `I've reached today's limit on texts to ${dealer}, so I didn't send it. Ask me again tomorrow if you'd still like me to.`,
    );
  });

  it("says the dealer replied when they wrote after the question", () => {
    expect(
      textAnswerAfterHold(dealer, { threadOpen: true, held: DEALER_TEXT_HELD.dealerWrote }),
    ).toBe(TEXT_ANSWERS.dealerReplied(dealer));
  });

  it("counts a provider's refusal or failure, with no hold reason, as leaving email open", () => {
    for (const held of [undefined, null, "the provider refused the text (HTTP 422, code 10027)"]) {
      expect(textAnswerAfterHold(dealer, { threadOpen: true, held })).toBe(
        TEXT_ANSWERS.failed(dealer, true),
      );
      expect(textAnswerAfterHold(dealer, { threadOpen: false, held })).toBe(
        TEXT_ANSWERS.failed(dealer, false),
      );
    }
  });
});

describe("the buyer's answer about a call that was refused", () => {
  const name = "Coral Springs Honda";
  it("is said by the engine's stored refusal", () => {
    expect(CALL_ANSWERS.refused(name, "do_not_call")).toBe(
      `${name} has asked not to be called, so I didn't place the call.`,
    );
    expect(CALL_ANSWERS.refused(name, "mobile_number")).toBe(
      `I couldn't confirm that the number for ${name} is a business line, so I didn't place the call.`,
    );
    expect(CALL_ANSWERS.refused(name, "cap_reached")).toBe(
      `I've reached today's limit on calls, so I didn't call ${name}. Ask me again tomorrow if you'd still like me to.`,
    );
    expect(CALL_ANSWERS.refused(name, "outside_window")).toBe(
      `I couldn't reach ${name} during business hours in time, so I didn't place the call. Ask me again if you'd still like me to.`,
    );
    for (const other of ["not_configured", null, undefined, "something new"]) {
      expect(CALL_ANSWERS.refused(name, other)).toBe(
        `I'm not able to place calls right now, so I didn't call ${name}.`,
      );
    }
  });
});
