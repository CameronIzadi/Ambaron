// What a repair job copies from the free check's reading (docs/repair-job.md, "The offer"): the
// vehicle, the job's lines in plain words, the estimate's total and the state. Code copies them;
// the model only read the page, and code already checked it (rule 22). Nothing of a person and no
// business name is copied: no shop name, city, address, phone, VIN, odometer or signature.

import { keptLabel } from "../check/normalize.js";
import type { StoredCheck } from "../check/store.js";
import { makeLabel } from "../vehicles/cars.js";
import { holdsContactDetails, SHOP_JOB_MAX_CHARS } from "../voice/shop-caller.js";

/** The most lines a job keeps, in the order the estimate printed them. */
export const JOB_LINES_MAX = 20;

/** The most characters of one line's words. */
export const JOB_LINE_MAX = 120;

/** What a job is about, as the offer page shows it and the job row stores it. */
export interface JobFacts {
  vehicleYear: number | null;
  vehicleMake: string | null;
  vehicleModel: string | null;
  /** Each part's and each labour line's words, as the shop printed them, cleaned. */
  jobLines: string[];
  estimateTotalCents: number;
  /** The estimate's state, two capital letters, or null when it was not read. */
  state: string | null;
}

function read(field: { state: string; value: string | null }): string | null {
  return field.state === "read" ? field.value : null;
}

function yearOf(value: string | null): number | null {
  if (value === null || !/^\d{4}$/.test(value)) {
    return null;
  }
  const year = Number(value);
  return year >= 1900 && year <= 2100 ? year : null;
}

/**
 * The facts of a job, or undefined when the check is not a repair estimate whose total was read
 * above zero: a job's guarantee is measured against that total, and with none there is nothing to
 * beat. A line whose words could carry a person's details (keptLabel), or that holds what would
 * read out contact details to a shop (holdsContactDetails, the caller's own test: an email
 * address, a link or a phone number), is left out: the job's lines are said to shops word for word.
 */
export function jobFactsOf(check: StoredCheck): JobFacts | undefined {
  if (check.result.kind !== "repair") {
    return undefined;
  }
  const reading = check.result.reading;
  const total = reading.total;
  if (total.state !== "read" || total.amountCents === null || total.amountCents <= 0) {
    return undefined;
  }
  const words: string[] = [];
  for (const line of [...reading.parts, ...reading.labour]) {
    const kept = keptLabel(read(line.description), JOB_LINE_MAX);
    if (kept !== null && !holdsContactDetails(kept) && !words.includes(kept)) {
      words.push(kept);
    }
  }
  const state = read(reading.shop.state);
  return {
    vehicleYear: yearOf(read(reading.vehicle.year)),
    vehicleMake: keptLabel(read(reading.vehicle.make), 40),
    vehicleModel: keptLabel(read(reading.vehicle.model), 40),
    jobLines: words.slice(0, JOB_LINES_MAX),
    estimateTotalCents: total.amountCents,
    state: state !== null && /^[A-Z]{2}$/.test(state) ? state : null,
  };
}

/**
 * The job a shop is asked to quote: every line of the estimate, joined, so a quote is always for
 * the whole of what the estimate's total covers. Undefined when that is longer than the caller can
 * say (SHOP_JOB_MAX_CHARS) or there is nothing to say: such an estimate starts no job, since a
 * quote for part of it would be measured against its whole total.
 */
export function callJob(lines: readonly string[]): string | undefined {
  const joined = lines
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("; ");
  return joined.length > 0 && joined.length <= SHOP_JOB_MAX_CHARS ? joined : undefined;
}

/** "2019 Honda CR-V", or as much of it as was read, or "Your vehicle". */
export function vehicleWords(facts: {
  vehicleYear: number | null;
  vehicleMake: string | null;
  vehicleModel: string | null;
}): string {
  const parts = [
    facts.vehicleYear === null ? null : String(facts.vehicleYear),
    facts.vehicleMake === null ? null : makeLabel(facts.vehicleMake),
    facts.vehicleModel,
  ].filter((part): part is string => part !== null && part !== "");
  return parts.length > 0 ? parts.join(" ") : "Your vehicle";
}

/** Whole dollars and cents as a person reads them: "$1,234.50", "$15". */
export function dollars(cents: number): string {
  const whole = cents % 100 === 0;
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}
