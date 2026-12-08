// The fixed words of the news a dealer's run sends the buyer (docs/dealers.md, "A dealer's run").
// Pure functions: every fact in them is a stored row's, named by code and cleaned as a card's
// names are (cleanLabel). No word of a model's is in any of them: a run chooses a kind, and for a
// question only the buyer can answer a topic from a closed list.
//
// A second sentence that says Ambaron did something ("I asked them to send their price in writing", "I've
// asked once more") is said only when the matching reply to the dealer was recorded as sent: its
// action's status, read when the text is written.
//
// News of a dealer's text and of a call to a dealer (docs/dealers.md, "News of a dealer's text or
// call") is worded here too, so that the news desk writes it from stored rows and imports nothing
// of src/reaching/ or src/voice/.

import { cleanLabel } from "../core/clean.js";
import type { DealerNewsKind, DealerNewsTopic } from "../db/schema/pass.js";

/** The most pieces of news one text carries; more wait for the next. */
export const NEWS_PER_TEXT = 5;

/** The topics of a question only the buyer can answer, each in code's words. */
export const NEWS_TOPICS = [
  "payment",
  "trade_in",
  "contact",
  "visit",
  "deposit",
  "car_choice",
  "program",
  "other",
] as const satisfies readonly DealerNewsTopic[];

/** What a piece of news names, all of it from stored rows. */
export interface NewsFacts {
  kind: DealerNewsKind;
  /** For needs_buyer: what the question is about. */
  topic?: DealerNewsTopic | null | undefined;
  /** The dealer, as the thread's dealer or its stored car names it. */
  dealer: string;
  /** The car, as carName writes it from the stored listing; null once its row has gone. */
  car: string | null;
  /** The stored listing's own page address, for asked_to_talk; null when it has none. */
  pageUrl: string | null;
  /** For asked_to_talk: whether the dealer asked to text rather than to talk by phone. */
  byText?: boolean | undefined;
  /** Whether the reply to the dealer that matches this news was recorded as sent. */
  replySent: boolean;
  /** For quote_arrived: piece 8's one-quote card of the quote this news is bound to. */
  quoteCard?: string | undefined;
  /**
   * For quote_arrived: the one line that offers the move the stored quotes support (offerLine in
   * src/dealers/negotiation-wording.ts), when there is one.
   */
  offer?: string | undefined;
  /** For second_wave: the numbers its sentence states, from the plan's rows and the setting. */
  secondWave?: SecondWaveNumbers | undefined;
  /**
   * For reply_question: the whole question that shows the buyer a drafted reply, written by
   * askQuestionText (src/dealers/negotiation-wording.ts) from the stored email. Always sent alone.
   */
  question?: string | undefined;
  /**
   * For dealer_called: the call as stored (voice_calls), from which its sentence is chosen. For
   * dealer_texted, replySent says whether code's answer to the dealer's text was recorded as sent.
   */
  call?: StoredCall | undefined;
  /**
   * For dealer_called: whether the call's email thread is open when the news is worded, read by
   * the caller from the thread it already has. Only then does a call that came to nothing say
   * "I'm still working with them by email."
   */
  threadOpen?: boolean | undefined;
}

/**
 * What a call's sentence is chosen from: the stored row's status, its outcome as code read it from
 * the provider's report (CallOutcome in src/voice/engine.ts; only the fields read here), and its
 * refusal. The shape is written here so that the news desk imports nothing of src/voice/.
 */
export interface StoredCall {
  status: string;
  outcome: {
    kind: string;
    carAvailable?: boolean | null | undefined;
    writtenQuoteAgreed?: boolean | null | undefined;
  } | null;
  refusal: string | null;
  /** Whether the buyer's YES approved it (approved_at is set). */
  approved: boolean;
}

/**
 * What the second wave's news states: PASS_SECOND_WAVE_MIN_QUOTES, and how many dealers the
 * approved plan put in the first wave and in the second.
 */
export interface SecondWaveNumbers {
  minQuotes: number;
  firstCount: number;
  secondCount: number;
}

/**
 * The second wave's sentence: "Fewer than 2 of the first 5 dealers have sent a full written
 * price, so I'm now emailing the other 5, as you approved." The second group of one is "the
 * other one". A first group of one, and a minimum of one, are worded for what they are.
 */
function secondWaveSentence(numbers: SecondWaveNumbers): string {
  const { minQuotes, firstCount, secondCount } = numbers;
  const fewer =
    firstCount === 1
      ? "The first dealer hasn't sent a full written price"
      : minQuotes === 1
        ? `None of the first ${firstCount} dealers has sent a full written price`
        : `Fewer than ${minQuotes} of the first ${firstCount} dealers have sent a full written price`;
  const others = secondCount === 1 ? "the other one" : `the other ${secondCount}`;
  return `${fewer}, so I'm now emailing ${others}, as you approved.`;
}

/** The questions only the buyer can answer, one sentence each. */
const TOPIC_SENTENCES: Record<DealerNewsTopic, (dealer: string, car: string) => string> = {
  payment: (dealer, car) =>
    `${dealer} asked how you plan to pay for the ${car}. I haven't answered it for you.`,
  trade_in: (dealer, car) =>
    `${dealer} asked whether you have a trade-in for the ${car}. I haven't answered it for you.`,
  contact: (dealer, car) =>
    `${dealer} asked for your name or contact details about the ${car}. I haven't given them.`,
  visit: (dealer, car) =>
    `${dealer} asked about a visit, a test drive, or an appointment for the ${car}. I haven't answered it for you.`,
  deposit: (dealer, car) =>
    `${dealer} asked about a deposit or a hold on the ${car}. I haven't agreed to anything.`,
  car_choice: (dealer, car) =>
    `${dealer} asked about the color or options you want, or about another car than the ${car}. I haven't answered it for you.`,
  program: (dealer, car) =>
    `${dealer} asked whether you qualify for any programs, such as a military or recent-graduate offer, on the ${car}. I haven't answered it for you.`,
  other: (dealer, car) =>
    `${dealer} asked something about the ${car} that only you can answer. I haven't answered it for you.`,
};

/** The fixed sentences of the news, filled from stored rows. */
export const NEWS_SENTENCES = {
  askedToTalk: (dealer: string, car: string) =>
    `${dealer} asked to talk by phone about the ${car}.`,
  askedToText: (dealer: string, car: string) => `${dealer} asked to text about the ${car}.`,
  toldEmailOnly: "I asked them to send their price in writing.",
  callThemWithLink: (link: string) =>
    `If you'd like to call them yourself, their number is on the listing: ${link}`,
  callThem: "If you'd like to call them yourself, their number is on the listing.",
  carGone: (dealer: string, car: string) => `${dealer} says the ${car} has sold.`,
  wrongCar: (dealer: string, car: string) =>
    `${dealer} answered about a different car than the ${car}.`,
  askedAgainAboutYours: "I've asked them about yours again.",
  visitRequired: (dealer: string) => `${dealer} says they only give a price in person.`,
  askedAgainInWriting: "I've asked once more for it in writing.",
  quoteArrived: (dealer: string) => `${dealer} sent a written quote:`,
  quoteInAttachment: (dealer: string, car: string) =>
    `${dealer} sent a file about the ${car} that I can't open yet.`,
  askedForItInTheEmail: "I've asked them to put the price in the email itself.",
  needsBuyer: TOPIC_SENTENCES,
  toldPassedOn: "I've told them I passed the question to you.",
  secondWave: secondWaveSentence,
  /** For second_wave when no plan's rows give its numbers. */
  secondWaveNoNumbers: "I'm now emailing the second group of dealers, as you approved.",
} as const;

/** The buyer's news when a dealer texts back. Their words are not passed on: the thread keeps them. */
export const DEALER_TEXTED_NEWS = {
  /** Code's answer to the dealer, which asks for the price in writing, was recorded as sent. */
  answered: (dealer: string) =>
    `${dealer} texted back. I asked them to send their itemized price in writing, and I'll send it over when it comes in.`,
  /** No answer of code's went (the thread's cap for the day, or its send failed). */
  notAnswered: (dealer: string) =>
    `${dealer} texted back. I'll send over their written quote when it comes in.`,
} as const;

/** Said after a call that came to nothing, only while the call's email thread is open. */
export const STILL_BY_EMAIL = " I'm still working with them by email.";

const still = (open: boolean) => (open ? STILL_BY_EMAIL : "");

/**
 * The buyer's news of a call to a dealer, by what the call's stored row says. `stillByEmail` is
 * true only while the call's email thread is open when the news is worded.
 */
export const DEALER_CALL_NEWS = {
  confirmedWriting: (dealer: string) =>
    `I called ${dealer}. They confirmed the car is still available and agreed to send a written quote. I'll send it over when it comes in.`,
  confirmedNoWriting: (dealer: string) =>
    `I called ${dealer}. They confirmed the car is still available, but they didn't agree to send a written quote.`,
  /** They answered and said nothing of the car (carAvailable null). */
  answeredWriting: (dealer: string) =>
    `I spoke with ${dealer}. They agreed to send a written quote, and I'll send it over when it comes in.`,
  answeredNoWriting: (dealer: string) =>
    `I spoke with ${dealer}, but they didn't agree to send a written quote.`,
  sold: (dealer: string) => `I called ${dealer}. They said the car is no longer available.`,
  unreached: (dealer: string, stillByEmail: boolean) =>
    `I called ${dealer} but couldn't reach anyone.${still(stillByEmail)}`,
  refused: (dealer: string, stillByEmail: boolean) =>
    `I called ${dealer}, but they don't take calls from AI assistants, so I won't call them again.${still(stillByEmail)}`,
  askedNotToCall: (dealer: string) => `${dealer} asked me not to call again, so I won't.`,
  wrongNumber: (dealer: string, stillByEmail: boolean) =>
    `The number listed for ${dealer} turned out to be wrong, so I won't call it again.${still(stillByEmail)}`,
  /** The call was never placed: refused before it was dialed, or by the provider. */
  failed: (dealer: string, stillByEmail: boolean) =>
    `I wasn't able to place the call to ${dealer}.${still(stillByEmail)}`,
  /** The call was placed, or may have been, and nothing could be read from it. */
  noResult: (dealer: string, stillByEmail: boolean) =>
    `My call to ${dealer} didn't get me an answer.${still(stillByEmail)}`,
} as const;

/**
 * The sentence of a call's news, from its stored row alone, or undefined when it has none to tell:
 * a call the buyer never approved, whose end they were already told of in the answer to their
 * text (refused when it was offered or at their YES, or withdrawn by their NO or a lapsed ask). A
 * call approved and then never placed (refused at its claim, or by the provider) is said not to
 * have been placed; one that ended with no reading is said to have given no answer, never that it
 * was not placed.
 */
export function dealerCallSentence(
  dealer: string,
  call: StoredCall,
  stillByEmail: boolean,
): string | undefined {
  if (!call.approved) {
    return undefined;
  }
  if (call.status === "refused") {
    return DEALER_CALL_NEWS.failed(dealer, stillByEmail);
  }
  const outcome = call.outcome;
  if (!outcome) {
    return undefined;
  }
  switch (outcome.kind) {
    case "confirmed":
      if (outcome.carAvailable === false) {
        return DEALER_CALL_NEWS.sold(dealer);
      }
      if (outcome.carAvailable === true) {
        return outcome.writtenQuoteAgreed === true
          ? DEALER_CALL_NEWS.confirmedWriting(dealer)
          : DEALER_CALL_NEWS.confirmedNoWriting(dealer);
      }
      return outcome.writtenQuoteAgreed === true
        ? DEALER_CALL_NEWS.answeredWriting(dealer)
        : DEALER_CALL_NEWS.answeredNoWriting(dealer);
    case "no_answer":
    case "voicemail":
    case "busy":
    case "closed":
      return DEALER_CALL_NEWS.unreached(dealer, stillByEmail);
    case "refused_ai":
      return DEALER_CALL_NEWS.refused(dealer, stillByEmail);
    case "asked_not_to_call":
      return DEALER_CALL_NEWS.askedNotToCall(dealer);
    case "wrong_number":
      return DEALER_CALL_NEWS.wrongNumber(dealer, stillByEmail);
    case "failed":
      return call.status === "failed"
        ? DEALER_CALL_NEWS.failed(dealer, stillByEmail)
        : DEALER_CALL_NEWS.noResult(dealer, stillByEmail);
    default:
      return DEALER_CALL_NEWS.noResult(dealer, stillByEmail);
  }
}

/** What the car is called when its stored row has gone. */
const THE_CAR = "car you asked about";
/** What the dealer is called when no stored row names it. */
const THE_DEALER = "The dealer";

/** One piece of news, in code's words. */
export function newsText(facts: NewsFacts): string {
  const dealer = cleanLabel(facts.dealer, 80) || THE_DEALER;
  const car = (facts.car === null ? "" : cleanLabel(facts.car, 120)) || THE_CAR;
  const ifSent = (sentence: string) => (facts.replySent ? [sentence] : []);
  switch (facts.kind) {
    case "asked_to_talk":
      return [
        facts.byText
          ? NEWS_SENTENCES.askedToText(dealer, car)
          : NEWS_SENTENCES.askedToTalk(dealer, car),
        ...ifSent(NEWS_SENTENCES.toldEmailOnly),
        facts.pageUrl ? NEWS_SENTENCES.callThemWithLink(facts.pageUrl) : NEWS_SENTENCES.callThem,
      ].join(" ");
    case "car_gone":
      return NEWS_SENTENCES.carGone(dealer, car);
    case "wrong_car":
      return [
        NEWS_SENTENCES.wrongCar(dealer, car),
        ...ifSent(NEWS_SENTENCES.askedAgainAboutYours),
      ].join(" ");
    case "visit_required":
      return [
        NEWS_SENTENCES.visitRequired(dealer),
        ...ifSent(NEWS_SENTENCES.askedAgainInWriting),
      ].join(" ");
    case "quote_arrived":
      return [
        [NEWS_SENTENCES.quoteArrived(dealer), facts.quoteCard ?? ""].join("\n").trim(),
        ...(facts.offer ? [facts.offer] : []),
      ].join("\n\n");
    case "quote_in_attachment":
      return [
        NEWS_SENTENCES.quoteInAttachment(dealer, car),
        ...ifSent(NEWS_SENTENCES.askedForItInTheEmail),
      ].join(" ");
    case "needs_buyer":
      return [
        NEWS_SENTENCES.needsBuyer[facts.topic ?? "other"](dealer, car),
        ...ifSent(NEWS_SENTENCES.toldPassedOn),
      ].join(" ");
    case "second_wave":
      return facts.secondWave
        ? NEWS_SENTENCES.secondWave(facts.secondWave)
        : NEWS_SENTENCES.secondWaveNoNumbers;
    case "reply_question":
      return facts.question ?? "";
    case "dealer_texted":
      return facts.replySent
        ? DEALER_TEXTED_NEWS.answered(dealer)
        : DEALER_TEXTED_NEWS.notAnswered(dealer);
    case "dealer_called":
      return (
        (facts.call && dealerCallSentence(dealer, facts.call, facts.threadOpen === true)) ?? ""
      );
  }
}

/** Several pieces of news in one text, oldest first, a blank line between: at most NEWS_PER_TEXT. */
export function newsTexts(items: readonly NewsFacts[]): string {
  return items
    .slice(0, NEWS_PER_TEXT)
    .map((item) => newsText(item))
    .join("\n\n");
}
