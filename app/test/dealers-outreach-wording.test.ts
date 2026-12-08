// The words code writes when it asks dealers (src/dealers/outreach-wording.ts): the first email
// byte for byte as Cameron approved it on 2026-11-29, with and without a stock number; the
// follow-up, the closing note and the paragraph about future requests; and the buyer's approval
// text and page in every variant the design lists. No function can be given, and so none can
// write, the buyer's name, phone, email address, street address or budget. Every dealer, car and
// buyer here is invented.

import { describe, expect, expectTypeOf, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { DESK_EMAIL_LINE } from "../src/dealers/desk-wording.js";
import {
  type ApprovalInput,
  approvalSummary,
  approvalText,
  closingNote,
  type FirstEmailFacts,
  FUTURE_REQUESTS_PARAGRAPH,
  firstEmail,
  followUpEmail,
  noDealerText,
  OUTREACH_APPROVAL_RESULT,
  OUTREACH_APPROVAL_TITLE,
  OUTREACH_APPROVE_BUTTON,
  type OutreachCar,
  type PlanDealerWords,
  secondWaveText,
} from "../src/dealers/outreach-wording.js";
import {
  DEALER_DESK_MARKER,
  DEALER_DESK_SHOWN,
  DEALER_STOP_MARKER,
  DEALER_STOP_SHOWN,
  REPLY_OPT_OUT,
  REPLY_SIGN_OFF,
} from "../src/dealers/reply-wording.js";
import { SUBJECT_MAX } from "../src/dealers/types.js";
import { carName } from "../src/listings/wording.js";

const CAR = carName({ year: 2023, make: "Honda", model: "CR-V", trim: "EX-L" });
const VIN = "1HGRS4H79PA012345";
const FACTS: FirstEmailFacts = { car: CAR, stockNumber: "H12345", vin: VIN, zip: "33139" };
const NO_STOCK: FirstEmailFacts = { ...FACTS, stockNumber: null };

/** The first email as docs (pass-decisions-2026-11-29.md, section 1) and the design give it. */
const APPROVED_FIRST_EMAIL = [
  "Hello,",
  "",
  "I'm Ambaron, an AI assistant writing for a buyer who is interested in the 2023 Honda CR-V EX-L you have listed (stock H12345, VIN 1HGRS4H79PA012345).",
  "",
  "Could you send an itemized out-the-door price for this car in writing, for registration in ZIP 33139? Please list the selling price, each dealer fee and add-on, tax, and the state title and registration fees, with the total.",
  "",
  "The buyer is ready to buy and is comparing written quotes from a few dealers. I work by email only, so please reply to this address. If the car has sold, a one-line reply saying so would help.",
  "",
  'To stop all email from Ambaron to your dealership, reply "stop" or open this link: {{dealer_stop_link}}',
  "",
  "Thank you,",
  "Ambaron, the AI advocate for car buyers",
].join("\n");

const SETTINGS = loadConfig({} as NodeJS.ProcessEnv);

/** Realistic Florida dealer names, invented, each with its car. */
const FLORIDA_DEALERS: readonly { name: string; car: string }[] = [
  { name: "Coral Springs Honda", car: "2023 Honda CR-V EX-L" },
  { name: "Honda of Fort Lauderdale", car: "2023 Honda CR-V EX" },
  { name: "Palm Beach Toyota", car: "2022 Toyota RAV4 XLE Premium" },
  { name: "Hollywood Mazda", car: "2023 Mazda CX-5 2.5 S Premium Plus" },
  { name: "Orlando Honda Superstore", car: "2023 Honda CR-V Sport Touring Hybrid" },
  { name: "Tampa Bay Toyota of Brandon", car: "2022 Toyota RAV4 Hybrid XSE" },
  { name: "Miami Lakes Automall Honda", car: "2023 Honda CR-V EX-L" },
  { name: "Boca Raton Mazda", car: "2023 Mazda CX-5 2.5 Turbo Signature" },
  { name: "West Palm Beach Hyundai", car: "2023 Hyundai Tucson SEL" },
  { name: "Kendall Toyota", car: "2022 Toyota RAV4 Limited" },
];

function planOf(count: number, waveSize = 5): PlanDealerWords[] {
  return FLORIDA_DEALERS.slice(0, count).map((dealer, index) => ({
    ...dealer,
    wave: index < waveSize ? 1 : 2,
  }));
}

function input(over: Partial<ApprovalInput> = {}): ApprovalInput {
  return {
    dealers: planOf(10),
    email: firstEmail(FACTS),
    amountPaidCents: 19_900,
    settings: SETTINGS,
    ...over,
  };
}

/** The email as the buyer is shown it: the stop link's marker as fixed words, never a link. */
const EMAIL_BLOCK = `Subject: Out-the-door price request: 2023 Honda CR-V EX-L, stock H12345\n\n${APPROVED_FIRST_EMAIL.replace("{{dealer_stop_link}}", "[unsubscribe link]")}`;
const LINK = "Approve here: {{secret:approval_link}} (the link works for 24 hours)";
const ONCE_YOU_APPROVE =
  "Once you approve, I email dealers during their business hours, follow up once with a dealer who doesn't answer, and reply to dealers' routine emails without asking you again. I won't accept, counter or agree to anything, or share your name or number, without your OK. I can't change this list, but until the first email goes out you can cancel for a full refund of your $199.";

describe("the first email to a dealer", () => {
  it("is the email Cameron approved, byte for byte, for a car with a stock number", () => {
    const email = firstEmail(FACTS);
    expect(email.subject).toBe("Out-the-door price request: 2023 Honda CR-V EX-L, stock H12345");
    expect(email.text).toBe(APPROVED_FIRST_EMAIL);
  });

  it("names a car with no stock number by its VIN, and is otherwise the same", () => {
    const email = firstEmail(NO_STOCK);
    expect(email.subject).toBe(
      "Out-the-door price request: 2023 Honda CR-V EX-L, VIN 1HGRS4H79PA012345",
    );
    expect(email.text).toBe(
      APPROVED_FIRST_EMAIL.replace(
        "(stock H12345, VIN 1HGRS4H79PA012345).",
        "(VIN 1HGRS4H79PA012345).",
      ),
    );
    // A stock number not in the desk's form is none.
    expect(firstEmail({ ...FACTS, stockNumber: "H 12345\nCall Pat" })).toEqual(email);
  });

  it("names a car with no trim by its year, make and model", () => {
    const car = carName({ year: 2023, make: "Honda", model: "CR-V", trim: null });
    const email = firstEmail({ ...FACTS, car });
    expect(email.subject).toBe("Out-the-door price request: 2023 Honda CR-V, stock H12345");
    expect(email.text).toContain(
      "interested in the 2023 Honda CR-V you have listed (stock H12345, VIN 1HGRS4H79PA012345).",
    );
  });

  it("shares its opt-out line and sign-off with the fixed replies", () => {
    const text = firstEmail(FACTS).text;
    expect(text.endsWith(`${REPLY_OPT_OUT}\n\n${REPLY_SIGN_OFF}`)).toBe(true);
  });

  it("carries the stop link's marker, never a link, and shows the buyer fixed words in its place", () => {
    for (const text of [
      firstEmail(FACTS).text,
      followUpEmail({ ...FACTS, firstSubject: "x" }).text,
      closingNote({ ...FACTS, firstSubject: "x" }).text,
    ]) {
      expect(text.split(DEALER_STOP_MARKER)).toHaveLength(2);
      expect(text).not.toContain("/dealer-stop/");
    }
    for (const shown of [approvalText(input()), JSON.stringify(approvalSummary(input()))]) {
      expect(shown).not.toContain(DEALER_STOP_MARKER);
      expect(shown).not.toContain("/dealer-stop/");
      expect(shown).toContain(`or open this link: ${DEALER_STOP_SHOWN}`);
    }
    expect(DEALER_STOP_SHOWN).toBe("[unsubscribe link]");
  });

  it("carries the Desk link's line before the opt-out line only when the Desk link is on", () => {
    const firstSubject = firstEmail(FACTS).subject;
    expect(firstEmail(FACTS).text).not.toContain(DEALER_DESK_MARKER);
    expect(firstEmail(FACTS, { deskLink: false }).text).toBe(firstEmail(FACTS).text);
    expect(followUpEmail({ ...FACTS, firstSubject }).text).not.toContain(DEALER_DESK_MARKER);
    for (const text of [
      firstEmail(FACTS, { deskLink: true }).text,
      followUpEmail({ ...FACTS, firstSubject }, { deskLink: true }).text,
    ]) {
      expect(text).toContain(`\n\n${DESK_EMAIL_LINE}\n\n${REPLY_OPT_OUT}\n\n${REPLY_SIGN_OFF}`);
      expect(text.split(DEALER_DESK_MARKER)).toHaveLength(2);
      expect(text).not.toContain("/desk/");
    }
    // The first email is otherwise the one Cameron approved, word for word.
    expect(firstEmail(FACTS, { deskLink: true }).text.replace(`${DESK_EMAIL_LINE}\n\n`, "")).toBe(
      firstEmail(FACTS).text,
    );
    expect(DESK_EMAIL_LINE).toBe(
      "If it is easier, you can type your itemized out-the-door price into this form instead of replying: {{dealer_desk_link}}",
    );
    // The buyer is shown fixed words in the link's place, never a link or the marker.
    const on = input({ email: firstEmail(FACTS, { deskLink: true }) });
    for (const shown of [approvalText(on), JSON.stringify(approvalSummary(on))]) {
      expect(shown).not.toContain(DEALER_DESK_MARKER);
      expect(shown).not.toContain("/desk/");
      expect(shown).toContain(`instead of replying: ${DEALER_DESK_SHOWN}`);
    }
    expect(DEALER_DESK_SHOWN).toBe("[quote form link]");
  });
});

describe("the follow-up and the closing note", () => {
  const firstSubject = firstEmail(FACTS).subject;

  it("follows up in the first email's thread, with the request again", () => {
    const email = followUpEmail({ ...FACTS, firstSubject });
    expect(email.subject).toBe(
      "Re: Out-the-door price request: 2023 Honda CR-V EX-L, stock H12345",
    );
    expect(email.text).toBe(
      [
        "Hello,",
        "I'm Ambaron, an AI assistant writing for a buyer. I'm following up on my earlier email about the 2023 Honda CR-V EX-L you have listed (stock H12345, VIN 1HGRS4H79PA012345).",
        "The buyer is still interested and ready to buy. Could you send an itemized out-the-door price for this car in writing, for registration in ZIP 33139? Please list the selling price, each dealer fee and add-on, tax, and the state title and registration fees, with the total. If the car has sold, a one-line reply saying so would help.",
        REPLY_OPT_OUT,
        REPLY_SIGN_OFF,
      ].join("\n\n"),
    );
    const noStock = followUpEmail({ ...NO_STOCK, firstSubject: firstEmail(NO_STOCK).subject });
    expect(noStock.subject).toBe(
      "Re: Out-the-door price request: 2023 Honda CR-V EX-L, VIN 1HGRS4H79PA012345",
    );
    expect(noStock.text).toContain("you have listed (VIN 1HGRS4H79PA012345).");
    // "Re: " goes in front once.
    expect(followUpEmail({ ...FACTS, firstSubject: `Re: ${firstSubject}` }).subject).toBe(
      `Re: ${firstSubject}`,
    );
  });

  it("closes the request in one short note that asks for no reply", () => {
    const note = closingNote({ ...FACTS, firstSubject });
    expect(note.subject).toBe(`Re: ${firstSubject}`);
    expect(note.text).toBe(
      [
        "Hello,",
        "The buyer I was writing for about the 2023 Honda CR-V EX-L (stock H12345, VIN 1HGRS4H79PA012345) is no longer looking, so I'm closing this request. No reply is needed.",
        REPLY_OPT_OUT,
        REPLY_SIGN_OFF,
      ].join("\n\n"),
    );
    expect(closingNote({ ...NO_STOCK, firstSubject }).text).toContain(
      "2023 Honda CR-V EX-L (VIN 1HGRS4H79PA012345) is no longer looking",
    );
  });

  it("asks about future requests in the one fixed paragraph", () => {
    expect(FUTURE_REQUESTS_PARAGRAPH).toBe(
      'One more question: may I send out-the-door price requests from Ambaron\'s other buyers to this address in the future? A yes or no in your reply is enough, and you can withdraw a yes at any time by replying "stop".',
    );
  });
});

describe("the buyer's approval text", () => {
  it("shows five dealers first and five then, the email word for word, and the link with its hours", () => {
    expect(approvalText(input())).toBe(
      [
        "Here's my plan for your Buying Pass. Nothing goes to a dealer until you approve it.",
        [
          "I'll email these 5 dealers first, each about the car it has:",
          "1. Coral Springs Honda: 2023 Honda CR-V EX-L",
          "2. Honda of Fort Lauderdale: 2023 Honda CR-V EX",
          "3. Palm Beach Toyota: 2022 Toyota RAV4 XLE Premium",
          "4. Hollywood Mazda: 2023 Mazda CX-5 2.5 S Premium Plus",
          "5. Orlando Honda Superstore: 2023 Honda CR-V Sport Touring Hybrid",
        ].join("\n"),
        [
          "If fewer than 2 of them send a full written price within 3 business days, I'll email these 5 as well:",
          "6. Tampa Bay Toyota of Brandon: 2022 Toyota RAV4 Hybrid XSE",
          "7. Miami Lakes Automall Honda: 2023 Honda CR-V EX-L",
          "8. Boca Raton Mazda: 2023 Mazda CX-5 2.5 Turbo Signature",
          "9. West Palm Beach Hyundai: 2023 Hyundai Tucson SEL",
          "10. Kendall Toyota: 2022 Toyota RAV4 Limited",
        ].join("\n"),
        "This is the first email, word for word. The others differ only in the car:",
        EMAIL_BLOCK,
        ONCE_YOU_APPROVE,
        LINK,
      ].join("\n\n"),
    );
  });

  it("shows one dealer unnumbered, as the email, with one follow-up if it doesn't answer", () => {
    expect(approvalText(input({ dealers: planOf(1) }))).toBe(
      [
        "Here's my plan for your Buying Pass. Nothing goes to a dealer until you approve it.",
        "I'll email this dealer about the car it has:\nCoral Springs Honda: 2023 Honda CR-V EX-L",
        "This is the email, word for word:",
        EMAIL_BLOCK,
        ONCE_YOU_APPROVE.replace(
          "follow up once with a dealer who doesn't answer",
          "follow up once if the dealer doesn't answer",
        ),
        LINK,
      ].join("\n\n"),
    );
  });

  it("leaves out the second group, and the word first, for two to five dealers in one group", () => {
    const text = approvalText(input({ dealers: planOf(3) }));
    expect(text).toContain(
      "I'll email these 3 dealers, each about the car it has:\n1. Coral Springs Honda: 2023 Honda CR-V EX-L\n2. Honda of Fort Lauderdale: 2023 Honda CR-V EX\n3. Palm Beach Toyota: 2022 Toyota RAV4 XLE Premium\n\nThis is the first email, word for word. The others differ only in the car:",
    );
    expect(text).not.toContain("as well");
    expect(approvalText(input({ dealers: planOf(5) }))).not.toContain("If fewer than");
  });

  it("names a second group of one as this one", () => {
    expect(approvalText(input({ dealers: planOf(6) }))).toContain(
      "If fewer than 2 of them send a full written price within 3 business days, I'll email this one as well:\n6. Tampa Bay Toyota of Brandon: 2022 Toyota RAV4 Hybrid XSE",
    );
  });

  it("says a first group of one, and a minimum of one, in words that fit them", () => {
    const one = { ...SETTINGS, PASS_SECOND_WAVE_MIN_QUOTES: 1 };
    expect(approvalText(input({ dealers: planOf(3, 1), settings: one }))).toContain(
      "I'll email this dealer first, about the car it has:\n1. Coral Springs Honda: 2023 Honda CR-V EX-L\n\nIf it doesn't send a full written price within 3 business days, I'll email these 2 as well:\n2. Honda of Fort Lauderdale",
    );
    expect(approvalText(input({ dealers: planOf(7), settings: one }))).toContain(
      "If none of them sends a full written price within 3 business days, I'll email these 2 as well:",
    );
    const oneDay = { ...SETTINGS, PASS_SECOND_WAVE_AFTER_BUSINESS_DAYS: 1 };
    expect(approvalText(input({ settings: oneDay }))).toContain("within 1 business day,");
  });

  it("leaves the follow-up clause out at none, and says no count for more than one", () => {
    const none = approvalText(input({ settings: { ...SETTINGS, DEALER_FOLLOW_UPS_MAX: 0 } }));
    expect(none).toContain(
      "Once you approve, I email dealers during their business hours and reply to dealers' routine emails without asking you again.",
    );
    expect(none).not.toContain("follow up");
    const two = { ...SETTINGS, DEALER_FOLLOW_UPS_MAX: 2 };
    expect(approvalText(input({ settings: two }))).toContain(
      "during their business hours, follow up with a dealer who doesn't answer, and reply",
    );
    expect(approvalText(input({ settings: two, dealers: planOf(1) }))).toContain(
      "during their business hours, follow up if the dealer doesn't answer, and reply",
    );
  });

  it("states the amount paid, and no refund for a pass a code made free", () => {
    expect(approvalText(input({ amountPaidCents: 9_950 }))).toContain(
      "you can cancel for a full refund of your $99.50.",
    );
    const free = approvalText(input({ amountPaidCents: 0 }));
    expect(free).toContain(
      "I can't change this list, but until the first email goes out you can cancel.\n\nApprove here:",
    );
    expect(free).not.toContain("refund");
    expect(free).not.toContain("$");
  });

  it("states the link's hours from the setting", () => {
    expect(approvalText(input({ settings: { ...SETTINGS, PASS_APPROVAL_HOURS: 1 } }))).toContain(
      "(the link works for 1 hour)",
    );
    expect(approvalText(input({ settings: { ...SETTINGS, PASS_APPROVAL_HOURS: 72 } }))).toContain(
      "(the link works for 72 hours)",
    );
  });
});

describe("the approval page", () => {
  it("has its title, the same lists, the email as it is, what happens after, and its words after a tap", () => {
    const summary = approvalSummary(input({ dealers: planOf(6) }));
    expect(summary.title).toBe(OUTREACH_APPROVAL_TITLE);
    expect(summary.title).toBe("Approve the first emails to dealers");
    expect(summary.lines).toEqual([
      "I'll email these 5 dealers first, each about the car it has:",
      "1. Coral Springs Honda: 2023 Honda CR-V EX-L",
      "2. Honda of Fort Lauderdale: 2023 Honda CR-V EX",
      "3. Palm Beach Toyota: 2022 Toyota RAV4 XLE Premium",
      "4. Hollywood Mazda: 2023 Mazda CX-5 2.5 S Premium Plus",
      "5. Orlando Honda Superstore: 2023 Honda CR-V Sport Touring Hybrid",
      "If fewer than 2 of them send a full written price within 3 business days, I'll email this one as well:",
      "6. Tampa Bay Toyota of Brandon: 2022 Toyota RAV4 Hybrid XSE",
      "This is the first email, word for word. The others differ only in the car:",
    ]);
    expect(summary.preformatted).toBe(EMAIL_BLOCK);
    expect(summary.linesAfter).toEqual([
      "After you approve, I email dealers during their business hours, follow up once with a dealer who doesn't answer, and reply to dealers' routine emails without asking you again. I won't accept, counter or agree to anything, or share your name or number, without your OK.",
    ]);
    expect(summary.amountCents).toBeUndefined();
    expect(OUTREACH_APPROVE_BUTTON).toBe("Approve and send");
    expect(OUTREACH_APPROVAL_RESULT).toEqual({
      approved: "Approved. The first emails go out during dealers' business hours.",
      used: "This was already approved. Nothing more is needed.",
      expired:
        "This link has expired. Text Ambaron and ask to see the dealer emails again, and you'll get a fresh link.",
      noLongerValid: "This link is no longer valid. Text Ambaron for the current plan.",
    });
  });
});

describe("the buyer's other texts about asking dealers", () => {
  it("says once that no dealer can be emailed, with the refund only for a pass that was paid", () => {
    expect(noDealerText(19_900)).toBe(
      "Your Buying Pass is live, but right now I can't email any dealer that has a car matching your search. No dealer has been contacted. If you'd like to cancel for a full refund of your $199, just tell me.",
    );
    expect(noDealerText(0)).toBe(
      "Your Buying Pass is live, but right now I can't email any dealer that has a car matching your search. No dealer has been contacted. If you'd like to cancel, just tell me.",
    );
  });

  it("tells of the second wave in the news's own words", () => {
    expect(secondWaveText({ minQuotes: 2, firstCount: 5, secondCount: 5 })).toBe(
      "Fewer than 2 of the first 5 dealers have sent a full written price, so I'm now emailing the other 5, as you approved.",
    );
    expect(secondWaveText({ minQuotes: 2, firstCount: 5, secondCount: 1 })).toContain(
      "the other one, as you approved.",
    );
  });
});

describe("what no function here can write", () => {
  it("takes no field for the buyer's name, phone, email address, street address or budget", () => {
    // The inputs' keys, in full: a field for any of the buyer's details would change these.
    expectTypeOf<keyof OutreachCar>().toEqualTypeOf<"car" | "stockNumber" | "vin">();
    expectTypeOf<keyof FirstEmailFacts>().toEqualTypeOf<"car" | "stockNumber" | "vin" | "zip">();
    expectTypeOf<keyof ApprovalInput>().toEqualTypeOf<
      "dealers" | "email" | "amountPaidCents" | "settings"
    >();
    expectTypeOf<keyof PlanDealerWords>().toEqualTypeOf<"name" | "car" | "wave">();
  });

  it("writes none of the buyer's details even when they are passed in beside the facts", () => {
    const buyer = {
      name: "Priya Ramaswamy",
      phone: "+1 305 555 0199",
      email: "priya.ramaswamy@example.com",
      address: "1200 Brickell Bay Drive, Apt 4",
      budget: "$31,750",
    };
    const planted = { ...FACTS, ...buyer } as FirstEmailFacts;
    const firstSubject = firstEmail(FACTS).subject;
    // The approval's input has an `email` of its own (the dealer's email), and each dealer a
    // `name` (the dealer's), so the buyer's are planted beside them under other keys, on the
    // input and on each dealer of the plan.
    const { email: buyerEmail, name: buyerName, ...rest } = buyer;
    const besides = { ...rest, buyerEmail, buyerName };
    const plantedPlan = {
      ...input(),
      ...besides,
      dealers: planOf(10).map((dealer) => ({ ...dealer, ...besides })),
    } as ApprovalInput;
    const outputs = [
      firstEmail(planted),
      followUpEmail({ ...planted, firstSubject }),
      closingNote({ ...planted, firstSubject }),
      { text: approvalText(plantedPlan) },
      { text: JSON.stringify(approvalSummary(plantedPlan)) },
    ];
    for (const output of outputs) {
      const words = JSON.stringify(output);
      for (const value of Object.values(buyer)) {
        expect(words).not.toContain(value);
      }
    }
  });

  it("writes plain ASCII only, and subjects within SUBJECT_MAX for the longest car words and stock number", () => {
    const longest: FirstEmailFacts = {
      car: `2023 ${"Very Long Model Name ".repeat(10)}`,
      stockNumber: "S".repeat(40),
      vin: VIN,
      zip: "33139",
    };
    const first = firstEmail(longest);
    const all = [
      first,
      firstEmail(NO_STOCK),
      followUpEmail({ ...longest, firstSubject: first.subject }),
      closingNote({ ...longest, firstSubject: first.subject }),
    ];
    for (const email of all) {
      expect(email.subject.length).toBeLessThanOrEqual(SUBJECT_MAX);
    }
    const texts = [
      ...all.flatMap((email) => [email.subject, email.text]),
      approvalText(input()),
      approvalText(input({ dealers: planOf(1), amountPaidCents: 0 })),
      JSON.stringify(approvalSummary(input())),
      noDealerText(19_900),
      noDealerText(0),
      FUTURE_REQUESTS_PARAGRAPH,
      ...Object.values(OUTREACH_APPROVAL_RESULT),
      secondWaveText({ minQuotes: 2, firstCount: 5, secondCount: 5 }),
    ];
    for (const text of texts) {
      expect(text, text.slice(0, 60)).toMatch(/^[\x20-\x7e\n]*$/);
    }
  });

  it("says nothing of a financing comparison, contract review, or pickup or delivery", () => {
    const text = approvalText(input()).toLowerCase();
    for (const word of ["financ", "contract", "pickup", "pick up", "deliver"]) {
      expect(text).not.toContain(word);
    }
  });
});
