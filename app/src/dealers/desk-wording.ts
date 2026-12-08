// Every fixed sentence of the Desk link (docs/desk.md): the line in code's emails to a dealer, the
// page a dealership types its quote on, its refusals, its review and its answers. A dealership
// reads all of it; the buyer reads none of it but the placeholder on the approval page. Plain US
// English in the register of the first email Cameron approved on 2026-11-29: short, an AI
// assistant writing for a buyer, nothing promised about the buyer, the price or a sale.
//
// The register is American, from US form guides read on 2026-12-08: a value is "entered" in a field
// (Microsoft's Writing Style Guide, which also avoids "there is" openers); an error says what to do
// and never "invalid", and the summary above the form names the outcome and ends in a colon
// (Shopify Polaris's error messages, "To save this product, make 2 changes:"); no "please",
// "sorry" or "invalid" in an error (the CMS Design System); the step before sending is "Review"
// and its control "Edit" (VA.gov's review template); line items "don't add up to the total"
// (QuickBooks). GOV.UK's patterns ("Check your answers", "Change", "There is a problem") are not
// used: the product is American. The form speaks as "we" after naming Ambaron once.

import { DEALER_DESK_MARKER } from "./reply-wording.js";

/**
 * The line code's first email and follow-ups carry, before the opt-out line, only while the Desk
 * link is on. The marker is replaced by the thread's own link at send time (dealerEmailFor).
 */
export const DESK_EMAIL_LINE = `If it's easier, you can enter your itemized out-the-door price in this form instead of replying: ${DEALER_DESK_MARKER}`;

/** The browser tab's title of every Desk page, and its prefix after a refusal. */
export const DESK_TITLE = "Submit an out-the-door quote";
export const DESK_ERROR_TITLE_PREFIX = "Error: ";

/** The form page. {dealership} is the dealership's name and {zip} the buyer's ZIP, both from rows. */
export const DESK_FORM = {
  heading: "Submit your quote",
  /** With no ZIP stored, the buyer's ZIP code is named without its digits. */
  lead: (dealership: string, zip: string | null) =>
    zip
      ? `${dealership}, a buyer has asked Ambaron for your itemized out-the-door price on this vehicle, for registration in ZIP code ${zip}. Enter each line as it would appear on your written quote.`
      : `${dealership}, a buyer has asked Ambaron for your itemized out-the-door price on this vehicle, registered in the buyer's ZIP code. Enter each line as it would appear on your written quote.`,
  carLabel: "Vehicle",
  vinLabel: "VIN",
  stockLabel: "Stock number",
  zipLabel: "Registration ZIP",
  carHint: "Make sure this is the vehicle you're quoting. If it isn't, reply to the email instead.",
  sections: {
    price: "Price",
    fees: "Dealer fees",
    addOns: "Add-ons",
    credits: "Discounts and rebates",
    government: "Taxes and government fees",
    total: "Total",
    car: "Vehicle",
  },
  price: "Vehicle price",
  priceHint: "The vehicle's selling price before fees, add-ons, discounts, and taxes.",
  feesHint: "For example, a doc fee or dealer fee. Leave any unused rows blank.",
  addOnsHint:
    "Products or packages included in the price you're quoting. Leave any unused rows blank.",
  creditsHint:
    "Enter each amount without a minus sign. We'll subtract it from the total. Leave any unused rows blank.",
  rowLabel: "Description",
  rowAmount: "Amount",
  /** What opens a group's further rows, which stay folded away until they are wanted. */
  more: {
    fee: "More dealer fees",
    addon: "More add-ons",
    credit: "More discounts and rebates",
  },
  tax: "Sales tax",
  taxHint: "Enter 0 if none.",
  govFees: "Government and registration fees",
  govFeesHint: "Title, registration, and plate fees. Enter 0 if none.",
  total: "Total out-the-door price",
  totalHint: "The full amount the buyer would pay.",
  vinHint: "The VIN of the vehicle you're quoting.",
  stockHint: "Optional.",
  continue: "Review quote",
  privacy:
    "We share your quote with the buyer. Have additional notes or conditions? Reply directly to the email.",
} as const;

/** The review page, shown before anything is stored. */
export const DESK_REVIEW = {
  heading: "Review your quote",
  lead: "This is what the buyer will see. Nothing is sent until you select Submit quote.",
  /** The review whose lines do not add up shows no Submit button, so its lead names none. */
  leadMismatch:
    "This is what the buyer would see. You can submit your quote once the line items and total match.",
  linesTotal: "Sum of line items",
  statedTotal: "Total you entered",
  addsUp: "Your line items add up to the total you entered.",
  doesNotAddUp: (difference: string) =>
    `Your line items and total differ by ${difference}. Edit a line item or the total, then review your quote again.`,
  change: "Edit quote",
  send: "Submit quote",
} as const;

/** The answer once a quote is stored. */
export const DESK_SENT = {
  heading: "Quote submitted",
  lines: [
    "Thank you. We've received your quote and will share it with the buyer.",
    "If anything changes, you can come back to this link and submit an updated quote. The buyer always sees your most recent one. This link works until the buyer's request closes.",
  ],
} as const;

/** One answer for every link that cannot take a quote: closed, unknown, mistyped or ended. */
export const DESK_CLOSED = {
  title: "This link doesn't work",
  heading: "This link doesn't work",
  lines: [
    "This quote request has closed, or the link is incomplete. To send a quote, reply to the email the link came in.",
  ],
} as const;

/** The answer past the day's limit of quotes on one link. */
export const DESK_CAP = {
  title: "Daily limit reached",
  heading: "Daily limit reached",
  lines: [
    "You've reached today's quote limit for this link. You can submit a new quote tomorrow, or reply to the email with your quote.",
  ],
} as const;

/** The words of a form's refusals, at the top of the page and beside their fields. */
export const DESK_ERRORS = {
  summaryHeading: "To continue, fix the following:",
  priceMissing: "Enter the vehicle price",
  taxMissing: "Enter the sales tax, or 0 if none",
  govFeesMissing: "Enter the government and registration fees, or 0 if none",
  totalMissing: "Enter the total out-the-door price",
  amountForm: "Enter an amount in dollars, such as 1,299 or 1299.00",
  amountNegative: "Enter the amount without a minus sign",
  amountZero: "Enter an amount greater than 0, or leave the row blank",
  labelLong: "Use 60 characters or fewer",
  labelMissing: {
    fee: "Enter a description for the dealer fee",
    addon: "Enter a description for the add-on",
    credit: "Enter a description for the discount or rebate",
  },
  rowAmountMissing: {
    fee: "Enter an amount for the dealer fee",
    addon: "Enter an amount for the add-on",
    credit: "Enter an amount for the discount or rebate",
  },
  vinMissing: "Enter the VIN of the vehicle you're quoting",
  vinOther:
    "This VIN doesn't match the vehicle the buyer asked about. Quote that vehicle, or reply to the email instead.",
  stockForm: "Use only letters, numbers, and dashes in the stock number",
} as const;

/**
 * The names of the lines code writes into the Desk row's words (deskText) and stores as the
 * quote's labels where the dealership typed none of its own.
 */
export const DESK_LINE_NAMES = {
  heading: "Out-the-door quote submitted through Ambaron's quote form",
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
