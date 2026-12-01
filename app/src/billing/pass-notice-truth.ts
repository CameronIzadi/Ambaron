// Whether a text about a pass that the buyer did not ask for is still true (docs/pass.md, rule
// 14). A notice is rendered and checked when it is sent, not when it was recorded: a "gone
// through" notice for a refund the bank has since sent back, the notice before the end for a pass
// that has already ended, are not sent. A plain function of the pass's columns that a buyer's own
// run may read, so the outbox's claim (as the run role) and the owner's catch-up give the same
// answer.

import type { PassNoticeKind } from "../db/schema/pass.js";

/** The columns of a pass a notice's truth is read from. */
export interface PassNoticeFacts {
  status: string;
  endReason: string | null;
  endsAt: Date | null;
  refundCase: string | null;
  refundState: string | null;
  refundReason: string | null;
}

/** How long before a pass's end the notice that it is ending stops being worth sending. */
export const PASS_NOTICE_LAST_MS = 24 * 3_600_000;

/** Whether the notice of this kind is still true of the pass at `asOf` (the database's clock). */
export function passNoticeStillTrue(
  kind: PassNoticeKind,
  pass: PassNoticeFacts,
  asOf: Date,
): boolean {
  switch (kind) {
    case "refund_gone_through":
      return pass.refundState === "gone_through";
    case "disputed":
      return pass.endReason === "disputed" || pass.refundReason === "disputed";
    case "refunded_elsewhere":
      return (
        (pass.refundCase === "at_provider" && pass.refundState === null) ||
        (pass.refundState === "stopped" && pass.refundReason === "refunded_elsewhere")
      );
    case "our_failure":
      return pass.refundCase === "our_failure";
    case "pass_live":
      return (
        pass.status === "live" && pass.endsAt !== null && pass.endsAt.getTime() > asOf.getTime()
      );
    case "pass_ending":
      return (
        pass.status === "live" &&
        pass.endsAt !== null &&
        pass.endsAt.getTime() - asOf.getTime() > PASS_NOTICE_LAST_MS
      );
    case "pass_ended":
      return pass.status === "ended" && pass.endReason === "expired";
  }
}
