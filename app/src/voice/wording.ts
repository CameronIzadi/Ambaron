// Every sentence a business hears on one of Ambaron's calls, and every sentence a customer reads
// about one, in code's fixed words (docs/voice.md, "What a call says"). The provider's agent says
// only these, in the order RETELL_AGENT_SETUP's prompt sets out: the opening, the business's name,
// the purpose, the questions, and the closing when the business does not want the call. No price,
// no name but the customer's first one and no phone number but the callback number is in them.
//
// The opening follows the pattern of the AI calling assistants studied (docs/voice.md, "Research"):
// it names Ambaron and that it is an AI at the very start, whom it calls for by first name only,
// that it is not that person, and that the call is transcribed (Florida is a two-party consent
// state, Fla. Stat. 934.03). A call for a Buying Pass names no buyer at all.

import type { CallBrief } from "./provider.js";

/** The car a call is about, as stored: never anything a model wrote. */
export interface CallCar {
  year: number;
  make: string;
  model: string;
  trim: string | null;
}

/** "a 2019 Honda Civic EX": a model year is said "twenty nineteen", so it always takes "a". */
export function carWords(car: CallCar): string {
  return `a ${[car.year, car.make, car.model, car.trim].filter(Boolean).join(" ")}`;
}

/**
 * The opening, said as soon as the call is answered. With a first name, "calling for Maria"; with
 * none (every call of a Buying Pass), "calling for a customer" or "for a car buyer".
 */
export function callOpening(input: {
  firstName: string | null;
  forWhom: "customer" | "buyer";
}): string {
  const who = input.firstName ?? (input.forWhom === "buyer" ? "a car buyer" : "a customer");
  const notThem = input.firstName ? `, not ${input.firstName}` : "";
  return `Hi, this is Ambaron, an AI assistant calling for ${who}. I'm an AI${notThem}, and this call is transcribed for notes.`;
}

/** Said once and then the call ends, when the business does not take an AI's call or asks not to be called. */
export const CALL_CLOSING =
  "Understood. Ambaron won't call this number again. Thank you, and goodbye.";

/** What a call to a repair shop is for, and what it asks, by the shop-call port's purpose. */
export function shopCallWords(input: {
  purpose: "quote" | "book" | "confirm_open";
  car: CallCar;
  mileage: number | null;
  job: string;
}): Pick<CallBrief, "purpose" | "mayShare" | "questions"> {
  const car = carWords(input.car);
  const mayShare = [
    `The car is ${car}.`,
    ...(input.mileage === null
      ? []
      : [`It has about ${input.mileage.toLocaleString("en-US")} miles.`]),
    `The work is: ${input.job}.`,
  ];
  switch (input.purpose) {
    case "quote":
      return {
        purpose: `I'm calling to ask what you would charge for ${input.job} on ${car}.`,
        mayShare,
        questions: [
          `What would you charge for ${input.job} on ${car}, parts and labor?`,
          "Is that price likely to change once you see the car?",
        ],
      };
    case "book":
      return {
        purpose: `I'm calling to book ${input.job} for ${car}.`,
        mayShare,
        questions: [
          "When is your first opening for this work?",
          "Can you book the car in for that time?",
          "What would you charge for it, parts and labor?",
        ],
      };
    case "confirm_open":
      return {
        purpose: `I'm calling to check you're open and can take ${car} for ${input.job}.`,
        mayShare,
        questions: ["Are you open today?", `Can you take ${car} for ${input.job}?`],
      };
  }
}

/**
 * What a call to a dealer's sales line for a Buying Pass is for: that the car is still there, and
 * that the dealer sends its itemized out-the-door price in writing. It never agrees a price and
 * never names the buyer or gives their number: the price comes in writing, to the email thread the
 * dealer already has from Ambaron.
 */
export function dealerCallWords(input: {
  car: CallCar;
  vin: string;
  stockNumber: string | null;
  zip: string;
  /** DESK_LINK is on, so Ambaron's email carries the Desk link. */
  deskLink: boolean;
}): Pick<CallBrief, "purpose" | "mayShare" | "questions"> {
  const car = carWords(input.car);
  const stock = input.stockNumber ? `, stock number ${input.stockNumber}` : "";
  return {
    purpose: `I'm calling about ${car} you have listed${stock}. The buyer is ready to buy and is comparing written quotes from a few dealers.`,
    mayShare: [
      `The car is ${car}, VIN ${input.vin}${stock}.`,
      `The buyer would register the car in ZIP code ${input.zip}.`,
      "The buyer is ready to buy.",
      input.deskLink
        ? "Ambaron emailed your sales team about this car. That email has a link where you can type your price."
        : "Ambaron emailed your sales team about this car.",
      "Ambaron can't agree a price on the phone or give out the buyer's name or number.",
    ],
    questions: [
      "Is the car still for sale?",
      input.deskLink
        ? "Could you send your itemized out-the-door price in writing, by replying to Ambaron's email or through the link in it?"
        : "Could you send your itemized out-the-door price in writing, by replying to Ambaron's email?",
    ],
  };
}

/** The question that shows a customer a call before it is placed, and asks for their YES. */
export function callQuestion(input: {
  business: string;
  phone: string;
  purpose: string;
  shares: string[];
}): string {
  return [
    `I can call ${input.business} at ${input.phone} for you. I'll say I'm an AI calling for you and that the call is transcribed.`,
    `What I'll ask: ${input.purpose}`,
    `What I'll share: ${input.shares.join(" ")}`,
    "Reply YES to place the call, or NO.",
  ].join("\n\n");
}

/** What a customer is told of a call to a dealer once it has ended, from its outcome alone. */
export const DEALER_CALL_NEWS = {
  confirmedWriting: (dealer: string) =>
    `I called ${dealer}. They said the car is still for sale and they'll send their price in writing. I'll tell you when it comes.`,
  confirmedNoWriting: (dealer: string) =>
    `I called ${dealer}. They said the car is still for sale, but they didn't agree to send a price in writing.`,
  sold: (dealer: string) => `I called ${dealer}. They said the car is no longer for sale.`,
  unreached: (dealer: string) =>
    `I called ${dealer} but didn't reach anyone. Email to them goes on as before.`,
  refused: (dealer: string) =>
    `I called ${dealer}. They don't take calls from an AI assistant, so I won't call them again. Email to them goes on as before.`,
  failed: (dealer: string) =>
    `I couldn't place the call to ${dealer}. Email to them goes on as before.`,
} as const;
