// Step 4: owner agent. Every fixed sentence a member reads of the owner agent's work in their thread
// and on the Vehicles view (docs/owner-agent.md): the covered vehicles, the shops' quotes so far,
// the owner's own estimate, recalls listed for a vehicle's model year, loan arithmetic, the
// renewal dates saved, the year's savings and the link to the free check. Plain US English, filled
// only from stored rows and code's own arithmetic: a model writes none of them.
//
// What they never say, by the contract: that the owner's vehicle has a recall open or none; what a
// renewal or insurance costs, or which insurer to use; that a loan is offered, approved or advised,
// or any lender's name; and a figure code did not compute or store. A person reads "vehicles",
// never "garage"; vehicles are "saved", and only the plan's paid work "covers" (Cameron,
// 2026-12-07). None of these has been read by Cameron yet: each is on the wording list of step 4,
// owner agent, and nothing here reaches a real phone before he has read it.

import { dayWords, NHTSA_RECALLS_URL, OWNER_ALERT_WORDS } from "../owner-alerts/wording.js";
import { dollars } from "../shops/wording.js";

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "6.9%", from a rate in basis points as code holds it (690). */
export function percentWords(aprBp: number): string {
  return `${Number((aprBp / 100).toFixed(4))}%`;
}

/** The Vehicles view's lines about coverage, and the answers to the form that chooses. */
export const COVERAGE_WORDS = {
  sectionName: "Covered vehicles",
  /** "Your Plus plan covers 2 of your 4 saved vehicles for its car work: ..." */
  lead: (planName: string, covered: number, saved: number) =>
    `Your ${planName} plan covers ${plural(covered, "vehicle", "vehicles")} for calls to shops and loan checks. You've saved ${saved}, so choose which ${covered === 1 ? "one it covers" : `${covered} it covers`}.`,
  leadAll: (planName: string, saved: number) =>
    saved === 1
      ? `Your ${planName} plan covers your saved vehicle for calls to shops and loan checks.`
      : `Your ${planName} plan covers all ${saved} of your saved vehicles for calls to shops and loan checks.`,
  /** Beside a vehicle the plan covers. */
  covered: (planName: string) => `Covered by ${planName}`,
  notCovered: "Not covered",
  choose: "Save choice",
  /** The line under the form: how often it may change. */
  changeRule: (days: number) => `You can change your choice once every ${days} days.`,
  nextChange: (day: string) => `You can change it again on ${dayWords(day)}.`,
  moveUp: "To cover more vehicles, move to the Family plan, which covers up to 5.",
  moveUpButton: "See Family",
  saved: "Your choice is saved.",
  tooMany: (covered: number) =>
    `Your plan covers ${plural(covered, "vehicle", "vehicles")}. Choose up to ${covered}.`,
  none: "Choose at least one vehicle.",
  tooSoon: (day: string) =>
    `You changed this recently. You can change it again on ${dayWords(day)}.`,
  same: "Those are already the vehicles your plan covers.",
  notSaved: "One of those vehicles is no longer on your account. Choose again.",
  notCovering: "Your plan doesn't cover vehicles for car work.",
} as const;

/** A member's texts from the owner agent's tools. */
export const OWNER_AGENT_WORDS = {
  /** The link to the free check (check_estimate). */
  checkLink: (address: string) =>
    `You can check a repair estimate or a dealer quote here: ${address}\nUpload a photo and I'll check the math, the tax and the fees and mark anything that looks off. The photo isn't kept.`,

  /** show_shop_quotes: what the shops said so far for the last search. */
  quotesHead: (vehicle: string, job: string) => `What the shops said for your ${vehicle} (${job}):`,
  quotedLine: (name: string, amountCents: number | null) =>
    amountCents === null
      ? `${name}: answered, no price given.`
      : `${name}: quoted ${dollars(amountCents)}.`,
  bookedLine: (name: string, when: string) => `${name}: booked for ${when}.`,
  stillCalling: (count: number) =>
    count === 1
      ? "1 call is still under way. I'll text you what it says."
      : `${count} calls are still under way. I'll text you what each one says.`,
  noQuotesYet: (vehicle: string, job: string) =>
    `No shop has given a price yet for your ${vehicle} (${job}).`,
  noCalls:
    "I haven't called any shops for you yet. Ask me to find shops for a repair, and I can call them for a price.",
  yourEstimate: (amountCents: number) =>
    `You said you were quoted ${dollars(amountCents)} elsewhere.`,

  /** note_estimate: the owner's own estimate, noted for the last shop search. */
  estimateNoted: (amountCents: number, vehicle: string, job: string) =>
    `Noted: you were quoted ${dollars(amountCents)} elsewhere for your ${vehicle} (${job}). If a shop I call quotes less and you book it through me, I'll count the difference in your savings.`,

  /** car_recalls: what NHTSA lists for a saved vehicle's model year, make and model. */
  recallsListed: (name: string, listed: number) =>
    `NHTSA, the federal safety agency, lists ${plural(listed, "safety recall", "safety recalls")} for ${name} vehicles.`,
  recallsNewest: "The newest:",
  recallsMore: (count: number) => `and ${count} more`,
  recallsNoneListed: (name: string) =>
    `NHTSA's list has no safety recall for ${name} vehicles right now. That doesn't tell you whether your own vehicle is affected, so look up its VIN with NHTSA's recall lookup.`,
  recallsNotMatched: (name: string) =>
    `I couldn't find ${name} in NHTSA's list the way it's saved, so I can't say what's listed. You can look up your VIN with NHTSA's recall lookup.`,
  recallsNotAsked:
    "I can't reach NHTSA's recall list right now. You can check your VIN with NHTSA's recall lookup.",
  recallsLookup: `NHTSA's recall lookup: ${NHTSA_RECALLS_URL}`,
  recallCaveat: OWNER_ALERT_WORDS.recallCaveat,
  recallWarning: OWNER_ALERT_WORDS.recallWarning,

  /** loan_math: code's arithmetic from the owner's own figures. */
  loanOne: (input: {
    amountCents: number;
    aprBp: number;
    months: number;
    paymentCents: number;
    interestCents: number;
    totalCents: number;
  }) =>
    `For ${dollars(input.amountCents)} at ${percentWords(input.aprBp)} APR over ${input.months} months: about ${dollars(input.paymentCents)} a month, ${dollars(input.interestCents)} in interest, ${dollars(input.totalCents)} in total.`,
  loanNow: (input: { paymentCents: number; months: number; totalCents: number }) =>
    `Your loan now: about ${dollars(input.paymentCents)} a month for ${input.months} more months, ${dollars(input.totalCents)} in total from here on.`,
  loanNew: (input: {
    aprBp: number;
    months: number;
    paymentCents: number;
    totalCents: number;
    feesCents: number;
  }) =>
    `Refinanced at ${percentWords(input.aprBp)} APR over ${input.months} months: about ${dollars(input.paymentCents)} a month, ${dollars(input.totalCents)} in total from here on${input.feesCents > 0 ? `, including the ${dollars(input.feesCents)} in fees` : ""}.`,
  loanChange: (monthlyCents: number, totalCents: number) => {
    const month =
      monthlyCents === 0
        ? "The same a month"
        : monthlyCents < 0
          ? `${dollars(-monthlyCents)} a month less`
          : `${dollars(monthlyCents)} a month more`;
    const total =
      totalCents === 0
        ? "the same in total"
        : totalCents < 0
          ? `${dollars(-totalCents)} less in total`
          : `${dollars(totalCents)} more in total`;
    return `That's ${month}, and ${total}.`;
  },
  loanLonger:
    "The new term is longer, so you'd make more payments: that's why the total can go up even when the monthly payment goes down.",
  loanBreakEven: (feesCents: number, months: number) =>
    `The lower payment pays back the ${dollars(feesCents)} in fees in about ${plural(months, "month", "months")}.`,
  loanNeverBack: (feesCents: number) =>
    `The monthly payment doesn't go down, so the ${dollars(feesCents)} in fees isn't paid back by it.`,
  loanPaidOffFirst: (feesCents: number) =>
    `Your current loan would be paid off before the lower payment makes up the ${dollars(feesCents)} in fees, so refinancing wouldn't pay for itself.`,
  loanCaveat:
    "This is arithmetic from the figures you gave, not an offer from a lender. A lender's own figures can differ with fees, the first payment date and rounding.",

  /** renewal_dates: the dates the owner saved. */
  renewalsHead: "The renewal dates you've saved:",
  renewalLine: (vehicle: string, kind: "registration" | "insurance", dueOn: string) =>
    `${vehicle}: ${kind === "registration" ? "registration" : "insurance"} due ${dayWords(dueOn)}.`,
  renewalsNone:
    "You haven't saved a registration or insurance renewal date yet. Text me the date one is due and I'll remind you before it.",
  renewalsMore: "When you renew, text me the next date and I'll remind you again.",

  /** savings_tally: what Ambaron saved the owner this calendar year. */
  savingsHead: (year: number, totalCents: number, count: number) =>
    `In ${year}, I've saved you ${dollars(totalCents)} on ${plural(count, "repair", "repairs")}:`,
  savingsLine: (input: {
    job: string;
    vehicle: string;
    baselineCents: number;
    shop: string;
    paidCents: number;
    savedCents: number;
  }) =>
    `For ${input.job} on your ${input.vehicle}: ${dollars(input.baselineCents)} quoted elsewhere, ${dollars(input.paidCents)} at ${input.shop}, ${dollars(input.savedCents)} less than you were first quoted.`,
  savingsNone: (year: number) =>
    `No savings counted yet in ${year}. I count one when a shop I call quotes less than a price you were given elsewhere, and you book that shop through me.`,
  savingsHow:
    "I count a saving only from a price you told me and a shop's quote I got, once you've booked that shop through me.",
} as const;

/** The year's savings line on the Vehicles view, shown only when there is one. */
export const SAVINGS_VIEW_WORDS = {
  name: "Savings this year",
  line: (totalCents: number, count: number) =>
    `${dollars(totalCents)} saved on ${plural(count, "repair", "repairs")} booked through Ambaron, compared with the prices you were first quoted.`,
} as const;
