// Where the caller reports what each call came to (docs/shops.md, "Outcomes"): the port's
// ShopCallResults, made by this part and handed to step 3's caller at merge.
//
// The caller is another part's code and its report is checked as outside content: its shape by
// zod, an amount as whole cents, a booked time as a date. `record` is idempotent by callId and an
// outcome is final once stored (the database's trigger holds it too): a repeat records nothing and
// sends nothing new. A "do not call" and a wrong number go on the shop list for every customer. The
// owner of a call from their own thread is told in fixed words in that thread, as the answer to
// their own ask; another part's call goes to that part's hook, chosen by the call's origin.

import { z } from "zod";
import type { ShopCallOutcome, ShopCallResults } from "./caller.js";
import type { ShopService } from "./service.js";

const transcriptId = z.string().min(1).max(200);
const summary = z.string().max(4000);

/** The outcomes the port names, as their shapes are checked. */
export const ShopCallOutcomeShape: z.ZodType<ShopCallOutcome> = z.union([
  z.strictObject({
    kind: z.literal("quoted"),
    amountCents: z.number().int().min(0).max(100_000_000).nullable(),
    summary,
    transcriptId,
  }),
  z.strictObject({
    kind: z.literal("booked"),
    when: z.iso.datetime({ offset: true }),
    summary,
    transcriptId,
  }),
  z.strictObject({
    kind: z.enum([
      "no_answer",
      "voicemail",
      "busy",
      "wrong_number",
      "closed",
      "refused_ai",
      "asked_not_to_call",
    ]),
    transcriptId: transcriptId.nullable(),
  }),
  z.strictObject({ kind: z.literal("failed"), cause: z.string().min(1).max(200) }),
]);

/**
 * Thrown for a report this part cannot take: an unknown call, an outcome of the wrong shape, an
 * outcome for a call never handed to the caller, or a booking for a call not made to book.
 */
export class ShopCallReportRefused extends Error {}

export class ShopCallResultsService implements ShopCallResults {
  constructor(private readonly service: ShopService) {}

  async record(callId: string, outcome: ShopCallOutcome): Promise<void> {
    if (!z.uuid().safeParse(callId).success) {
      throw new ShopCallReportRefused("a call's outcome names no call of ours");
    }
    const checked = ShopCallOutcomeShape.safeParse(outcome);
    if (!checked.success) {
      throw new ShopCallReportRefused("a call's outcome is not of a shape the port names");
    }
    const recorded = await this.service.store.recordOutcome(callId, checked.data);
    if (recorded.kind === "unknown_call") {
      throw new ShopCallReportRefused("a call's outcome names no call of ours");
    }
    if (recorded.kind === "not_placed") {
      throw new ShopCallReportRefused("a call's outcome is for a call never handed to the caller");
    }
    if (recorded.kind === "not_a_booking") {
      throw new ShopCallReportRefused("a booking was reported for a call not made to book");
    }
    // Sent now, or found sent: dispatch of a text already sent sends nothing.
    await this.service.tell(recorded.call, recorded.text);
    if (recorded.call.outcomeKind === null) {
      // A call refused before it was placed has no outcome to hand on.
      return;
    }
    // The outcome as first stored, so a repeat with other words hands on the first one.
    const stored =
      recorded.kind === "already" ? (recorded.call.outcome as ShopCallOutcome) : checked.data;
    await this.service.hookOf(recorded.call)?.outcome(recorded.call, stored);
  }
}
