// Step 4: owner agent. The Vehicles view's section on the vehicles a plan covers, and its line on
// the year's savings (docs/owner-agent.md, "The Vehicles view"). Shown under "Your vehicles" and
// before the alerts' sections. Every sentence is a constant of src/owner-agent/wording.ts.
//
// The section is shown only when the plan covers vehicles and some are saved. When every saved
// vehicle is covered it says so and marks each; when more are saved than the plan covers, it is a
// form: one checkbox a vehicle, the covered ones checked and marked, and one button. This is how
// Ring's app lets a plan's owner choose the devices a plan covers (the research file of step 4,
// owner agent); the checkboxes and the mark's look are ours, in the account's own cards.

import { planName } from "../billing/plan-names.js";
import { escapeHtml } from "../site/html.js";
import { type Car, carName } from "../vehicles/cars.js";
import type { CoverageView } from "./web.js";
import { SAVINGS_VIEW_WORDS, COVERAGE_WORDS as WORDS } from "./wording.js";

/** The form that chooses the covered vehicles. */
export const COVERAGE_PATH = "/account/vehicles/coverage";
/** The section's anchor, where the form's answer lands. */
export const COVERAGE_ANCHOR = "coverage";

/** What the form's answer says: saved, or why it was not. */
export type CoverageNote =
  | { kind: "saved" }
  | { kind: "too_many"; covered: number }
  | { kind: "none" | "not_saved" | "same" | "not_covering" }
  | { kind: "too_soon"; day: string };

function noteLine(note: CoverageNote): string {
  switch (note.kind) {
    case "saved":
      return WORDS.saved;
    case "too_many":
      return WORDS.tooMany(note.covered);
    case "too_soon":
      return WORDS.tooSoon(note.day);
    case "none":
      return WORDS.none;
    case "not_saved":
      return WORDS.notSaved;
    case "same":
      return WORDS.same;
    case "not_covering":
      return WORDS.notCovering;
  }
}

export interface CoverageSectionInput {
  cars: readonly Car[];
  view: CoverageView;
  formToken: string;
  /** Whether the Family plan can be bought now: only then does the line point to it. */
  sales: boolean;
  note?: CoverageNote | undefined;
}

/** The mark beside a vehicle: covered by the plan, or not. */
function markOf(covered: boolean, plan: string): string {
  return covered
    ? `<span class="kt-account__covered">${escapeHtml(WORDS.covered(plan))}</span>`
    : `<span class="kt-account__covered kt-account__covered--not">${escapeHtml(WORDS.notCovered)}</span>`;
}

/** The section, or "" when the plan covers no vehicle or none is saved. */
export function coverageSection(input: CoverageSectionInput): string {
  const { cars, view } = input;
  if (view.covered <= 0 || cars.length === 0) {
    return "";
  }
  const plan = planName(view.plan);
  const covered = new Set(view.carIds);
  const note = input.note
    ? `<p class="${input.note.kind === "saved" ? "kt-account__desc" : "kt-account__error"}" id="coverage-note" role="${input.note.kind === "saved" ? "status" : "alert"}">${escapeHtml(noteLine(input.note))}</p>\n`
    : "";
  const head = `<section class="kt-account__sec" id="${COVERAGE_ANCHOR}" aria-labelledby="coverage-h">
<h2 class="kt-account__h" id="coverage-h">${escapeHtml(WORDS.sectionName)}</h2>
<div class="kt-account__card">`;
  if (cars.length <= view.covered) {
    const rows = cars
      .map(
        (car) => `<div class="kt-account__way kt-account__way--plain">
<div class="kt-account__text kt-account__covers">
<p class="kt-account__name">${escapeHtml(carName(car))}</p>
${markOf(true, plan)}
</div>
</div>`,
      )
      .join("\n");
    return `${head}
<div class="kt-account__way kt-account__way--plain">
<p class="kt-account__desc">${escapeHtml(WORDS.leadAll(plan, cars.length))}</p>
</div>
${rows}
${note}</div>
</section>`;
  }
  const token = escapeHtml(input.formToken);
  const boxes = cars
    .map((car, at) => {
      const on = covered.has(car.id);
      return `<label class="kt-account__choose" for="cover-${at}">
<input type="checkbox" id="cover-${at}" name="car" value="${escapeHtml(car.id)}"${on ? " checked" : ""}>
<span class="kt-account__name">${escapeHtml(carName(car))}</span>
${markOf(on, plan)}
</label>`;
    })
    .join("\n");
  const rule = view.nextAt
    ? WORDS.nextChange(view.nextAt.toISOString().slice(0, 10))
    : WORDS.changeRule(view.changeDays);
  const moveUp =
    view.plan === "owner_small" && input.sales
      ? `<p class="kt-account__note">${escapeHtml(WORDS.moveUp)} <a class="kt-link" href="/account">${escapeHtml(WORDS.moveUpButton)}</a></p>\n`
      : "";
  return `${head}
<form class="kt-account__carform" method="post" action="${COVERAGE_PATH}#${COVERAGE_ANCHOR}">
<input type="hidden" name="form" value="${token}">
<fieldset class="kt-account__choices" aria-describedby="coverage-lead coverage-rule">
<legend class="kt-account__desc" id="coverage-lead">${escapeHtml(WORDS.lead(plan, view.covered, cars.length))}</legend>
${boxes}
</fieldset>
<p class="kt-account__desc" id="coverage-rule">${escapeHtml(rule)}</p>
${note}<button class="btn btn--lg" type="submit">${escapeHtml(WORDS.choose)}</button>
</form>
${moveUp}</div>
</section>`;
}

/** The year's savings, as one line in its own section, or "" when none were counted. */
export function savingsSection(view: CoverageView): string {
  if (!view.savings) {
    return "";
  }
  return `<section class="kt-account__sec" aria-labelledby="savings-h">
<h2 class="kt-account__h" id="savings-h">${escapeHtml(SAVINGS_VIEW_WORDS.name)}</h2>
<div class="kt-account__card">
<div class="kt-account__way kt-account__way--plain">
<p class="kt-account__desc">${escapeHtml(SAVINGS_VIEW_WORDS.line(view.savings.totalCents, view.savings.count))}</p>
</div>
</div>
</section>`;
}
