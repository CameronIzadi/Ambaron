// Every sentence a business hears on one of Ambaron's calls, and every sentence a customer reads
// about one, in code's fixed words (docs/voice.md, "What a call says"). The provider's agent says
// only these, in the order RETELL_AGENT_SETUP's prompt sets out: the opening, the business's name,
// the purpose, the questions, and the closing when the business does not want the call. No price,
// no name but the customer's first one and no phone number but the callback number is in them.
//
// The opening follows the pattern of the AI calling assistants studied (docs/voice.md, "Research"):
// it names Ambaron and that it is an AI assistant at the very start, whom it calls on behalf of by
// first name only, and, once and in one short clause, that the call is recorded (Florida is a
// two-party consent state, Fla. Stat. 934.03; Retell keeps the recording and its transcript, with
// personal details left out). A call for a Buying Pass names no buyer at all. Every sentence is in
// one voice: the assistant is "I".

import { makeLabel } from "../vehicles/cars.js";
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
  return `a ${[car.year, makeLabel(car.make), car.model, car.trim].filter(Boolean).join(" ")}`;
}

/**
 * The opening, said as soon as the call is answered. With a first name, "calling on behalf of
 * Maria"; with none (every call of a Buying Pass), "on behalf of a customer" or "of a car buyer".
 */
export function callOpening(input: {
  firstName: string | null;
  forWhom: "customer" | "buyer";
}): string {
  const who = input.firstName ?? (input.forWhom === "buyer" ? "a car buyer" : "a customer");
  return `Hi, this is Ambaron, an AI assistant calling on behalf of ${who}. Just so you know, this call is recorded.`;
}

/** Said once and then the call ends, when the business does not take an AI's call or asks not to be called. */
export const CALL_CLOSING =
  "Understood. I won't call this number again. Thank you, and have a good day.";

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
    `The work is: ${input.job}${/[.!?]$/u.test(input.job) ? "" : "."}`,
  ];
  switch (input.purpose) {
    case "quote":
      return {
        purpose: `I'm calling to get a quote for ${input.job} on ${car}.`,
        mayShare,
        questions: [
          `How much would you charge for ${input.job} on ${car}, including parts and labor?`,
          "Could that price change once you've seen the car?",
        ],
      };
    case "book":
      return {
        // Step 4: the job, with the owner's preferred time when they named one (jobWithTime in
        // src/shops/wording.ts), is said once, in mayShare's "The work is:" line.
        purpose: `I'm calling to schedule service for ${car}.`,
        mayShare,
        questions: [
          "What's your earliest opening for this work?",
          "Can you schedule the car for that time?",
          "How much would it be, including parts and labor?",
        ],
      };
    case "confirm_open":
      return {
        purpose: `I'm calling to confirm that you're open and can take ${car} for ${input.job}.`,
        mayShare,
        questions: ["Are you open today?", `Can you take ${car} for ${input.job}?`],
      };
  }
}

/**
 * What a call to a dealer's sales line for a Buying Pass is for: that the car is still there, and
 * that the dealer sends its itemized out-the-door price in writing. It never agrees to a price and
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
        ? "I emailed your sales team about this car. That email has a link where you can enter your price."
        : "I emailed your sales team about this car.",
      "I can't agree to a price over the phone or share the buyer's name or number.",
    ],
    questions: [
      "Is the car still available?",
      input.deskLink
        ? "Could you send your itemized out-the-door price in writing, by replying to my email or using the link in it?"
        : "Could you send your itemized out-the-door price in writing, by replying to my email?",
    ],
  };
}

/**
 * The question that shows a customer a call before it is placed, and asks for their YES: whom it
 * calls and at what number, the questions the call will ask word for word and what it may share
 * (the brief's own, each on its line). Built from the call as stored, so the customer approves
 * what is dialed and asked.
 */
export function callQuestion(input: {
  business: string;
  phone: string;
  questions: string[];
  shares: string[];
}): string {
  return [
    `I can call ${input.business} at ${input.phone} for you. I'll say up front that I'm an AI assistant and that the call is recorded.`,
    ["What I'll ask:", ...input.questions.map((question) => `- ${question}`)].join("\n"),
    ["What I can tell them:", ...input.shares.map((share) => `- ${share}`)].join("\n"),
    "Reply YES to place the call, or NO.",
  ].join("\n\n");
}

// What a customer is told of a call to a dealer once it has ended is the news desk's, written from
// the call's stored row: DEALER_CALL_NEWS in src/dealers/news-wording.ts.
