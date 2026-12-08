// The email to a customer, written from stored rows at the moment it is sent (docs/alerts.md,
// "Alerts by email"). Pure: the outbox reads the rows, makes the links and hands them here, and
// nothing of a link or a card is stored.
//
// Each email has a text part and an HTML part that say the same. Up to five cards, each one whole
// without its picture: the car's name, then price, miles and distance on one line, then the dealer
// and town, then the out-the-door or tax line, then one "View listing" link. A picture is the
// listing's photo hotlinked from the dealer's own host, only when the desk chose one and its
// address ends as a picture does (isSendablePicture), with the car's name as its alt text; the
// email never carries a picture's bytes. The HTML uses tables and inline styles only, which every
// mail program draws, and stays far under 100 KB, past which Gmail clips a message.
//
// Every fixed word here is listed for the owner to read (output/wording/step-1-C2.md).

import { PLAN_NAMES } from "../billing/plan-names.js";
import { isSendablePicture } from "../channels/pictures.js";
import { carName, distanceWords, priceAndMilesLine } from "../listings/wording.js";
// Step 4: owner alerts.
import type { MailVehiclePart } from "../owner-alerts/mail.js";
import type { VehicleMailKind } from "../owner-alerts/payload.js";
import { escapeHtml } from "../site/html.js";

/** The kinds of email to a customer. */
export type MailKind =
  | "alert"
  | "first"
  | "paused"
  | "credit_reminder"
  // Step 4: owner alerts: the emails about a saved vehicle (docs/owner-alerts.md).
  | VehicleMailKind
  // Step 4: the repair job (docs/repair-job.md).
  | "repair_job";

/** One car's facts, as its stored row holds them. */
export interface MailCarFacts {
  year: number;
  make: string;
  model: string;
  trim: string | null;
  price: number | null;
  miles: number | null;
  distanceMiles: number | null;
  dealerName: string | null;
  dealerCity: string | null;
  dealerState: string | null;
  photoUrl: string | null;
}

/** One card: the car, its link through /go/, and its estimate's lines, worked out at send time. */
export interface MailCard {
  car: MailCarFacts;
  link: string;
  estimateLines: readonly string[];
}

export interface MailInput {
  kind: MailKind;
  /** The lead-in: the alert run's own words, or code's fixed words. */
  lead: string;
  /** The search's words, "used Honda CR-V", or none for an email about no search. */
  searchWords?: string | undefined;
  cards: readonly MailCard[];
  /** The resume link, for the paused email. */
  resumeLink?: string | undefined;
  /** The account page, on the site's own address. */
  accountLink: string;
  /** The stop link, also the List-Unsubscribe header's address. */
  stopLink: string;
  /** ALERT_MAIL_POSTAL_ADDRESS: the sender's postal address, in every email's footer. */
  postalAddress: string;
  // Step 4: owner alerts.
  /** For an email about a saved vehicle: its lines, buttons and footer words. */
  vehicle?: MailVehiclePart | undefined;
  /** Step 4: a repair job's page, the button under a repair job's email. */
  jobLink?: string | undefined;
  /** Step 4: a repair job's email's subject, which names what changed (repairJobMailSubject). */
  subject?: string | undefined;
}

export interface WrittenMail {
  subject: string;
  text: string;
  html: string;
}

/** The fixed words of the emails. */
export const MAIL_WORDS = {
  firstLead: "Your search is saved. These match now.",
  firstNoneLead:
    "Your search is saved. Nothing matches it yet, so Ambaron will email you when a car does.",
  resumeButton: "Resume search",
  /** The reminder's button to the account page: the Plan view's own button's words. */
  startButton: `Start 90 days of ${PLAN_NAMES.plans.owner_small}`,
  viewListing: "View listing",
  searchLine: "Your search",
  whySearch: "You're getting this email because you saved a car search on Ambaron.",
  whyAccount: "You're getting this email because you have an Ambaron account.",
  stopSearch: "Stop these emails",
  stopAll: "Stop email from Ambaron",
  account: "Your account",
  // Step 4: a repair job's email (docs/repair-job.md).
  repairJobSubject: "Your repair quote request",
  repairJobButton: "See your quote request",
} as const;

/** The subject of each kind. Subjects are plain ASCII, as the mail provider takes them. */
export function mailSubject(kind: MailKind, cars: number): string {
  switch (kind) {
    case "alert":
      return cars === 1 ? "A new match for your car search" : "New matches for your car search";
    case "first":
      return "Your car search is saved";
    case "paused":
      return "Your car search is paused";
    case "credit_reminder":
      return asciiOnly(`Start your 90 days of ${PLAN_NAMES.plans.owner_small}`);
    // Step 4: owner alerts.
    case "vehicle_recall":
      return "A safety recall for your vehicle's model";
    case "vehicle_renewal":
      return "A renewal date for your vehicle is coming up";
    case "vehicle_value":
      return "The typical asking price for your vehicle's model has changed";
    // Step 4: the repair job.
    case "repair_job":
      return MAIL_WORDS.repairJobSubject;
  }
}

// Step 4: owner alerts. The footer's words: a vehicle email's own, else a search's or the account's.
function footerWords(input: MailInput): { why: string; stop: string } {
  if (input.vehicle) {
    return { why: input.vehicle.why, stop: input.vehicle.stop };
  }
  return input.searchWords !== undefined
    ? { why: MAIL_WORDS.whySearch, stop: MAIL_WORDS.stopSearch }
    : { why: MAIL_WORDS.whyAccount, stop: MAIL_WORDS.stopAll };
}

/** The paused email's lead-in, for MAIL_IDLE_PAUSE_DAYS: "4 weeks" or "30 days". */
export function pausedLead(days: number): string {
  const span = days % 7 === 0 ? `${days / 7} ${days === 7 ? "week" : "weeks"}` : `${days} days`;
  return `Your search is paused because you haven't opened a car from its emails or visited your account in ${span}. Resume it anytime.`;
}

/**
 * The reminder's lead-in (docs/alerts.md, "Alerts by email"). The account page's address is the
 * button under it, and the line after it in the text part.
 */
export function creditReminderLead(lapsesAt: Date): string {
  const day = new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(lapsesAt);
  return `You can start your 90 days of ${PLAN_NAMES.plans.owner_small} anytime until ${day}, on your account page.`;
}

function asciiOnly(value: string): string {
  return value
    .replace(/[^ -~]/g, "")
    .replace(/ +/g, " ")
    .trim();
}

/** "Example Mazda, Miami, FL", or as much of it as is stored. */
function dealerLine(car: MailCarFacts): string | null {
  const town = [car.dealerCity, car.dealerState].filter(Boolean).join(", ");
  const parts = [car.dealerName, town].filter((part) => part !== null && part !== "");
  return parts.length > 0 ? parts.join(", ") : null;
}

/** The card's lines under the name, in order: price, miles and distance; dealer; estimate. */
function cardLines(card: MailCard): string[] {
  const { car } = card;
  const first = [
    priceAndMilesLine(car),
    car.distanceMiles === null ? null : distanceWords(car.distanceMiles),
  ].filter((part): part is string => part !== null);
  return [first.join(" · "), dealerLine(card.car) ?? "", ...card.estimateLines].filter(
    (line) => line !== "",
  );
}

/** A photo that may be shown: the desk's choice, when its address ends as a picture does. */
function shownPhoto(car: MailCarFacts): string | null {
  return car.photoUrl !== null && isSendablePicture(car.photoUrl) ? car.photoUrl : null;
}

function textOf(input: MailInput): string {
  const blocks: string[] = [input.lead];
  if (input.searchWords) {
    blocks.push(`${MAIL_WORDS.searchLine}: ${input.searchWords}`);
  }
  for (const card of input.cards) {
    blocks.push(
      [carName(card.car), ...cardLines(card), `${MAIL_WORDS.viewListing}: ${card.link}`].join("\n"),
    );
  }
  if (input.resumeLink) {
    blocks.push(`${MAIL_WORDS.resumeButton}: ${input.resumeLink}`);
  }
  if (input.kind === "credit_reminder") {
    blocks.push(`${MAIL_WORDS.startButton}: ${input.accountLink}`);
  }
  // Step 4: owner alerts.
  if (input.vehicle) {
    blocks.push(...input.vehicle.lines);
    blocks.push(input.vehicle.buttons.map((one) => `${one.words}: ${one.href}`).join("\n"));
  }
  // Step 4: the repair job.
  if (input.kind === "repair_job" && input.jobLink) {
    blocks.push(`${MAIL_WORDS.repairJobButton}: ${input.jobLink}`);
  }
  const { why, stop } = footerWords(input);
  blocks.push(
    [
      "--",
      why,
      `${stop}: ${input.stopLink}`,
      `${MAIL_WORDS.account}: ${input.accountLink}`,
      `Ambaron, ${input.postalAddress}`,
    ].join("\n"),
  );
  return `${blocks.join("\n\n")}\n`;
}

// The look: the site's colours and a system font stack, since a mail program loads no web font.
const INK = "#1b1a17";
const SOFT = "#5c5850";
const LINE = "#e7e2d8";
const PAPER = "#fbf8f2";
const ACCENT = "#1b1a17";
const FONT =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";

function para(text: string, style: string): string {
  return `<p style="margin:0 0 16px;${style}">${escapeHtml(text).replaceAll("\n", "<br>")}</p>`;
}

function button(href: string, words: string): string {
  return `<a href="${escapeHtml(href)}" style="display:inline-block;background:${ACCENT};color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;line-height:20px;padding:10px 18px;border-radius:999px">${escapeHtml(words)}</a>`;
}

function cardHtml(card: MailCard): string {
  const name = carName(card.car);
  const photo = shownPhoto(card.car);
  const picture = photo
    ? `<tr><td style="padding:0"><a href="${escapeHtml(card.link)}"><img src="${escapeHtml(photo)}" alt="${escapeHtml(name)}" width="574" style="display:block;width:100%;max-width:574px;height:auto;border:0;border-radius:12px 12px 0 0;background:${LINE}"></a></td></tr>`
    : "";
  const lines = cardLines(card)
    .map(
      (line, at) =>
        `<p style="margin:0 0 4px;font-size:15px;line-height:22px;color:${at === 0 ? INK : SOFT}${at === 0 ? ";font-weight:600" : ""}">${escapeHtml(line)}</p>`,
    )
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${LINE};border-radius:12px;background:#ffffff;margin:0 0 16px;border-collapse:separate">
${picture}<tr><td style="padding:16px 20px 18px">
<p style="margin:0 0 6px;font-size:17px;line-height:24px;font-weight:700;color:${INK}">${escapeHtml(name)}</p>
${lines}
<p style="margin:12px 0 0">${button(card.link, MAIL_WORDS.viewListing)}</p>
</td></tr></table>`;
}

function htmlOf(input: MailInput, subject: string): string {
  const { why, stop } = footerWords(input);
  // Step 4: owner alerts: a vehicle email's lines, then its buttons side by side.
  const vehicle = input.vehicle
    ? `${input.vehicle.lines.map((line) => para(line, `font-size:15px;line-height:22px;color:${SOFT}`)).join("")}<p style="margin:0 0 20px">${input.vehicle.buttons.map((one) => button(one.href, one.words)).join("&nbsp; ")}</p>`
    : "";
  const search = input.searchWords
    ? para(
        `${MAIL_WORDS.searchLine}: ${input.searchWords}`,
        `font-size:14px;line-height:20px;color:${SOFT}`,
      )
    : "";
  const resume = input.resumeLink
    ? `<p style="margin:0 0 20px">${button(input.resumeLink, MAIL_WORDS.resumeButton)}</p>`
    : input.kind === "credit_reminder"
      ? `<p style="margin:0 0 20px">${button(input.accountLink, MAIL_WORDS.startButton)}</p>`
      : input.kind === "repair_job" && input.jobLink
        ? `<p style="margin:0 0 20px">${button(input.jobLink, MAIL_WORDS.repairJobButton)}</p>`
        : "";
  const small = `font-size:12px;line-height:18px;color:${SOFT}`;
  const link = (href: string, words: string) =>
    `<a href="${escapeHtml(href)}" style="color:${SOFT};text-decoration:underline">${escapeHtml(words)}</a>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:${PAPER}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${PAPER}"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:576px;font-family:${FONT};color:${INK}">
<tr><td style="padding:0 8px 20px;font-size:18px;line-height:24px;font-weight:700;color:${INK}">Ambaron</td></tr>
<tr><td style="padding:0 8px">
${para(input.lead, `font-size:17px;line-height:26px;color:${INK}`)}${search}${resume}${vehicle}
${input.cards.map(cardHtml).join("\n")}
</td></tr>
<tr><td style="padding:12px 8px 0;border-top:1px solid ${LINE}">
<p style="margin:12px 0 6px;${small}">${escapeHtml(why)}</p>
<p style="margin:0 0 6px;${small}">${link(input.stopLink, stop)} &middot; ${link(input.accountLink, MAIL_WORDS.account)}</p>
<p style="margin:0;${small}">Ambaron, ${escapeHtml(input.postalAddress)}</p>
</td></tr>
</table>
</td></tr></table>
</body></html>
`;
}

/** The whole email: its subject, its text part and its HTML part. */
export function writeMail(input: MailInput): WrittenMail {
  const subject =
    input.kind === "repair_job" && input.subject
      ? asciiOnly(input.subject)
      : mailSubject(input.kind, input.cards.length);
  return { subject, text: textOf(input), html: htmlOf(input, subject) };
}
