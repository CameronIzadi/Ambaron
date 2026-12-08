// Every sentence a customer reads about a repair job (docs/repair-job.md): the offer, the job's
// page, its form answers and its emails. Code's fixed words only, filled from stored rows; no model
// writes any of them. Listed for Cameron in the wording list of step 4's repair job.

import type { RepairJobMailEvent } from "../actions/payloads.js";
import type { RepairJobOutcomeKind } from "../db/schema/repair.js";
import { dollars } from "./facts.js";

/** The product's name as a visitor reads it, in one place. */
export const REPAIR_JOB_NAME = "quote request";

/** The offer, at /check/r/:id/quotes and /repair-jobs/offer/:checkId. */
export const OFFER_WORDS = {
  title: "Get other quotes for this repair",
  lead: "Ambaron calls shops near you, asks each one to quote the same job, and puts every quote side by side.",
  priceLine: (price: number) => `${dollars(price)} one-time fee.`,
  guarantee: (price: number, total: number) =>
    `If no shop quotes less than your estimate's ${dollars(total)}, you get the ${dollars(price)} back, in full and automatically.`,
  jobHeading: "The job",
  estimateLine: (total: number) => `Your estimate: ${dollars(total)}`,
  zipLabel: "Your ZIP code",
  zipHint: "We'll call shops near it.",
  mileageLabel: "Mileage (optional)",
  pay: (price: number) => `Pay ${dollars(price)} and start`,
  signedOut: "Sign in or create a free account to start. Then come back to this page.",
  signUp: "Create a free account",
  signIn: "Sign in",
  noTotal:
    "This estimate's total couldn't be read, so there's nothing for a quote to beat. Try a clearer photo of the page.",
  noTotalTitle: "We can't start a quote request for this estimate",
  tooLong:
    "This estimate lists more work than we can read to a shop on one call, so we can't start a quote request for it.",
  zipRefused: "Enter a five-digit US ZIP code.",
  mileageRefused: "Enter the mileage as a whole number, or leave it blank.",
  checkoutFailed:
    "Payment couldn't be started just now. Nothing was charged. Try again in a minute.",
  shared:
    "We tell shops your vehicle, the work on your estimate, and the mileage if you entered it. Never your name, phone number, or email.",
} as const;

/** The job's page, at /repair-jobs/:id. */
export const JOB_WORDS = {
  title: "Your repair quote request",
  estimate: (total: number) => `Your estimate: ${dollars(total)}`,
  paidLine: (price: number) => `Paid ${dollars(price)}.`,
  waitingPayment:
    "Your payment hasn't come through yet. If you've paid, this page updates within a minute.",
  payAgain: (price: number) => `Pay ${dollars(price)}`,
  findingShops: "Paid. We're finding shops near you.",
  approveHeading: "Approve the calls",
  approveLead:
    "We'll call each shop below, say we're an AI assistant calling for a customer, and ask for a quote on this job.",
  approveButton: "Call these shops",
  cancelButton: "Cancel and get a refund",
  cancelLine: "You can cancel for a full refund until you approve the calls.",
  calling: "Calling shops. You'll get an email when the quotes are in.",
  quotesHeading: "What the shops said",
  guaranteeOpen: (total: number, endsBy: string) =>
    `If no shop quotes less than ${dollars(total)} by ${endsBy}, your payment is refunded in full.`,
  savingFound: (shop: string, amount: number, saving: number) =>
    `${shop} quoted ${dollars(amount)}, ${dollars(saving)} less than your estimate.`,
  noSaving: (price: number) =>
    `No shop quoted less than your estimate, so your ${dollars(price)} is refunded in full.`,
  cancelled: (price: number) => `Canceled. Your ${dollars(price)} is refunded in full.`,
  notStarted: (price: number) =>
    `We couldn't find shops to call for this job, so your ${dollars(price)} is refunded in full.`,
  refundedAtProvider: "This quote request was refunded, so it has ended.",
  disputed: "This payment was disputed with your bank, so the quote request has stopped.",
  expired: "This checkout expired before it was paid. Nothing was charged.",
  refundOnItsWay: "Your refund is on its way. Card refunds usually show in 5 to 10 business days.",
  refundDone: "Your refund has gone through.",
  refundByHand: "Your refund needs one more step on our end, so it can take a few days longer.",
  approvedAnswer: "The calls are approved.",
  approveFailed: "The calls couldn't be started just now. Try again in a minute.",
  notYours: "This repair quote request isn't on your account.",
  accountLink: "Your account",
  deleteRefused:
    "We can't delete this account yet because a quote request on it is still running or being refunded. Nothing was deleted.",
  payHeading: "Pay for your repair quote request",
  payLead: (price: number) =>
    `${dollars(price)} one-time fee. You'll check out on Stripe, then return here.`,
  payButton: "Continue to payment",
  back: "Back to your quote request",
  cancelledAnswer: "Canceled. Your refund is on its way.",
  cancelRefused:
    "This quote request can't be canceled anymore. You can cancel a quote request until you approve its calls.",
  notReady: "There's nothing to approve on this quote request right now.",
  backToCheck: "Check another estimate",
} as const;

/** What each call's outcome reads as on the job's page. */
export function outcomeWords(kind: RepairJobOutcomeKind, amountCents: number | null): string {
  switch (kind) {
    case "quoted":
      return amountCents === null ? "Answered, no price given" : `Quoted ${dollars(amountCents)}`;
    case "booked":
      return "Booked";
    case "no_answer":
      return "No answer";
    case "voicemail":
      return "Went to voicemail";
    case "busy":
      return "Line busy";
    case "wrong_number":
      return "Wrong number";
    case "closed":
      return "Closed";
    case "refused_ai":
      return "Wouldn't talk with an AI";
    case "asked_not_to_call":
      return "Asked not to be called";
    case "failed":
      return "Call didn't go through";
  }
}

/** The subject of each of a repair job's emails, plain ASCII. */
export function repairJobMailSubject(event: RepairJobMailEvent): string {
  switch (event) {
    case "paid":
      return "Your repair quote request is paid";
    case "saving_found":
      return "A shop quoted less for your repair";
    case "no_saving":
      return "No lower quote, so your repair quote request is refunded";
    case "cancelled":
      return "Your repair quote request is canceled";
    case "not_started":
      return "Your repair quote request is refunded";
    case "refunded_at_provider":
      return "Your repair quote request was refunded";
  }
}

/** The lead-in of each of a repair job's emails, from the stored job. */
export function repairJobMailLead(
  event: RepairJobMailEvent,
  job: {
    priceCents: number;
    estimateTotalCents: number;
    bestQuoteCents: number | null;
    savingCents: number | null;
  },
): string {
  const price = dollars(job.priceCents);
  switch (event) {
    case "paid":
      return "Your repair quote request is paid. We're finding shops near you. Approve the calls on its page once they're listed.";
    case "saving_found":
      return `A shop quoted ${dollars(job.bestQuoteCents ?? 0)} for your repair, ${dollars(job.savingCents ?? 0)} less than your estimate. Every quote is on your quote request's page.`;
    case "no_saving":
      return `No shop quoted less than your estimate of ${dollars(job.estimateTotalCents)}, so your ${price} is being refunded in full.`;
    case "cancelled":
      return `Your repair quote request is canceled, and your ${price} is being refunded in full.`;
    case "not_started":
      return `We couldn't find shops to call for your repair, so your ${price} is being refunded in full.`;
    case "refunded_at_provider":
      return `The ${price} for your repair quote request was refunded, so the request has ended.`;
  }
}
