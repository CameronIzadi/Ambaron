// Every sentence a person reads of the alerts about saved vehicles (docs/owner-alerts.md): the
// emails, the texts to members, the Vehicles view's lines and the stop page. Code's fixed words,
// filled only from stored rows: a model writes none of them.
//
// What they never say, by the contract: that the owner's vehicle has a recall (a recall can cover
// only some vehicles of a model year, and no public lookup says whether one vehicle's is open); what
// a renewal costs or what is owed; and that a typical asking price is an appraisal, an offer or what
// a dealer would pay. A person reads "vehicles", never "garage" (Cameron, 2026-12-07).
//
// Every sentence is listed for the owner to read (the wording list of step 4, owner alerts).

import type { RenewalKind } from "../db/schema/ownership.js";
import { makeLabel } from "../vehicles/cars.js";

/** NHTSA's own page where a VIN is looked up for open recalls. */
export const NHTSA_RECALLS_URL = "https://www.nhtsa.gov/recalls";

/** "2019 Honda CR-V": the model year, make and model a recall or a price is about, with no trim. */
export function kindName(car: { modelYear: number; make: string; model: string }): string {
  return `${car.modelYear} ${makeLabel(car.make)} ${car.model}`;
}

/** "January 8, 2027", for a stored date (YYYY-MM-DD). */
export function dayWords(day: string): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${day}T00:00:00Z`));
}

/** "$21,400". */
export function dollars(amount: number): string {
  return `$${amount.toLocaleString("en-US")}`;
}

/** The typical price as told: rounded to the nearest $100, since it is the middle of many. */
export function roundedPrice(median: number): number {
  return Math.round(median / 100) * 100;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** One campaign as a line: "24V123000, reported March 4, 2024". */
export function campaignLine(campaign: {
  campaign: string;
  reportedOn: string | null;
  parkWarning: boolean;
}): string {
  const reported = campaign.reportedOn ? `, reported ${dayWords(campaign.reportedOn)}` : "";
  const warning = campaign.parkWarning ? ", with a do-not-drive or park-outside warning" : "";
  return `Recall ${campaign.campaign}${reported}${warning}`;
}

export const OWNER_ALERT_WORDS = {
  /** Under every recall email and text: never says the owner's vehicle is affected. */
  recallCaveat:
    "A recall can cover only some vehicles of a model year, so look up your vehicle's VIN at NHTSA's recall lookup to see whether yours is included.",
  recallWarning:
    "NHTSA marks a recall listed here with a do-not-drive or park-outside warning, so look up your VIN soon.",
  nhtsaButton: "Look up your VIN at NHTSA",
  vehiclesButton: "Your vehicles",
  renewalNextMail:
    "When you renew, add the next date on your Vehicles page and we'll remind you again.",
  whyVehicle: "You're getting this email because you saved a vehicle on Ambaron.",
  stopVehicle: "Stop vehicle emails",
} as const;

/**
 * The email's lead and the text for a vehicle's first lookup: what NHTSA lists, once. With
 * `warning` (a listed campaign carries a do-not-drive or park-outside mark) the text says so: a
 * member with vehicle emails off reads only the text, and the campaigns are then marked told.
 */
export function recallSummary(
  name: string,
  listed: number,
  warning: boolean,
): { lead: string; text: string } {
  const lead = `NHTSA, the federal safety agency, lists ${plural(listed, "safety recall", "safety recalls")} for ${name} models.`;
  const marked = !warning
    ? ""
    : listed === 1
      ? " NHTSA marks it with a do-not-drive or park-outside warning, so look up your VIN soon."
      : " NHTSA marks at least one of them with a do-not-drive or park-outside warning, so look up your VIN soon.";
  return {
    lead,
    text: `${lead}${marked} A recall can cover only some vehicles of a model year, so check your VIN with NHTSA's recall lookup. I'll let you know when a new one is listed.`,
  };
}

/** The email's lead and the text for campaigns listed since the last lookup. */
export function recallNews(
  name: string,
  named: readonly string[],
  total: number,
  warning: boolean,
): { lead: string; text: string } {
  const lead =
    total === 1
      ? `NHTSA, the federal safety agency, has listed a new safety recall for ${name} models.`
      : `NHTSA, the federal safety agency, has listed ${total} new safety recalls for ${name} models.`;
  const more = total > named.length ? ` and ${total - named.length} more` : "";
  const numbers = `${named.join(", ")}${more}`;
  const short =
    total === 1
      ? `NHTSA has listed a new safety recall for ${name} models (${numbers}).`
      : `NHTSA has listed ${total} new safety recalls for ${name} models (${numbers}).`;
  const marked = !warning
    ? ""
    : total === 1
      ? " NHTSA marks it with a do-not-drive or park-outside warning."
      : " NHTSA marks at least one of them with a do-not-drive or park-outside warning.";
  return {
    lead,
    text: `${short}${marked} A recall can cover only some vehicles of a model year, so check your VIN with NHTSA's recall lookup.`,
  };
}

function renewalWhat(kind: RenewalKind): string {
  return kind === "registration" ? "registration" : "insurance";
}

function inDays(days: number): string {
  if (days === 0) {
    return "today";
  }
  if (days === 1) {
    return "tomorrow";
  }
  return `in ${days} days`;
}

/** The email's lead and the text of a renewal reminder. */
export function renewalReminder(
  carName: string,
  kind: RenewalKind,
  dueOn: string,
  daysLeft: number,
): { lead: string; text: string } {
  const lead = `The ${renewalWhat(kind)} for your ${carName} is due for renewal on ${dayWords(dueOn)} (${inDays(daysLeft)}).`;
  return {
    lead,
    text: `Reminder: the ${renewalWhat(kind)} for your ${carName} is due for renewal on ${dayWords(dueOn)} (${inDays(daysLeft)}). When you renew, text me the next date and I'll remind you again.`,
  };
}

/** The email's lead and the text when the typical asking price has moved. */
export function valueMoved(input: {
  name: string;
  radius: number;
  postal: string;
  median: number;
  previous: number;
  previousAt: Date;
  count: number;
}): { lead: string; text: string } {
  const now = roundedPrice(input.median);
  const before = roundedPrice(input.previous);
  const way = input.median >= input.previous ? "up" : "down";
  const since = new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  }).format(input.previousAt);
  const lead = `The typical asking price of ${input.name} models for sale within ${input.radius} miles of ${input.postal} is about ${dollars(now)}, ${way} from about ${dollars(before)} on ${since}.`;
  return { lead, text: `${lead} ${valueLine(input.count)}` };
}

/** The line under a value alert's lead: what the figure is, and what it is not. */
export function valueLine(count: number): string {
  return `That's the median asking price of ${plural(count, "similar listing", "similar listings")}, not an appraisal of your vehicle or an offer for it.`;
}

/** The Vehicles view's lines. */
export const VEHICLES_ALERT_WORDS = {
  sectionLead:
    "Ambaron checks NHTSA's recalls for each vehicle's model year, reminds you before each renewal date you add, and watches the typical asking price of similar vehicles.",
  recallsName: "Safety recalls",
  recallsNotYet: "Not checked yet. We check NHTSA's list soon after you add a vehicle.",
  recallsNotMatched:
    "We couldn't find this make and model in NHTSA's list. Check the spelling, or look up your VIN at NHTSA.",
  recallsChecked:
    "Checked against NHTSA's list for this model year. We'll let you know when a new recall is listed.",
  recallsLookup: "Look up your VIN at NHTSA",
  registrationName: "Registration renewal",
  insuranceName: "Insurance renewal",
  renewalNotSet: "No date added.",
  addDate: "Add date",
  changeDate: "Edit",
  renewalLead: "Add the date it's due for renewal and we'll remind you before then.",
  renewalDateLabel: "Renewal date",
  save: "Save",
  clear: "Clear",
  priceName: "Typical asking price",
  priceNotYet: "Not checked yet.",
  priceNoZip: "Add your ZIP code below to see it.",
  zipSection: "Your ZIP code",
  zipLead: "Typical asking prices are based on vehicles for sale near it.",
  zipFromSearch:
    "Typical asking prices are based on vehicles for sale near the ZIP code of your latest search. Add one here to use a different ZIP code.",
  zipLabel: "ZIP code",
  zipProblem: "Enter a five-digit ZIP code.",
  dateProblem: "Enter a date from today to five years from now.",
  emailsName: "Vehicle emails",
  emailsOff: "Vehicle emails are off. Turn them on to get recall, renewal, and price emails again.",
  emailsOn: "Turn on vehicle emails",
} as const;

/** "NHTSA lists 3 safety recalls for this model year. The newest:". */
export function recallsListedLine(listed: number): string {
  return `NHTSA lists ${plural(listed, "safety recall", "safety recalls")} for this model year.`;
}

/** "Due January 8, 2027." */
export function renewalDueLine(dueOn: string): string {
  return `Due ${dayWords(dueOn)}.`;
}

/** "About $21,400, the middle of 42 similar vehicles for sale within 75 miles of 33130, on December 8." */
export function priceLine(input: {
  median: number;
  count: number;
  radius: number;
  postal: string;
  at: Date;
}): string {
  return `About ${dollars(roundedPrice(input.median))}, the median asking price of ${plural(input.count, "similar vehicle", "similar vehicles")} for sale within ${input.radius} miles of ${input.postal}, as of ${new Intl.DateTimeFormat(
    "en-US",
    { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" },
  ).format(input.at)}. Not an appraisal or an offer.`;
}

/** The stop page's words. */
export const VEHICLE_STOP_WORDS = {
  heading: "Stop vehicle emails",
  lead: "Stop recall, renewal, and price emails about your saved vehicles.",
  button: "Stop vehicle emails",
  allLine: "Or stop all email from Ambaron. You'll still get the sign-in codes you ask for.",
  allButton: "Stop all email from Ambaron",
  stoppedHeading: "Vehicle emails stopped",
  stopped:
    "You won't get any more recall, renewal, or price emails about your vehicles. You can turn them back on from the Vehicles page of your account.",
} as const;
