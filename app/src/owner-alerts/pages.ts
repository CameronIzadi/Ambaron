// The pages of the vehicle alerts (docs/owner-alerts.md, "The Vehicles view" and "The stop
// link"): the sections the Vehicles view shows under the owner's list of vehicles, the page under
// it that sets or clears one renewal date, and the page behind a vehicle email's stop link.
// Private pages (src/site/policy.ts): no script, no inline style, nothing loaded from another
// site; NHTSA's lookup is a plain link. Every word is fixed in src/owner-alerts/wording.ts, and
// every value written in that is not goes through escapeHtml.
//
// Built from the account's own parts, as the Vehicles view is: a card of rows with a name, a line
// under it and a button at the right (the Account view's "ways in"); a page under a view with
// Back over its heading (the card page, after Stripe's "Add payment method"); a form of one field
// and a button (the car's VIN form). The stop link's page is the notice card the alert emails'
// stop link already uses (src/alerts/mail-pages.ts). A section for each vehicle, under the list,
// is ours, from no reference.

import { accountFrame, backTo, identityOf } from "../account/account-frame.js";
import { actions, noticePage } from "../account/pages.js";
import type { RenewalKind } from "../db/schema/ownership.js";
import { escapeHtml } from "../site/html.js";
import { sitePage } from "../site/layout.js";
import { type Car, carName } from "../vehicles/cars.js";
import { addDays } from "./days.js";
import type { VehicleAlertsOfCar, VehicleAlertsView } from "./store.js";
import {
  campaignLine,
  NHTSA_RECALLS_URL,
  priceLine,
  recallsListedLine,
  renewalDueLine,
  VEHICLE_STOP_WORDS,
  VEHICLES_ALERT_WORDS as WORDS,
} from "./wording.js";

/** Sets one renewal date (POST), and shows its form (GET ?car=&kind=). */
export const VEHICLE_RENEWAL_PATH = "/account/vehicles/renewal";
/** Clears one renewal date. */
export const VEHICLE_RENEWAL_CLEAR_PATH = "/account/vehicles/renewal/clear";
/** Sets or clears the ZIP code the typical price is counted near. */
export const VEHICLE_ZIP_PATH = "/account/vehicles/zip";
/** Turns vehicle emails back on, after a stop link. */
export const VEHICLE_EMAILS_PATH = "/account/vehicles/emails";

/** The anchor the ZIP code form lands on, so that its refusal's line is on the screen. */
const ZIP_ANCHOR = "vehicle-zip";
/** How far ahead the date field lets a date be picked: RENEWAL_YEARS_AHEAD, in days, about. */
const DATE_FIELD_DAYS = 5 * 365;

function renewalName(kind: RenewalKind): string {
  return kind === "registration" ? WORDS.registrationName : WORDS.insuranceName;
}

function renewalHref(carId: string, kind: RenewalKind): string {
  return `${VEHICLE_RENEWAL_PATH}?${new URLSearchParams({ car: carId, kind }).toString().replace(/&/g, "&amp;")}`;
}

function textRow(name: string, lines: readonly string[]): string {
  return `<div class="kt-account__way kt-account__way--plain kt-account__way--alert">
<div class="kt-account__text">
<p class="kt-account__name">${escapeHtml(name)}</p>
${lines.map((line) => `<p class="kt-account__desc">${escapeHtml(line)}</p>`).join("\n")}
</div>
</div>`;
}

function recallsRow(alerts: VehicleAlertsOfCar): string {
  const recalls = alerts.recalls;
  const lines =
    recalls === null
      ? [WORDS.recallsNotYet]
      : !recalls.matched
        ? [WORDS.recallsNotMatched]
        : recalls.listed === 0
          ? [WORDS.recallsChecked]
          : [recallsListedLine(recalls.listed), ...alerts.campaigns.map(campaignLine)];
  return `<div class="kt-account__way kt-account__way--plain kt-account__way--alert">
<div class="kt-account__text">
<p class="kt-account__name">${escapeHtml(WORDS.recallsName)}</p>
${lines.map((line) => `<p class="kt-account__desc">${escapeHtml(line)}</p>`).join("\n")}
</div>
<a class="btn btn--line btn--sm" href="${NHTSA_RECALLS_URL}" rel="noreferrer">${escapeHtml(WORDS.recallsLookup)}</a>
</div>`;
}

function renewalRow(
  carId: string,
  kind: RenewalKind,
  dueOn: string | undefined,
  label: string,
): string {
  return `<div class="kt-account__way kt-account__way--plain kt-account__way--alert">
<div class="kt-account__text">
<p class="kt-account__name">${escapeHtml(renewalName(kind))}</p>
<p class="kt-account__desc">${escapeHtml(dueOn === undefined ? WORDS.renewalNotSet : renewalDueLine(dueOn))}</p>
</div>
<a class="btn btn--line btn--sm" href="${renewalHref(carId, kind)}">${escapeHtml(dueOn === undefined ? WORDS.addDate : WORDS.changeDate)}<span class="sr"> ${escapeHtml(`${renewalName(kind).toLowerCase()}, ${label}`)}</span></a>
</div>`;
}

export interface VehicleAlertSectionsInput {
  cars: readonly Car[];
  alerts: VehicleAlertsView;
  formToken: string;
  /** A refused ZIP code, to fill the field again. */
  zipProblem?: { zip: string } | undefined;
}

/**
 * What the Vehicles view shows under the list: the stop's note when the owner stopped vehicle
 * emails, then a section for each vehicle (its recalls, its two renewal dates and its typical
 * price), then the ZIP code form. Nothing when there is no vehicle.
 */
export function vehicleAlertSections(input: VehicleAlertSectionsInput): string {
  if (input.cars.length === 0) {
    return "";
  }
  const token = escapeHtml(input.formToken);
  const alerts = input.alerts;
  const zip = alerts.postalSet ?? alerts.searchPostal;
  const mailOff = alerts.mailOff
    ? `<section class="kt-account__sec" aria-labelledby="vehicle-emails">
<h2 class="kt-account__h" id="vehicle-emails">${escapeHtml(WORDS.emailsName)}</h2>
<div class="kt-account__card">
<div class="kt-account__way kt-account__way--plain kt-account__way--alert">
<div class="kt-account__text">
<p class="kt-account__desc">${escapeHtml(WORDS.emailsOff)}</p>
</div>
<form class="kt-account__actform" method="post" action="${VEHICLE_EMAILS_PATH}">
<input type="hidden" name="form" value="${token}">
<button class="btn btn--line btn--sm" type="submit">${escapeHtml(WORDS.emailsOn)}</button>
</form>
</div>
</div>
</section>\n`
    : "";
  const perCar = input.cars
    .map((car, at) => {
      const of = alerts.cars.get(car.id) ?? {
        renewals: {},
        recalls: null,
        campaigns: [],
        value: null,
      };
      const name = carName(car);
      const price =
        of.value !== null
          ? priceLine(of.value)
          : zip === null
            ? WORDS.priceNoZip
            : WORDS.priceNotYet;
      return `<section class="kt-account__sec" aria-labelledby="vehicle-alerts-${at}">
<h2 class="kt-account__h" id="vehicle-alerts-${at}">${escapeHtml(name)}</h2>
<div class="kt-account__card">
${recallsRow(of)}
${renewalRow(car.id, "registration", of.renewals.registration, name)}
${renewalRow(car.id, "insurance", of.renewals.insurance, name)}
${textRow(WORDS.priceName, [price])}
</div>
</section>`;
    })
    .join("\n");
  const refused = input.zipProblem;
  const value = refused ? refused.zip : (alerts.postalSet ?? "");
  const zipForm = `<section class="kt-account__sec" id="${ZIP_ANCHOR}" aria-labelledby="vehicle-zip-h">
<h2 class="kt-account__h" id="vehicle-zip-h">${escapeHtml(WORDS.zipSection)}</h2>
<div class="kt-account__card">
<form class="kt-account__carform" method="post" action="${VEHICLE_ZIP_PATH}#${ZIP_ANCHOR}">
<input type="hidden" name="form" value="${token}">
<p class="kt-account__desc" id="zip-hint">${escapeHtml(alerts.postalSet === null && alerts.searchPostal !== null ? WORDS.zipFromSearch : WORDS.zipLead)}</p>
<div class="kt-field${refused ? " kt-account__field--wrong" : ""}">
<label for="vehicle-zip-field">${escapeHtml(WORDS.zipLabel)}</label>
<input type="text" id="vehicle-zip-field" name="zip" inputmode="numeric" maxlength="10" autocomplete="postal-code" value="${escapeHtml(value)}"${refused ? ' aria-invalid="true" aria-describedby="zip-hint zip-problem"' : ' aria-describedby="zip-hint"'}>
</div>
${refused ? `<p class="kt-account__error" id="zip-problem" role="alert">${escapeHtml(WORDS.zipProblem)}</p>\n` : ""}<button class="btn btn--lg" type="submit">${escapeHtml(WORDS.save)}</button>
</form>
</div>
</section>`;
  return `\n<p class="kt-account__lead">${escapeHtml(WORDS.sectionLead)}</p>\n${mailOff}${perCar}\n${zipForm}`;
}

export interface RenewalPageInput {
  who: { email: string | undefined; maskedPhone: string | undefined };
  formToken: string;
  car: Car;
  kind: RenewalKind;
  /** The date set now, or undefined. */
  dueOn: string | undefined;
  /** Today on the owner's clock: the date field's earliest day. */
  today: string;
  /** A refused date, to fill the field again. */
  problem?: { date: string } | undefined;
}

/** The page under the Vehicles view that sets or clears one renewal date. */
export function renewalPage(input: RenewalPageInput): string {
  const token = escapeHtml(input.formToken);
  const name = carName(input.car);
  const title = `${renewalName(input.kind)}: ${name}`;
  const value = input.problem ? input.problem.date : (input.dueOn ?? "");
  const refused = input.problem !== undefined;
  const clear =
    input.dueOn === undefined
      ? ""
      : `<form class="kt-account__carform kt-account__carform--bare" method="post" action="${VEHICLE_RENEWAL_CLEAR_PATH}">
<input type="hidden" name="form" value="${token}">
<input type="hidden" name="car" value="${escapeHtml(input.car.id)}">
<input type="hidden" name="kind" value="${input.kind}">
<button class="btn btn--line btn--sm" type="submit">${escapeHtml(WORDS.clear)}</button>
</form>\n`;
  const main = `<div class="kt-account__sub">
${backTo("cars")}
<h1 class="kt-account__title" id="account-title">${escapeHtml(renewalName(input.kind))}</h1>
<p class="kt-account__lead">${escapeHtml(`${name}. ${WORDS.renewalLead}`)}</p>
<div class="kt-account__card kt-account__sec--tight">
<form class="kt-account__carform" method="post" action="${VEHICLE_RENEWAL_PATH}">
<input type="hidden" name="form" value="${token}">
<input type="hidden" name="car" value="${escapeHtml(input.car.id)}">
<input type="hidden" name="kind" value="${input.kind}">
<div class="kt-field${refused ? " kt-account__field--wrong" : ""}">
<label for="renewal-date">${escapeHtml(WORDS.renewalDateLabel)}</label>
<input type="date" id="renewal-date" name="date" required min="${input.today}" max="${addDays(input.today, DATE_FIELD_DAYS)}" value="${escapeHtml(value)}"${refused ? ' aria-invalid="true" aria-describedby="date-problem"' : ""}>
</div>
${refused ? `<p class="kt-account__error" id="date-problem" role="alert">${escapeHtml(WORDS.dateProblem)}</p>\n` : ""}<button class="btn btn--lg" type="submit">${escapeHtml(WORDS.save)}</button>
</form>
</div>
${clear}</div>`;
  return sitePage({
    title: `${title} | Ambaron`,
    kind: "private",
    current: "account",
    signedIn: true,
    styles: ["css/account.css"],
    body: accountFrame({
      titleId: "account-title",
      head: identityOf(input.who),
      current: undefined,
      main,
    }),
  });
}

function stopNotice(heading: string, inner: string): string {
  return noticePage(`${escapeHtml(heading)} | Ambaron`, escapeHtml(heading), inner);
}

function stopLead(words: string): string {
  return `<p class="kt-signin__lead">${escapeHtml(words)}</p>`;
}

function stopButton(words: string, what: "vehicles" | "all"): string {
  return `<form method="post"><input type="hidden" name="what" value="${what}"><button class="btn btn--lg btn--block" type="submit">${escapeHtml(words)}</button></form>`;
}

/**
 * What a vehicle email's stop link opens: two buttons, vehicle emails or all email. Opening it
 * stops nothing, since a mail scanner opens links: only a button's POST does.
 */
export function vehicleStopPage(): string {
  return stopNotice(
    VEHICLE_STOP_WORDS.heading,
    `${stopLead(VEHICLE_STOP_WORDS.lead)}
${actions(stopButton(VEHICLE_STOP_WORDS.button, "vehicles"))}
<p class="kt-signin__small">${escapeHtml(VEHICLE_STOP_WORDS.allLine)}</p>
${actions(stopButton(VEHICLE_STOP_WORDS.allButton, "all"))}`,
  );
}

/** After a press that stopped vehicle emails. */
export function vehicleStoppedPage(): string {
  return stopNotice(VEHICLE_STOP_WORDS.stoppedHeading, stopLead(VEHICLE_STOP_WORDS.stopped));
}
