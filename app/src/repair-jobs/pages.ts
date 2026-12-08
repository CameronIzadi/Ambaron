// The repair job's pages (docs/repair-job.md, "The pages"): the offer, reached from the free
// check's "Get me other quotes", the job's own page, and the answers to its forms. Every page is
// private (no script, no-store) and built with the check's stylesheet, so the job reads as the
// next step of the check it came from. Every sentence is in src/repair-jobs/wording.ts and every
// value written into a page is escaped.

import { CHECK_STYLES } from "../check/pages.js";
import type { RepairJobShop } from "../db/schema/repair.js";
import { timezoneOfZip } from "../searches/timezone.js";
import { escapeHtml } from "../site/html.js";
import { sitePage } from "../site/layout.js";
import { callJob, type JobFacts, vehicleWords } from "./facts.js";
import type { JobRow, OutcomeRow } from "./store.js";
import { JOB_WORDS, OFFER_WORDS, outcomeWords } from "./wording.js";

/** The offer of a job for one stored check. */
export const OFFER_PATH = "/repair-jobs/offer";
/** A job's page, and the root of its forms. */
export const JOB_PATH = "/repair-jobs";

export function offerPath(checkId: string): string {
  return `${OFFER_PATH}/${checkId}`;
}

export function jobPath(jobId: string): string {
  return `${JOB_PATH}/${jobId}`;
}

function page(title: string, body: string, signedIn: boolean): string {
  return sitePage({
    kind: "private",
    title: `${escapeHtml(title)} | Ambaron`,
    styles: [...CHECK_STYLES],
    signedIn,
    body,
  });
}

function section(id: string, inner: string): string {
  return `<section class="kt-check kt-job" aria-labelledby="${id}">
  <div class="wrap kt-check__frame">
${inner}
  </div>
</section>`;
}

function problemLine(problem: string | undefined): string {
  return problem === undefined
    ? ""
    : `<p class="kt-check__problem" role="alert">${escapeHtml(problem)}</p>`;
}

/** The vehicle and the work, as the estimate was read. */
function jobFacts(facts: {
  vehicleYear: number | null;
  vehicleMake: string | null;
  vehicleModel: string | null;
  jobLines: string[];
  estimateTotalCents: number;
}): string {
  const lines = facts.jobLines.map((line) => `<li>${escapeHtml(line)}</li>`).join("");
  return `<div class="kt-job__facts">
      <h2 class="kt-check__h2">${escapeHtml(OFFER_WORDS.jobHeading)}</h2>
      <p class="kt-job__vehicle">${escapeHtml(vehicleWords(facts))}</p>
      ${lines === "" ? "" : `<ul class="kt-job__lines">${lines}</ul>`}
      <p class="kt-job__total">${escapeHtml(OFFER_WORDS.estimateLine(facts.estimateTotalCents))}</p>
    </div>`;
}

function hidden(formToken: string): string {
  return `<input type="hidden" name="form" value="${escapeHtml(formToken)}">`;
}

export interface OfferPageInput {
  checkId: string;
  facts: JobFacts;
  priceCents: number;
  /** The session's form token; undefined for a visitor who is not signed in. */
  formToken: string | undefined;
  zip?: string | undefined;
  mileage?: string | undefined;
  problem?: string | undefined;
}

/**
 * The offer: what the job does, its price and its guarantee, the job as read from the estimate,
 * and either the form that starts the checkout (signed in) or the ways to an account (not).
 */
export function offerPage(input: OfferPageInput): string {
  const w = OFFER_WORDS;
  const total = input.facts.estimateTotalCents;
  const signedIn = input.formToken !== undefined;
  const zip = input.zip ?? "";
  const mileage = input.mileage ?? "";
  // An estimate whose whole work cannot be asked of a shop on one call starts no job: no form.
  const tooLong = callJob(input.facts.jobLines) === undefined;
  const start = tooLong
    ? `<div class="kt-job__form">
      <p>${escapeHtml(w.tooLong)}</p>
      <p><a class="btn btn--lg" href="/check">${escapeHtml(JOB_WORDS.backToCheck)}</a></p>
    </div>`
    : signedIn
      ? `<form class="kt-job__form" method="post" action="${escapeHtml(offerPath(input.checkId))}">
      ${hidden(input.formToken ?? "")}
      <div class="kt-field">
        <label for="job-zip">${escapeHtml(w.zipLabel)}</label>
        <input id="job-zip" name="zip" type="text" inputmode="numeric" autocomplete="postal-code" maxlength="5" required value="${escapeHtml(zip)}" aria-describedby="job-zip-hint">
        <p class="kt-job__note" id="job-zip-hint">${escapeHtml(w.zipHint)}</p>
      </div>
      <div class="kt-field">
        <label for="job-mileage">${escapeHtml(w.mileageLabel)}</label>
        <input id="job-mileage" name="mileage" type="text" inputmode="numeric" maxlength="7" value="${escapeHtml(mileage)}">
      </div>
      <p class="kt-job__note">${escapeHtml(w.shared)}</p>
      <p><button class="btn btn--lg" type="submit">${escapeHtml(w.pay(input.priceCents))}</button></p>
    </form>`
      : `<div class="kt-job__form">
      <p>${escapeHtml(w.signedOut)}</p>
      <p class="kt-job__buttons"><a class="btn btn--lg" href="/signup">${escapeHtml(w.signUp)}</a> <a class="btn btn--lg btn--line" href="/signin">${escapeHtml(w.signIn)}</a></p>
    </div>`;
  return page(
    w.title,
    section(
      "offer-h",
      `    <h1 class="h1" id="offer-h">${escapeHtml(w.title)}</h1>
    <p class="lead">${escapeHtml(w.lead)}</p>
    <div class="kt-job__price">
      <p class="kt-job__amount">${escapeHtml(w.priceLine(input.priceCents))}</p>
      <p>${escapeHtml(w.guarantee(input.priceCents, total))}</p>
    </div>
    ${tooLong ? "" : problemLine(input.problem)}
    ${jobFacts({ ...input.facts })}
    ${start}`,
    ),
    signedIn,
  );
}

/** A check whose estimate cannot start a job: nothing to beat. */
export function noTotalPage(signedIn: boolean): string {
  const w = OFFER_WORDS;
  return page(
    w.noTotalTitle,
    section(
      "offer-h",
      `    <h1 class="h1" id="offer-h">${escapeHtml(w.noTotalTitle)}</h1>
    <p class="lead">${escapeHtml(w.noTotal)}</p>
    <p><a class="btn btn--lg" href="/check">${escapeHtml(JOB_WORDS.backToCheck)}</a></p>`,
    ),
    signedIn,
  );
}

/** A day as the customer reads it, in the time zone of the job's ZIP code. */
export function dayWords(at: Date, zip: string | null): string {
  return at.toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    timeZone: (zip === null ? undefined : timezoneOfZip(zip)) ?? "America/New_York",
  });
}

/** A shop's number as a person reads it: (305) 555-0101 for a US number, else as stored. */
export function phoneWords(phone: string): string {
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(phone);
  return us ? `(${us[1]}) ${us[2]}-${us[3]}` : phone;
}

/** The shops for approval, each with the number it will be called on. */
function shopList(shops: RepairJobShop[]): string {
  const items = shops
    .map(
      (shop) =>
        `<li><span class="kt-job__shop">${escapeHtml(shop.name)}</span><span class="kt-job__place">${escapeHtml(shop.place)}, ${escapeHtml(phoneWords(shop.phone))}</span></li>`,
    )
    .join("");
  return `<ul class="kt-job__shops">${items}</ul>`;
}

function outcomeList(job: JobRow, outcomes: OutcomeRow[]): string {
  if (outcomes.length === 0) {
    return "";
  }
  const names = new Map((job.shops ?? []).map((shop) => [shop.shopId, shop.name]));
  const items = outcomes
    .map((outcome) => {
      const name = names.get(outcome.shopId);
      if (name === undefined) {
        return "";
      }
      return `<li><span class="kt-job__shop">${escapeHtml(name)}</span><span class="kt-job__said">${escapeHtml(outcomeWords(outcome.kind, outcome.amountCents))}</span></li>`;
    })
    .join("");
  return `<h2 class="kt-check__h2">${escapeHtml(JOB_WORDS.quotesHeading)}</h2>
    <ul class="kt-job__shops">${items}</ul>`;
}

function refundLine(job: JobRow): string {
  switch (job.refundState) {
    case "owed":
    case "requested":
      return JOB_WORDS.refundOnItsWay;
    case "gone_through":
      return JOB_WORDS.refundDone;
    case "needs_owner":
    case "stopped":
      return JOB_WORDS.refundByHand;
    case null:
      return "";
  }
}

/** What an ended job came to, in code's words. */
function endWords(job: JobRow): string {
  const shop = (job.shops ?? []).find((one) => one.shopId === job.bestShopId)?.name;
  switch (job.endReason) {
    case "saving_found":
      return shop !== undefined && job.bestQuoteCents !== null && job.savingCents !== null
        ? JOB_WORDS.savingFound(shop, job.bestQuoteCents, job.savingCents)
        : "";
    case "no_saving":
      return JOB_WORDS.noSaving(job.priceCents);
    case "cancelled":
      return JOB_WORDS.cancelled(job.priceCents);
    case "not_started":
      return JOB_WORDS.notStarted(job.priceCents);
    case "refunded_at_provider":
      return JOB_WORDS.refundedAtProvider;
    case "disputed":
      return JOB_WORDS.disputed;
    case "checkout_expired":
      return JOB_WORDS.expired;
    case null:
      return "";
  }
}

function postButton(action: string, formToken: string, words: string, line = false): string {
  return `<form class="kt-job__button" method="post" action="${escapeHtml(action)}">
      ${hidden(formToken)}
      <button class="btn btn--lg${line ? " btn--line" : ""}" type="submit">${escapeHtml(words)}</button>
    </form>`;
}

export interface JobPageInput {
  job: JobRow;
  outcomes: OutcomeRow[];
  formToken: string;
  /** A sentence above the state, from the form just answered. */
  notice?: string | undefined;
  problem?: string | undefined;
}

/** The job's page: its facts, where it stands, and the one thing the customer can do next. */
export function jobPage(input: JobPageInput): string {
  const { job, formToken } = input;
  const w = JOB_WORDS;
  const path = jobPath(job.id);
  const parts: string[] = [];
  switch (job.status) {
    case "offered":
      parts.push(`<p class="lead">${escapeHtml(w.waitingPayment)}</p>`);
      parts.push(postButton(`${path}/pay`, formToken, w.payAgain(job.priceCents)));
      break;
    case "paid":
      if (job.paidAt !== null && job.amountPaidCents !== null) {
        parts.push(`<p>${escapeHtml(w.paidLine(job.amountPaidCents))}</p>`);
      }
      if (!job.shops || job.shops.length === 0) {
        parts.push(`<p class="lead">${escapeHtml(w.findingShops)}</p>`);
      } else {
        parts.push(`<h2 class="kt-check__h2">${escapeHtml(w.approveHeading)}</h2>
    <p>${escapeHtml(w.approveLead)}</p>
    ${shopList(job.shops)}
    <p class="kt-job__note">${escapeHtml(OFFER_WORDS.shared)}</p>`);
        parts.push(postButton(`${path}/approve`, formToken, w.approveButton));
      }
      parts.push(`<p class="kt-job__note">${escapeHtml(w.cancelLine)}</p>`);
      parts.push(postButton(`${path}/cancel`, formToken, w.cancelButton, true));
      break;
    case "working":
      parts.push(`<p class="lead">${escapeHtml(w.calling)}</p>`);
      if (job.endsBy !== null) {
        parts.push(
          `<p>${escapeHtml(w.guaranteeOpen(job.estimateTotalCents, dayWords(job.endsBy, job.zip)))}</p>`,
        );
      }
      parts.push(outcomeList(job, input.outcomes));
      break;
    case "ended": {
      const end = endWords(job);
      const refund = refundLine(job);
      parts.push(end === "" ? "" : `<p class="lead">${escapeHtml(end)}</p>`);
      parts.push(refund === "" ? "" : `<p>${escapeHtml(refund)}</p>`);
      parts.push(outcomeList(job, input.outcomes));
      parts.push(
        `<p><a class="btn btn--lg btn--line" href="/check">${escapeHtml(w.backToCheck)}</a></p>`,
      );
      break;
    }
  }
  const notice =
    input.notice === undefined
      ? ""
      : `<p class="kt-job__notice" role="status">${escapeHtml(input.notice)}</p>`;
  return page(
    w.title,
    section(
      "job-h",
      `    <h1 class="h1" id="job-h">${escapeHtml(w.title)}</h1>
    ${notice}
    ${problemLine(input.problem)}
    ${parts.filter((part) => part !== "").join("\n    ")}
    ${jobFacts(job)}`,
    ),
    true,
  );
}

/** A job that is not the session's customer's, or not there. */
export function notYoursPage(): string {
  return page(
    JOB_WORDS.title,
    section(
      "job-h",
      `    <h1 class="h1" id="job-h">${escapeHtml(JOB_WORDS.title)}</h1>
    <p class="lead">${escapeHtml(JOB_WORDS.notYours)}</p>
    <p><a class="btn btn--lg" href="/account">${escapeHtml(JOB_WORDS.accountLink)}</a></p>`,
    ),
    true,
  );
}

/**
 * Stripe's checkout for a job, offered as a plain link and never as a redirect: Chrome applies the
 * page's form-action to a redirect that follows a form's POST, and the address is Stripe's (as
 * the plan's checkoutPage does). The address is written escaped into this one link and nowhere
 * else, never logged or stored.
 */
export function payPage(url: string, jobId: string, priceCents: number): string {
  const w = JOB_WORDS;
  return page(
    w.payHeading,
    section(
      "pay-h",
      `    <h1 class="h1" id="pay-h">${escapeHtml(w.payHeading)}</h1>
    <p class="lead">${escapeHtml(w.payLead(priceCents))}</p>
    <p class="kt-job__buttons"><a class="btn btn--lg" href="${escapeHtml(url)}">${escapeHtml(w.payButton)}</a> <a class="btn btn--lg btn--line" href="${escapeHtml(jobPath(jobId))}">${escapeHtml(w.back)}</a></p>`,
    ),
    true,
  );
}
