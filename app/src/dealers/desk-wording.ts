// Every fixed sentence of the Desk link (docs/desk.md): the line in code's emails to a dealer, the
// page a dealership types its quote on, its refusals, its review and its answers. A dealership
// reads all of it; the buyer reads none of it but the placeholder on the approval page. Plain US
// English in the register of the first email Cameron approved on 2026-11-29: short, an AI
// assistant writing for a buyer, nothing promised about the buyer, the price or a sale.
//
// The register of a form's refusals follows the GOV.UK Design System's error messages (read
// 2026-12-08): say what is wrong and how to put it right, name the field, no "invalid", no
// "please", no blame.

import { DEALER_DESK_MARKER } from "./reply-wording.js";

/**
 * The line code's first email and follow-ups carry, before the opt-out line, only while the Desk
 * link is on. The marker is replaced by the thread's own link at send time (dealerEmailFor).
 */
export const DESK_EMAIL_LINE = `If it is easier, you can type your itemized out-the-door price into this form instead of replying: ${DEALER_DESK_MARKER}`;

/** The browser tab's title of every Desk page, and its prefix after a refusal (GOV.UK). */
export const DESK_TITLE = "Send an out-the-door quote";
export const DESK_ERROR_TITLE_PREFIX = "Error: ";

/** The form page. {car} is the car's name, {dealership} the dealership's name, both from rows. */
export const DESK_FORM = {
  heading: "Send your quote",
  lead: (dealership: string) =>
    `${dealership}, a buyer asked Ambaron to get your itemized out-the-door price for this car, for registration in the buyer's ZIP code. Type each line as it would be on your written quote.`,
  carLabel: "Car",
  vinLabel: "VIN",
  stockLabel: "Stock number",
  carHint: "Check this is the car you are quoting. If it is not, reply to the email instead.",
  sections: {
    price: "Price",
    fees: "Dealer fees",
    addOns: "Add-ons",
    credits: "Discounts and rebates",
    government: "Tax and government fees",
    total: "Total",
    car: "The car",
  },
  price: "Vehicle price",
  priceHint: "The selling price of the car, before fees, add-ons, discounts and tax.",
  feesHint: "For example a doc fee or a dealer fee. Leave a row empty if you do not need it.",
  addOnsHint:
    "Products or packages included in the price you are quoting. Leave a row empty if you do not need it.",
  creditsHint:
    "Type each amount without a minus sign. It is taken off the total. Leave a row empty if you do not need it.",
  rowLabel: "What it is for",
  rowAmount: "Amount",
  /** What opens a group's further rows, which stay folded away until they are wanted. */
  more: {
    fee: "More dealer fees",
    addon: "More add-ons",
    credit: "More discounts and rebates",
  },
  tax: "Sales tax",
  taxHint: "Type 0 if there is none.",
  govFees: "Government and registration fees",
  govFeesHint: "Title, registration and plate fees. Type 0 if there are none.",
  total: "Total out-the-door price",
  totalHint: "What the buyer would pay in all.",
  vinHint: "The VIN of the car you are quoting.",
  stockHint: "Optional.",
  continue: "Continue",
  privacy:
    "Ambaron passes your quote to the buyer. There is no field for a note: to say anything else, reply to the email.",
} as const;

/** The check page, shown before anything is stored. */
export const DESK_REVIEW = {
  heading: "Check your quote",
  lead: "This is what the buyer will be shown. Nothing is sent until you press Send quote.",
  linesTotal: "Lines added up",
  statedTotal: "Total you typed",
  addsUp: "The lines add up to the total you typed.",
  doesNotAddUp: (difference: string) =>
    `The lines do not add up to the total you typed. They are ${difference} apart. Change a line or the total, then check your quote again.`,
  change: "Change quote",
  send: "Send quote",
} as const;

/** The answer once a quote is stored. */
export const DESK_SENT = {
  heading: "Quote sent",
  lines: [
    "Thank you. Ambaron will tell the buyer about your quote.",
    "If anything changes, you can come back to this link and send a new quote. The newest one is the one the buyer sees. The link works until the buyer's request closes.",
  ],
} as const;

/** One answer for every link that cannot take a quote: closed, unknown, mistyped or ended. */
export const DESK_CLOSED = {
  title: "This link does not work",
  heading: "This link does not work",
  lines: [
    "This form is closed or the link is not complete. If you still want to send a quote, reply to the email it came in.",
  ],
} as const;

/** The answer past the day's limit of quotes on one link. */
export const DESK_CAP = {
  title: "Try again tomorrow",
  heading: "Try again tomorrow",
  lines: [
    "This link has taken as many quotes as it can today. You can send a new one tomorrow, or reply to the email with your quote.",
  ],
} as const;

/** The words of a form's refusals, at the top of the page and beside their fields. */
export const DESK_ERRORS = {
  summaryHeading: "There is a problem",
  priceMissing: "Enter the vehicle price",
  taxMissing: "Enter the sales tax, or 0",
  govFeesMissing: "Enter the government and registration fees, or 0",
  totalMissing: "Enter the total out-the-door price",
  amountForm: "Enter an amount in dollars, like 1,299 or 1299.00",
  amountNegative: "Enter the amount without a minus sign",
  amountZero: "Enter an amount more than 0, or leave the row empty",
  labelLong: "Enter at most 60 characters",
  labelMissing: {
    fee: "Enter what the dealer fee is for",
    addon: "Enter what the add-on is",
    credit: "Enter what the discount or rebate is",
  },
  rowAmountMissing: {
    fee: "Enter the dealer fee's amount",
    addon: "Enter the add-on's amount",
    credit: "Enter the discount or rebate's amount",
  },
  vinMissing: "Enter the VIN of the car you are quoting",
  vinOther:
    "The VIN does not match the car the buyer asked about. Quote that car, or reply to the email",
  stockForm: "Enter the stock number with letters, numbers and dashes only",
} as const;

/**
 * The names of the lines code writes into the Desk row's words (deskText) and stores as the
 * quote's labels where the dealership typed none of its own.
 */
export const DESK_LINE_NAMES = {
  heading: "Out-the-door quote typed on Ambaron's quote form",
  price: "Vehicle price",
  feeRow: "Dealer fee",
  addOnRow: "Add-on",
  creditRow: "Discount or rebate",
  tax: "Sales tax",
  governmentFees: "Government and registration fees",
  total: "Total out-the-door price",
} as const;

/** The subject of the Desk row, as the thread's emails have one. {car} from the stored listing. */
export const deskSubject = (car: string) => `Quote form: ${car}`;
